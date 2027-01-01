const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const config = require('../config');
const { getCollection, getDocument, getFirestore } = require('../firestore');

const BATCH_SIZE = 400;
const LEASE_MS = 15 * 60 * 1000;
const uploadsDirectory = path.resolve(config.uploadDirectory, 'messages');

const PERSONAL_COLLECTIONS = [
  'meal_logs',
  'workout_logs',
  'progress_entries',
  'bookings',
  'checkins',
  'client_notes',
  'plan_assignments',
  'comms_recipients',
  'user_notifications',
  'client_notifications',
  'notification_preferences',
  'user_notification_preferences',
  'push_subscriptions',
  '_password_resets'
];

function safeFailureCode(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return /^[a-z0-9/_-]{1,60}$/i.test(code) ? code : 'operation_failed';
}

async function deleteQuery(collectionName, field, value) {
  const collection = getCollection(collectionName);
  while (true) {
    const snapshot = await collection.where(field, '==', value).limit(BATCH_SIZE).get();
    if (snapshot.empty) return;
    const batch = getFirestore().batch();
    snapshot.docs.forEach((document) => batch.delete(document.ref));
    await batch.commit();
  }
}

async function updateQuery(collectionName, field, value, updates) {
  const collection = getCollection(collectionName);
  while (true) {
    const snapshot = await collection.where(field, '==', value).limit(BATCH_SIZE).get();
    if (snapshot.empty) return;
    const batch = getFirestore().batch();
    snapshot.docs.forEach((document) => batch.update(document.ref, updates));
    await batch.commit();
  }
}

async function mutateQuery(collectionName, field, value, mutate) {
  const collection = getCollection(collectionName);
  while (true) {
    const snapshot = await collection.where(field, '==', value).limit(BATCH_SIZE).get();
    if (snapshot.empty) return;
    const batch = getFirestore().batch();
    snapshot.docs.forEach((document) => batch.update(document.ref, mutate(document.data())));
    await batch.commit();
  }
}

async function deleteReactionsForMessages(messageIds) {
  for (let offset = 0; offset < messageIds.length; offset += 20) {
    const ids = messageIds.slice(offset, offset + 20);
    while (true) {
      const reactions = await getCollection('message_reactions')
        .where('message_id', 'in', ids).limit(BATCH_SIZE).get();
      if (reactions.empty) break;
      const batch = getFirestore().batch();
      reactions.docs.forEach((document) => batch.delete(document.ref));
      await batch.commit();
    }
  }
}

async function deleteMessageArtifacts(userId) {
  const messages = await getCollection('messages')
    .where('user_id', '==', userId).get();
  const messageIds = messages.docs.map((document) => document.id);

  await deleteQuery('message_reactions', 'user_id', userId);
  await deleteReactionsForMessages(messageIds);

  const attachments = await getCollection('message_attachments')
    .where('user_id', '==', userId).get();
  for (const attachment of attachments.docs) {
    const storedName = attachment.get('stored_name');
    if (typeof storedName !== 'string' || path.basename(storedName) !== storedName) continue;
    await fs.unlink(path.join(uploadsDirectory, storedName)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  for (let offset = 0; offset < attachments.docs.length; offset += BATCH_SIZE) {
    const documents = attachments.docs.slice(offset, offset + BATCH_SIZE);
    const batch = getFirestore().batch();
    documents.forEach((document) => batch.delete(document.ref));
    await batch.commit();
  }

  for (let offset = 0; offset < messageIds.length; offset += BATCH_SIZE) {
    const ids = messageIds.slice(offset, offset + BATCH_SIZE);
    const batch = getFirestore().batch();
    ids.forEach((id) => batch.delete(getDocument('messages', id)));
    await batch.commit();
  }
}

async function cancelAndAnonymizeFinancialRecords(userId) {
  const now = new Date();
  await mutateQuery('subscriptions', 'user_id', userId, (subscription) => ({
    user_id: null,
    ...(['active', 'trialing', 'past_due'].includes(subscription.status)
      ? {
          status: 'cancelled',
          cancel_at_period_end: false,
          cancelled_at: now,
          cancel_reason: 'account_deletion'
        }
      : {}),
    account_deleted: true,
    updated_at: now
  }));
  await mutateQuery('subscription_payments', 'user_id', userId, (payment) => ({
    user_id: null,
    account_deleted: true,
    updated_at: now
  }));

  await mutateQuery('shop_orders', 'user_id', userId, () => ({
    user_id: null,
    customer_name: 'Deleted account',
    customer_email: null,
    customer_phone: null,
    account_deleted: true,
    updated_at: now
  }));

  await updateQuery('consent_records', 'user_id', userId, {
    user_id: null,
    recorded_by: null,
    account_deleted: true,
    updated_at: now
  });
}

async function claimDeletion(userId, retryOnly, requestedOperationId) {
  const db = getFirestore();
  const userRef = getDocument('users', userId);
  const newOperationId = requestedOperationId || crypto.randomUUID();
  const now = new Date();

  return db.runTransaction(async (transaction) => {
    const user = await transaction.get(userRef);
    const storedOperationId = user.exists && user.get('deletion_operation_id');
    const operationId = requestedOperationId ||
      (typeof storedOperationId === 'string' ? storedOperationId : newOperationId);
    const operationRef = getDocument('account_deletions', operationId);
    const operation = await transaction.get(operationRef);
    if (operation.exists && operation.get('status') === 'completed') {
      return { status: 'completed', operation: operation.data(), operation_id: operationId };
    }
    if (!user.exists || user.get('role') !== 'client') {
      return { status: 'not_found', operation_id: operationId };
    }
    if (retryOnly && (!operation.exists ||
        !['failed', 'pending', 'processing'].includes(operation.get('status')))) {
      return { status: 'not_retryable', operation_id: operationId };
    }
    const leaseExpiresAt = operation.exists && operation.get('lease_expires_at');
    const leaseDate = leaseExpiresAt?.toDate ? leaseExpiresAt.toDate() : leaseExpiresAt;
    if (operation.exists && operation.get('status') === 'processing' &&
        leaseDate instanceof Date && leaseDate.getTime() > now.getTime()) {
      return { status: 'processing', operation_id: operationId };
    }

    transaction.set(operationRef, {
      user_id: userId,
      status: 'processing',
      current_stage: 'blocking_access',
      failed_stage: null,
      failure_code: null,
      attempts: (Number(operation.get('attempts')) || 0) + 1,
      requested_at: operation.exists ? operation.get('requested_at') : now,
      updated_at: now,
      lease_expires_at: new Date(now.getTime() + LEASE_MS)
    }, { merge: true });
    transaction.set(userRef, {
      deletion_status: 'pending',
      deletion_operation_id: operationId,
      deletion_requested_at: operation.exists ? operation.get('requested_at') : now,
      updated_at: now
    }, { merge: true });
    return { status: 'claimed', user: user.data(), operation_id: operationId };
  });
}

async function setStage(operationId, stage) {
  await getDocument('account_deletions', operationId).set({
    status: 'processing',
    current_stage: stage,
    failed_stage: null,
    updated_at: new Date(),
    lease_expires_at: new Date(Date.now() + LEASE_MS)
  }, { merge: true });
}

async function finishDeletion(userId, email, operationId) {
  const db = getFirestore();
  const userRef = getDocument('users', userId);
  const profileRef = getDocument('client_profiles', userId);
  const operationRef = getDocument('account_deletions', operationId);
  const emailHash = crypto.createHash('sha256').update(email.toLowerCase()).digest('hex');
  const emailRef = getDocument('_user_emails', emailHash);
  const now = new Date();

  await db.runTransaction(async (transaction) => {
    const operation = await transaction.get(operationRef);
    if (operation.exists && operation.get('status') === 'completed') return;
    const user = await transaction.get(userRef);
    if (user.exists && user.get('deletion_status') !== 'pending') {
      throw new Error('Deletion state changed unexpectedly');
    }
    transaction.delete(emailRef);
    transaction.delete(profileRef);
    transaction.delete(userRef);
    transaction.set(operationRef, {
      user_id: null,
      status: 'completed',
      current_stage: null,
      failed_stage: null,
      failure_code: null,
      completed_at: now,
      updated_at: now,
      lease_expires_at: null
    }, { merge: true });
  });
}

async function runAccountDeletion(userId, { retryOnly = false, operationId } = {}) {
  const claim = await claimDeletion(userId, retryOnly, operationId);
  if (claim.status !== 'claimed') return claim;
  const deletionOperationId = claim.operation_id;

  let stage = 'cancel_and_anonymize_financial_records';
  try {
    await setStage(deletionOperationId, stage);
    await cancelAndAnonymizeFinancialRecords(userId);

    stage = 'delete_personal_records';
    await setStage(deletionOperationId, stage);
    for (const collectionName of PERSONAL_COLLECTIONS) {
      await deleteQuery(collectionName, 'user_id', userId);
    }
    await deleteMessageArtifacts(userId);
    await deleteQuery('client_profiles', 'user_id', userId);

    stage = 'revoke_firebase_access';
    await setStage(deletionOperationId, stage);
    if (claim.user.firebase_uid) {
      const auth = require('../firestore').getAuth();
      try {
        await auth.revokeRefreshTokens(claim.user.firebase_uid);
      } catch (error) {
        if (error.code !== 'auth/user-not-found') throw error;
      }
      try {
        await auth.deleteUser(claim.user.firebase_uid);
      } catch (error) {
        if (error.code !== 'auth/user-not-found') throw error;
      }
    }

    stage = 'remove_account_and_login_index';
    await setStage(deletionOperationId, stage);
    await finishDeletion(userId, claim.user.email, deletionOperationId);
    return { status: 'completed', operation_id: deletionOperationId };
  } catch (error) {
    const failureCode = safeFailureCode(error);
    await getDocument('account_deletions', deletionOperationId).set({
      status: 'failed',
      current_stage: null,
      failed_stage: stage,
      failure_code: failureCode,
      updated_at: new Date(),
      lease_expires_at: null
    }, { merge: true });
    console.error('[account-deletion] Cleanup failed:', {
      userId,
      stage,
      code: failureCode
    });
    return {
      status: 'failed',
      operation_id: deletionOperationId,
      failed_stage: stage,
      failure_code: failureCode
    };
  }
}

module.exports = { runAccountDeletion };
