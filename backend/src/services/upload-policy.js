const path = require('node:path');

const IMAGE_LIMIT = 5 * 1024 * 1024;
const CHAT_LIMIT = 10 * 1024 * 1024;

const TYPES = {
  'image/jpeg': { extensions: ['.jpg', '.jpeg'], resourceType: 'image', signature: (buffer) => buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff },
  'image/png': { extensions: ['.png'], resourceType: 'image', signature: (buffer) => buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  'image/webp': { extensions: ['.webp'], resourceType: 'image', signature: (buffer) => buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP' },
  'image/gif': { extensions: ['.gif'], resourceType: 'image', signature: (buffer) => buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6)) },
  'application/pdf': { extensions: ['.pdf'], resourceType: 'raw', signature: (buffer) => buffer.subarray(0, 5).toString('ascii') === '%PDF-' },
  'text/plain': { extensions: ['.txt'], resourceType: 'raw', signature: (buffer) => {
    if (buffer.includes(0)) return false;
    try { new TextDecoder('utf-8', { fatal: true }).decode(buffer); return true; } catch { return false; }
  } },
  'application/zip': { extensions: ['.zip'], resourceType: 'raw', signature: (buffer) => buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && [0x03, 0x05, 0x07].includes(buffer[2]) && [0x04, 0x06, 0x08].includes(buffer[3]) },
  'audio/mpeg': { extensions: ['.mp3'], resourceType: 'video', signature: (buffer) => buffer.length >= 3 && (buffer.toString('ascii', 0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) },
  'audio/ogg': { extensions: ['.ogg'], resourceType: 'video', signature: (buffer) => buffer.subarray(0, 4).toString('ascii') === 'OggS' },
  'audio/webm': { extensions: ['.webm'], resourceType: 'video', signature: (buffer) => buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) },
  'video/mp4': { extensions: ['.mp4'], resourceType: 'video', signature: (buffer) => buffer.length >= 8 && buffer.toString('ascii', 4, 8) === 'ftyp' },
  'video/webm': { extensions: ['.webm'], resourceType: 'video', signature: (buffer) => buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) }
};

const CATEGORIES = {
  'content-image': { maxBytes: IMAGE_LIMIT, mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], folder: 'combomaster/content', deliveryType: 'upload' },
  'plan-image': { maxBytes: IMAGE_LIMIT, mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], folder: 'combomaster/plans', deliveryType: 'upload' },
  'profile-avatar': { maxBytes: IMAGE_LIMIT, mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], folder: 'combomaster/profile-avatars', deliveryType: 'authenticated' },
  'progress-photo': { maxBytes: IMAGE_LIMIT, mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], folder: 'combomaster/progress-photos', deliveryType: 'authenticated' },
  'chat-attachment': { maxBytes: CHAT_LIMIT, mimeTypes: Object.keys(TYPES), folder: 'combomaster/chat', deliveryType: 'authenticated' }
};

class UploadValidationError extends Error {
  constructor(message, status = 415) {
    super(message);
    this.name = 'UploadValidationError';
    this.status = status;
    this.code = 'UPLOAD_VALIDATION_FAILED';
  }
}

function getCategory(category) {
  const policy = CATEGORIES[category];
  if (!policy) throw new Error('Unknown upload category');
  return policy;
}

function validateFileHeader(file, category) {
  const policy = getCategory(category);
  const type = TYPES[file.mimetype];
  const extension = path.extname(file.originalname || '').toLowerCase();
  if (!type || !policy.mimeTypes.includes(file.mimetype) || !type.extensions.includes(extension)) {
    throw new UploadValidationError('File format is unsupported. Choose a file with a matching supported extension and MIME type.');
  }
}

function validateFile(file, category) {
  const policy = getCategory(category);
  validateFileHeader(file, category);
  if (!Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new UploadValidationError('The selected file is empty or invalid.', 400);
  }
  if (file.size > policy.maxBytes || file.buffer.length > policy.maxBytes) {
    throw new UploadValidationError(`This upload is limited to ${Math.floor(policy.maxBytes / (1024 * 1024))} MB.`, 413);
  }
  const type = TYPES[file.mimetype];
  if (!type.signature(file.buffer)) {
    throw new UploadValidationError('The file contents do not match the selected file type.');
  }
  return { ...policy, resourceType: type.resourceType, format: path.extname(file.originalname).slice(1).toLowerCase() };
}

function createUploadMiddleware(category) {
  const multer = require('multer');
  const policy = getCategory(category);
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: policy.maxBytes, files: 1 },
    fileFilter: (_request, file, callback) => {
      try {
        validateFileHeader(file, category);
        callback(null, true);
      } catch (error) {
        callback(error);
      }
    }
  }).single('file');
}

module.exports = {
  CATEGORIES,
  UploadValidationError,
  createUploadMiddleware,
  getCategory,
  validateFile
};
