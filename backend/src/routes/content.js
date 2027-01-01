const express = require('express');
const config = require('../config');
const { allocateId, getDocument, getFirestore, listDocuments } = require('../firestore');
const { requireAuth, requireStaff } = require('../middleware/auth');
const { products, mealPlans } = require('../content-defaults');
const { attachUpload, cleanupUpload, discardStagedUpload, publicUploadFields, trackUpload } = require('../services/cloudinary-uploads');
const { createUploadMiddleware } = require('../services/upload-policy');

const router = express.Router();
const pages = new Set([
  'index', 'about', 'services', 'membership', 'mealplans', 'shop',
  'transformations', 'contact'
]);
const kinds = new Set(['block', 'override', 'product', 'meal_plan']);
const upload = createUploadMiddleware('content-image');

function validatePage(value) {
  return typeof value === 'string' && pages.has(value);
}

function cleanItem(body) {
  const item = {
    page: body.page,
    kind: body.kind,
    target_key: typeof body.target_key === 'string' ? body.target_key : null,
    title: typeof body.title === 'string' ? body.title.trim() : '',
    description: typeof body.description === 'string' ? body.description.trim() : '',
    image_url: typeof body.image_url === 'string' && body.image_url.trim() ? body.image_url.trim() : null,
    image_asset_id: Number.isInteger(Number(body.image_asset_id)) && Number(body.image_asset_id) > 0
      ? Number(body.image_asset_id) : null,
    image_public_id: typeof body.image_public_id === 'string' ? body.image_public_id : null,
    image_resource_type: typeof body.image_resource_type === 'string' ? body.image_resource_type : null,
    image_format: typeof body.image_format === 'string' ? body.image_format : null,
    image_bytes: Number.isFinite(Number(body.image_bytes)) ? Number(body.image_bytes) : null,
    category: typeof body.category === 'string' && body.category.trim() ? body.category.trim() : null,
    unit: typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim() : null,
    price: typeof body.price === 'string' && body.price.trim() ? body.price.trim() : null,
    details: body.details && typeof body.details === 'object' && !Array.isArray(body.details) ? body.details : {},
    is_published: body.is_published !== false,
    sort_order: Number.isInteger(body.sort_order) ? body.sort_order : 0
  };

  if (!validatePage(item.page) || !kinds.has(item.kind) ||
      item.title.length > 160 || item.description.length > 5000 ||
      (item.image_url && (!/^(?:\/images\/[a-zA-Z0-9_./-]+|\/api\/media\/[a-f0-9-]+\.(?:jpg|png|webp|gif)|https:\/\/res\.cloudinary\.com\/[a-z0-9_-]+\/image\/upload\/[^\s]+)$/i.test(item.image_url) ||
        item.image_url.includes('..'))) ||
      (item.target_key && !/^(?:text|image)-[a-z0-9-]{1,100}$/.test(item.target_key)) ||
      (item.category && !['supplements', 'attire', 'equipment'].includes(item.category)) ||
      (item.price && item.price.length > 40) || (item.unit && item.unit.length > 120) ||
      Math.abs(item.sort_order) > 100000 ||
      (body.is_published !== undefined && typeof body.is_published !== 'boolean') ||
      (body.sort_order !== undefined && !Number.isInteger(body.sort_order))) {
    return null;
  }
  if ((item.kind === 'product' && (item.page !== 'shop' || !item.category || !item.unit || !item.price)) ||
      (item.kind === 'meal_plan' && item.page !== 'mealplans') ||
      (item.kind === 'override' && (!item.target_key ||
        (!item.description && !item.image_url && body.details?.hidden !== true))) ||
      (item.kind === 'block' && !item.title && !item.description && !item.image_url)) {
    return null;
  }
  return item;
}

async function resolveImageFields(body, userId, existing = null, recordId = null) {
  const submittedAssetId = Number(body.image_asset_id);
  if (Number.isInteger(submittedAssetId) && submittedAssetId > 0) {
    const assetSnapshot = await getDocument('uploaded_assets', submittedAssetId).get();
    if (!assetSnapshot.exists) return { error: 'The uploaded image is no longer available. Upload it again.' };
    const asset = assetSnapshot.data();
    const isCurrentAsset = existing && Number(existing.image_asset_id) === submittedAssetId;
    if (asset.scope !== 'content-image' ||
        (Number(asset.owner_user_id) !== Number(userId) && !isCurrentAsset) ||
        (asset.status !== 'staged' && !(isCurrentAsset && asset.status === 'attached' &&
          asset.attached_collection === 'site_content' &&
          String(asset.attached_record_id) === String(recordId)))) {
      return { error: 'This uploaded image is not available for this content item.' };
    }
    return {
      fields: {
        image_url: asset.secure_url,
        image_asset_id: submittedAssetId,
        image_public_id: asset.public_id,
        image_resource_type: asset.resource_type,
        image_format: asset.format,
        image_bytes: asset.bytes
      },
      asset
    };
  }

  if (existing && (!Object.hasOwn(body, 'image_url') || body.image_url === existing.image_url)) {
    return {
      fields: {
        image_url: existing.image_url || null,
        image_asset_id: existing.image_asset_id || null,
        image_public_id: existing.image_public_id || null,
        image_resource_type: existing.image_resource_type || null,
        image_format: existing.image_format || null,
        image_bytes: existing.image_bytes || null
      },
      asset: null
    };
  }

  if (!body.image_url) {
    return {
      fields: {
        image_url: null, image_asset_id: null, image_public_id: null,
        image_resource_type: null, image_format: null, image_bytes: null
      },
      asset: null
    };
  }
  return { error: 'Upload an image through the content editor rather than entering an external URL.' };
}

async function saveContentImageAsset(asset, id, userId) {
  if (!asset) return;
  const result = await attachUpload(asset.id, {
    ownerUserId: asset.owner_user_id,
    uploadedBy: userId,
    scope: 'content-image',
    collection: 'site_content',
    recordId: id,
    allowExisting: true
  });
  if (result.error) {
    const error = new Error(result.error);
    error.status = 409;
    throw error;
  }
}

async function seedCatalogs() {
  for (const [page, items] of [['shop', products], ['mealplans', mealPlans]]) {
    const db = getFirestore();
    const markerRef = getDocument('site_content_catalogs', page);
    await db.runTransaction(async (transaction) => {
      const marker = await transaction.get(markerRef);
      if (marker.exists) return;
      const counterRef = getDocument('_counters', 'site_content');
      const counter = await transaction.get(counterRef);
      let id = (counter.exists ? Number(counter.get('value')) : 0);
      items.forEach((item, sortOrder) => {
        id += 1;
        transaction.create(getDocument('site_content', id), {
          id, page: item.page, page_key: item.page, kind: item.kind, target_key: null,
          title: item.title, description: item.description || '', image_url: item.imageUrl || null,
          category: item.category || null, unit: item.unit || null, price: item.price || null,
          details: item.details || {}, is_published: true, sort_order: sortOrder,
          created_at: new Date(), updated_at: new Date()
        });
      });
      transaction.set(counterRef, { value: id });
      transaction.create(markerRef, { page_key: page, initialized_at: new Date() });
    });
  }
}

function sortItems(items) {
  return items.sort((a, b) => Number(a.sort_order) - Number(b.sort_order) || Number(a.id) - Number(b.id));
}

router.get('/content/:page', async (request, response) => {
  if (!validatePage(request.params.page)) {
    return response.status(404).json({ error: 'Content page not found' });
  }
  if (request.params.page === 'shop' || request.params.page === 'mealplans') {
    await seedCatalogs();
  }
  const [records, catalog] = await Promise.all([
    listDocuments('site_content', { filters: [['page_key', '==', request.params.page]], limit: 500 }),
    getDocument('site_content_catalogs', request.params.page).get()
  ]);
  const items = sortItems(records.filter((item) => item.is_published).map((item) => ({ ...item, page: item.page || item.page_key })));
  response.json({ items, managed: catalog.exists });
});

router.use('/admin/content', requireAuth, requireStaff);

router.get('/admin/content', async (request, response) => {
  const page = request.query.page;
  if (!validatePage(page)) {
    return response.status(400).json({ error: 'A valid page must be selected' });
  }
  if (page === 'shop' || page === 'mealplans') await seedCatalogs();
  const items = sortItems(await listDocuments('site_content', {
    filters: [['page_key', '==', page]], limit: 500
  }));
  response.json({ items });
});

router.post('/admin/content', async (request, response) => {
  const image = await resolveImageFields(request.body, request.auth.sub);
  if (image.error) return response.status(400).json({ error: image.error });
  const item = cleanItem({ ...request.body, ...image.fields });
  if (!item) return response.status(400).json({ error: 'Content fields are invalid' });
  const id = await allocateId('site_content');
  const record = {
    id, page_key: item.page, ...item, created_by: Number(request.auth.sub),
    updated_by: Number(request.auth.sub), created_at: new Date(), updated_at: new Date()
  };
  if (image.asset) await saveContentImageAsset(image.asset, id, request.auth.sub);
  try {
    await getDocument('site_content', id).create(record);
  } catch (error) {
    if (image.asset) await cleanupUpload(image.asset.id).catch((cleanupError) => {
      console.error('[uploads] Content image rollback pending:', cleanupError.code);
    });
    throw error;
  }
  response.status(201).json(record);
});

router.put('/admin/content/:id', async (request, response) => {
  if (!/^\d+$/.test(request.params.id)) {
    return response.status(400).json({ error: 'Content id is invalid' });
  }
  const contentRef = getDocument('site_content', request.params.id);
  const existing = await contentRef.get();
  if (!existing.exists) return response.status(404).json({ error: 'Content item not found' });
  const previous = existing.data();
  const image = await resolveImageFields(request.body, request.auth.sub, previous, request.params.id);
  if (image.error) return response.status(400).json({ error: image.error });
  const item = cleanItem({ ...request.body, ...image.fields });
  if (!item) return response.status(400).json({ error: 'Content fields are invalid' });
  const previousAssetId = previous.image_asset_id;
  if (image.asset) await saveContentImageAsset(image.asset, request.params.id, request.auth.sub);
  const record = { ...existing.data(), ...item, page_key: item.page, updated_by: Number(request.auth.sub), updated_at: new Date() };
  try {
    await contentRef.set(record);
  } catch (error) {
    if (image.asset && Number(image.asset.id) !== Number(previousAssetId)) {
      await cleanupUpload(image.asset.id).catch((cleanupError) => {
        console.error('[uploads] Content image rollback pending:', cleanupError.code);
      });
    }
    throw error;
  }
  if (previousAssetId && Number(previousAssetId) !== Number(item.image_asset_id)) {
    await cleanupUpload(previousAssetId).catch((error) => console.error('[uploads] Replaced content image cleanup pending:', error.code));
  }
  response.json(record);
});

router.delete('/admin/content/:id', async (request, response) => {
  if (!/^\d+$/.test(request.params.id)) {
    return response.status(400).json({ error: 'Content id is invalid' });
  }
  const contentRef = getDocument('site_content', request.params.id);
  const existing = await contentRef.get();
  if (!existing.exists) return response.status(404).json({ error: 'Content item not found' });
  await contentRef.delete();
  if (existing.get('image_asset_id')) {
    await cleanupUpload(existing.get('image_asset_id')).catch((error) => console.error('[uploads] Deleted content image cleanup pending:', error.code));
  }
  response.status(204).end();
});

router.post('/admin/uploads', requireAuth, requireStaff, upload, async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'Choose an image to upload' });
  const asset = await trackUpload(request.file, {
    scope: 'content-image',
    ownerUserId: request.auth.sub,
    uploadedBy: request.auth.sub
  });
  response.status(201).json({ ...publicUploadFields(asset), image_url: asset.secure_url });
});

router.get('/media/:filename', async (request, response) => {
  const match = /^([a-f0-9-]{36})\.(jpg|png|webp|gif)$/.exec(request.params.filename);
  if (!match) return response.status(404).end();
  const mime = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[match[2]];
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  response.type(mime);
  response.sendFile(request.params.filename, { root: config.uploadDirectory }, (error) => {
    if (error && !response.headersSent) response.status(error.statusCode || 404).end();
  });
});

router.delete('/admin/uploads/:assetId', requireAuth, requireStaff, async (request, response) => {
  if (!/^\d+$/.test(request.params.assetId)) return response.status(400).json({ error: 'Upload id is invalid' });
  const result = await discardStagedUpload(request.params.assetId, request.auth.sub);
  if (result.error) return response.status(404).json({ error: result.error });
  response.json({ deleted: Boolean(result.deleted) });
});

router.get('/admin/uploads/cleanup-failures', requireAuth, requireStaff, async (_request, response) => {
  const [pending, staged] = await Promise.all([
    listDocuments('uploaded_assets', {
      filters: [['status', '==', 'cleanup_pending']], orderBy: [['created_at', 'desc']], limit: 100
    }),
    listDocuments('uploaded_assets', { filters: [['status', '==', 'staged']], limit: 5000 })
  ]);
  const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
  const staleUploads = staged.filter((upload) => {
    const createdAt = upload.created_at instanceof Date ? upload.created_at.getTime() : new Date(upload.created_at).getTime();
    return Number.isFinite(createdAt) && createdAt < staleBefore;
  }).map((upload) => ({ ...upload, status: 'staged (unused for 24+ hours)' }));
  const uploads = [...pending, ...staleUploads]
    .sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at))
    .slice(0, 100);
  response.json({ uploads: uploads.map(({ id, scope, status, created_at, updated_at }) => ({ id, scope, status, created_at, updated_at })) });
});

router.post('/admin/uploads/:assetId/retry-delete', requireAuth, requireStaff, async (request, response) => {
  if (!/^\d+$/.test(request.params.assetId)) return response.status(400).json({ error: 'Upload id is invalid' });
  const result = await cleanupUpload(request.params.assetId);
  if (result.referenced) return response.status(409).json({ error: 'This file is still in use and was not deleted' });
  response.json({ deleted: Boolean(result.deleted) });
});

module.exports = router;
