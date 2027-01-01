const test = require('node:test');
const assert = require('node:assert/strict');
const { validateFile } = require('../src/services/upload-policy');
const { isConfigured, trackUpload } = require('../src/services/cloudinary-uploads');

function pngFile({ name = 'profile.png', mimeType = 'image/png', size = 8, buffer } = {}) {
  return {
    originalname: name,
    mimetype: mimeType,
    size,
    buffer: buffer || Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  };
}

test('image upload policy accepts a supported matching signature and metadata', () => {
  const policy = validateFile(pngFile(), 'profile-avatar');
  assert.equal(policy.resourceType, 'image');
  assert.equal(policy.deliveryType, 'authenticated');
  assert.equal(policy.folder, 'combomaster/profile-avatars');
});

test('image upload policy rejects mismatched extensions, MIME types, and file signatures', () => {
  assert.throws(() => validateFile(pngFile({ name: 'profile.jpg' }), 'profile-avatar'), /matching supported extension/);
  assert.throws(() => validateFile(pngFile({ mimeType: 'image/gif' }), 'profile-avatar'), /matching supported extension/);
  assert.throws(() => validateFile(pngFile({ buffer: Buffer.from('not an image') }), 'profile-avatar'), /contents do not match/);
});

test('chat upload policy checks document signatures and category limits', () => {
  const validPdf = {
    originalname: 'notes.pdf',
    mimetype: 'application/pdf',
    size: 8,
    buffer: Buffer.from('%PDF-1.7')
  };
  assert.equal(validateFile(validPdf, 'chat-attachment').resourceType, 'raw');
  assert.throws(() => validateFile({ ...validPdf, buffer: Buffer.from('plain text') }, 'chat-attachment'), /contents do not match/);
  assert.throws(() => validateFile({ ...validPdf, size: 11 * 1024 * 1024 }, 'chat-attachment'), /limited to 10 MB/);
  assert.throws(() => validateFile(validPdf, 'content-image'), /matching supported extension/);
});

test('missing Cloudinary configuration fails before database writes', {
  skip: isConfigured()
}, async () => {
  await assert.rejects(
    trackUpload(pngFile(), { scope: 'profile-avatar', ownerUserId: 1, uploadedBy: 1 }),
    (error) => error.code === 'CLOUDINARY_NOT_CONFIGURED' && error.status === 503
  );
});
