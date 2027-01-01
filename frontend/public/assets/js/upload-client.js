(function () {
  const imageTypes = {
    'image/jpeg': ['.jpg', '.jpeg'],
    'image/png': ['.png'],
    'image/webp': ['.webp'],
    'image/gif': ['.gif']
  };
  const chatTypes = {
    ...imageTypes,
    'application/pdf': ['.pdf'],
    'text/plain': ['.txt'],
    'application/zip': ['.zip'],
    'audio/mpeg': ['.mp3'],
    'audio/ogg': ['.ogg'],
    'audio/webm': ['.webm'],
    'video/mp4': ['.mp4'],
    'video/webm': ['.webm']
  };

  function validate(file, { maxBytes = 5 * 1024 * 1024, chat = false } = {}) {
    if (!file) throw new Error('Choose a file to upload.');
    const types = chat ? chatTypes : imageTypes;
    const extensions = types[file.type];
    const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
    if (!extensions || !extensions.includes(extension)) {
      throw new Error('Choose a supported file with a matching file extension.');
    }
    if (file.size > maxBytes) {
      throw new Error(`This upload is limited to ${Math.floor(maxBytes / (1024 * 1024))} MB.`);
    }
  }

  function upload(url, file, { field = 'file', fields = {}, onProgress, maxBytes, chat = false } = {}) {
    validate(file, { maxBytes: maxBytes || (chat ? 10 * 1024 * 1024 : 5 * 1024 * 1024), chat });
    return new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      const formData = new FormData();
      Object.entries(fields).forEach(([name, value]) => formData.append(name, String(value)));
      formData.append(field, file);
      request.open('POST', url);
      request.withCredentials = true;
      request.timeout = 120000;
      request.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable && typeof onProgress === 'function') {
          onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
        }
      });
      request.addEventListener('load', () => {
        let data;
        try { data = JSON.parse(request.responseText); } catch { data = {}; }
        if (request.status < 200 || request.status >= 300) {
          reject(new Error(data.error || `Upload failed (${request.status}).`));
          return;
        }
        resolve(data);
      });
      request.addEventListener('error', () => reject(new Error('Network error while uploading. Retry when your connection is available.')));
      request.addEventListener('timeout', () => reject(new Error('Upload timed out. Check your connection and retry.')));
      request.send(formData);
    });
  }

  window.UploadClient = { upload, validate };
})();
