const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const cloudinary = require('cloudinary').v2;
const config = require('../config');
const { allocateId, getCollection, getDocument, getFirestore } = require('../firestore');
const { getCategory, validateFile } = require('./upload-policy');

const REFERENCE_FIELDS = [
  ['site_content', 'image_asset_id'],
  ['plans', 'image_asset_id'],
  ['client_profiles', 'avatar_asset_id'],
  ['progress_entries', 'photo_asset_id'],
  ['message_attachments', 'upload_asset_id']
];

function isConfigured() {
  return Boolean(config.cloudinaryCloudName && config.cloudinaryApiKey && config.cloudinaryApiSecret);
}

function getCloudinary() {
  if (!isConfigured()) {
    const error = new Error('Cloudinary uploads are not configured. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET on the backend.');
    error.status = 503;
    error.code = 'CLOUDINARY_NOT_CONFIGURED';
    throw error;
  }
  cloudinary.config({
    cloud_name: config.cloudinaryCloudName,
    api_key: config.cloudinaryApiKey,
    api_secret: config.cloudinaryApiSecret,
    secure: true
  });
  return cloudinary;
}

function safeCloudinaryError() {
  const error = new Error('Cloudinary could not complete the upload. Check the Cloudinary configuration and try again.');
  error.status = 502;
  error.code = 'CLOUDINARY_UPLOAD_FAILED';
  return error;
}

async function uploadBuffer(buffer, options) {
  const sdk = getCloudinary();
  const publicId = crypto.randomUUID();
  const uploadOptions = {
    folder: options.folder,
    public_id: publicId,
    resource_type: options.resourceType,
    type: options.deliveryType,
    overwrite: false,
    use_filename: false,
    unique_filename: false,
    discard_original_filename: true,
    tags: ['combomaster', options.scope]
  };
  try {
    const result = await new Promise((resolve, reject) => {
      const uploadStream = sdk.uploader.upload_stream(uploadOptions, (error, uploaded) => {
        if (error) return reject(error);
        resolve(uploaded);
      });
      Readable.from([buffer]).pipe(uploadStream);
    });
    if (!result?.public_id || !result.secure_url?.startsWith('https://') ||
        result.resource_type !== options.resourceType) {
      throw safeCloudinaryError();
    }
    return {
      public_id: result.public_id,
      asset_id: result.asset_id || null,
      secure_url: result.secure_url,
      resource_type: result.resource_type,
      delivery_type: options.deliveryType,
      format: result.format || options.format,
      bytes: Number(result.bytes) || buffer.length,
      width: result.width || null,
      height: result.height || null,
      duration: result.duration || null,
      version: result.version || null
    };
  } catch (_error) {
    throw safeCloudinaryError();
  }
}

async function destroyCloudinaryAsset(asset) {
  const sdk = getCloudinary();
  try {
    const result = await sdk.uploader.destroy(asset.public_id, {
      resource_type: asset.resource_type,
      type: asset.delivery_type,
      invalidate: true
    });
    if (!['ok', 'not found'].includes(result?.result)) {
      throw new Error('Cloudinary did not confirm asset deletion');
    }
  } catch (_error) {
    const error = new Error('Cloudinary could not delete this asset. The asset remains tracked for a safe retry.');
    error.status = 502;
    error.code = 'CLOUDINARY_DELETE_FAILED';
    throw error;
  }
}

async function trackUpload(file, { scope, ownerUserId, uploadedBy }) {
  const policy = validateFile(file, scope);
  const uploaded = await uploadBuffer(file.buffer, {
    ...policy,
    scope
  });
  let record;
  try {
    const id = await allocateId('uploaded_assets');
    record = {
      id,
      owner_user_id: Number(ownerUserId),
      uploaded_by: Number(uploadedBy),
      scope,
      public_id: uploaded.public_id,
      cloudinary_asset_id: uploaded.asset_id,
      secure_url: uploaded.secure_url,
      resource_type: uploaded.resource_type,
      delivery_type: uploaded.delivery_type,
      format: uploaded.format,
      bytes: uploaded.bytes,
      width: uploaded.width,
      height: uploaded.height,
      duration: uploaded.duration,
      mime_type: file.mimetype,
      original_name: String(file.originalname || 'upload').replace(/[\\/\0]/g, '_').slice(0, 180),
      status: 'staged',
      created_at: new Date(),
      updated_at: new Date()
    };
    await getDocument('uploaded_assets', id).create(record);
  } catch (error) {
    try {
      await destroyCloudinaryAsset({
        public_id: uploaded.public_id,
        resource_type: uploaded.resource_type,
        delivery_type: uploaded.delivery_type
      });
    } catch (cleanupError) {
      console.error('[uploads] Untracked Cloudinary rollback failed:', cleanupError.code);
    }
    throw error;
  }
  return record;
}

async function attachUpload(assetId, { ownerUserId, scope, collection, recordId, allowExisting = false }) {
  const ref = getDocument('uploaded_assets', assetId);
  let asset = null;
  const result = await getFirestore().runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return { error: 'The uploaded file is no longer available. Upload it again.' };
    const current = snapshot.data();
    const sameRecord = allowExisting &&
      current.status === 'attached' &&
      current.attached_collection === collection &&
      String(current.attached_record_id) === String(recordId);
    if (current.scope !== scope || Number(current.owner_user_id) !== Number(ownerUserId) ||
        (!sameRecord && current.status !== 'staged')) {
      return { error: 'This uploaded file is not available for this record.' };
    }
    asset = current;
    transaction.set(ref, {
      status: 'attached',
      attached_collection: collection,
      attached_record_id: String(recordId),
      updated_at: new Date()
    }, { merge: true });
    return { ok: true };
  });
  return result.error ? result : { asset: { id: Number(asset.id), ...asset } };
}

async function assetHasReferences(assetId) {
  for (const [collection, field] of REFERENCE_FIELDS) {
    const snapshot = await getCollection(collection).where(field, '==', Number(assetId)).limit(1).get();
    if (!snapshot.empty) return true;
  }
  return false;
}

async function cleanupUpload(assetId) {
  const ref = getDocument('uploaded_assets', assetId);
  const asset = await getFirestore().runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return null;
    const current = snapshot.data();
    transaction.set(ref, { status: 'cleanup_pending', updated_at: new Date() }, { merge: true });
    return current;
  });
  if (!asset) return { deleted: true };
  if (await assetHasReferences(assetId)) {
    await ref.set({ status: 'attached', updated_at: new Date() }, { merge: true });
    return { deleted: false, referenced: true };
  }
  await ref.set({
    status: 'cleanup_pending',
    owner_user_id: null,
    uploaded_by: null,
    original_name: null,
    mime_type: null,
    secure_url: null,
    cloudinary_asset_id: null,
    updated_at: new Date()
  }, { merge: true });
  await destroyCloudinaryAsset(asset);
  await ref.delete();
  return { deleted: true };
}

async function discardStagedUpload(assetId, ownerUserId) {
  const snapshot = await getDocument('uploaded_assets', assetId).get();
  if (!snapshot.exists || Number(snapshot.get('owner_user_id')) !== Number(ownerUserId)) {
    return { error: 'Uploaded file not found' };
  }
  if (snapshot.get('status') !== 'staged') return { error: 'Only an unused upload can be discarded' };
  return cleanupUpload(assetId);
}

function privateDownloadUrl(asset) {
  const sdk = getCloudinary();
  if (asset.delivery_type !== 'authenticated') {
    const error = new Error('This asset is not an authenticated upload');
    error.status = 409;
    error.code = 'UPLOAD_ACCESS_MODE_INVALID';
    throw error;
  }
  return sdk.utils.private_download_url(asset.public_id, asset.format, {
    resource_type: asset.resource_type,
    type: asset.delivery_type,
    expires_at: Math.floor(Date.now() / 1000) + 60,
    attachment: false
  });
}

function publicUploadFields(asset) {
  return {
    id: asset.id,
    secure_url: asset.secure_url,
    public_id: asset.public_id,
    asset_id: asset.cloudinary_asset_id || null,
    resource_type: asset.resource_type,
    format: asset.format,
    bytes: asset.bytes,
    width: asset.width || null,
    height: asset.height || null,
    duration: asset.duration || null
  };
}

module.exports = {
  attachUpload,
  cleanupUpload,
  destroyCloudinaryAsset,
  discardStagedUpload,
  isConfigured,
  privateDownloadUrl,
  publicUploadFields,
  trackUpload
};
