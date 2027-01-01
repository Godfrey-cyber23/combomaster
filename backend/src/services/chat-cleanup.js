const fs = require('node:fs/promises');
const path = require('node:path');
const config = require('../config');
const { getCollection, getDocument, getFirestore } = require('../firestore');
const { cleanupUpload } = require('./cloudinary-uploads');

const BATCH_SIZE = 400;
const MESSAGE_UPLOADS_DIRECTORY = path.resolve(config.uploadDirectory, 'messages');

async function deleteByUser(collectionName, userId) {
  while (true) {
    const snapshot = await getCollection(collectionName).where('user_id', '==', userId).limit(BATCH_SIZE).get();
    if (snapshot.empty) return;
    const batch = getFirestore().batch();
    snapshot.docs.forEach((document) => batch.delete(document.ref));
    await batch.commit();
  }
}

async function deleteReactionsForMessages(messageIds) {
  for (let offset = 0; offset < messageIds.length; offset += 20) {
    const ids = messageIds.slice(offset, offset + 20);
    while (true) {
      const reactions = await getCollection('message_reactions').where('message_id', 'in', ids).limit(BATCH_SIZE).get();
      if (reactions.empty) break;
      const batch = getFirestore().batch();
      reactions.docs.forEach((document) => batch.delete(document.ref));
      await batch.commit();
    }
  }
}

async function clearChatForUser(userId) {
  const [messages, attachments] = await Promise.all([
    getCollection('messages').where('user_id', '==', Number(userId)).get(),
    getCollection('message_attachments').where('user_id', '==', Number(userId)).get()
  ]);
  const messageIds = messages.docs.map((document) => Number(document.id)).filter(Number.isInteger);

  for (const attachment of attachments.docs) {
    const storedName = attachment.get('stored_name');
    const assetId = attachment.get('cleanup_asset_id') || attachment.get('upload_asset_id');
    if (assetId) {
      await attachment.ref.set({
        upload_asset_id: null,
        cleanup_asset_id: assetId,
        deletion_requested: true
      }, { merge: true });
      await cleanupUpload(assetId);
    } else if (typeof storedName === 'string' && path.basename(storedName) === storedName) {
      await fs.unlink(path.join(MESSAGE_UPLOADS_DIRECTORY, storedName)).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }

  for (let offset = 0; offset < attachments.docs.length; offset += BATCH_SIZE) {
    const batch = getFirestore().batch();
    attachments.docs.slice(offset, offset + BATCH_SIZE).forEach((document) => batch.delete(document.ref));
    await batch.commit();
  }
  await deleteByUser('message_reactions', Number(userId));
  await deleteReactionsForMessages(messageIds);
  for (let offset = 0; offset < messages.docs.length; offset += BATCH_SIZE) {
    const batch = getFirestore().batch();
    messages.docs.slice(offset, offset + BATCH_SIZE).forEach((document) => batch.delete(document.ref));
    await batch.commit();
  }
  return { messages: messages.size, attachments: attachments.size };
}

module.exports = { clearChatForUser };
