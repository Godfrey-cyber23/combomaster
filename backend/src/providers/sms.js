/**
 * providers/sms.js — pluggable SMS adapter
 * ---------------------------------------------------------------------------
 * Single object with one method: `send({ to, body })`.
 *
 * The active backend is chosen by `SMS_PROVIDER` (env):
 *   - 'stub'     (default) — logs to console, returns a fake provider id.
 *                  Lets the whole feature ship and be exercised today
 *                  without any SMS account.
 *   - 'twilio'   — real Twilio REST API. Requires TWILIO_ACCOUNT_SID,
 *                  TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER.
 *   - 'africastalking' — Africa's Talking gateway. Requires
 *                  AT_USERNAME, AT_API_KEY, AT_FROM (short code).
 *
 * The stub provider returns `{ provider: 'stub', message_id: '...' }`
 * so the campaign / delivery pipeline can run end-to-end in dev.
 *
 * Failures throw `Error` with `.code` when applicable; the caller
 * (admin-comms.js) catches and marks the recipient as 'failed'.
 */

const crypto = require('node:crypto');
const PROVIDER = (process.env.SMS_PROVIDER || 'stub').toLowerCase();

const stub = {
  async send({ to, body }) {
    if (!to) throw new Error('Recipient phone is required');
    const id = 'stub-' + crypto.randomBytes(6).toString('hex');
    console.log('[sms:stub] would send SMS to', to, '→', JSON.stringify(body));
    return { provider: 'stub', message_id: id };
  }
};

const twilio = {
  async send({ to, body }) {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const from = process.env.TWILIO_FROM_NUMBER;
    if (!sid || !token || !from) throw new Error('Twilio env not configured');
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + auth,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({ To: to, From: from, Body: body }).toString()
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error_code) {
      const err = new Error(data.error_message || ('Twilio error ' + res.status));
      err.code = data.error_code || res.status;
      throw err;
    }
    return { provider: 'twilio', message_id: data.sid };
  }
};

const africastalking = {
  async send({ to, body }) {
    const username = process.env.AT_USERNAME;
    const apiKey = process.env.AT_API_KEY;
    const from = process.env.AT_FROM;
    if (!username || !apiKey) throw new Error('Africa\'s Talking env not configured');
    const isSandbox = (process.env.AT_SANDBOX === 'true');
    const url = isSandbox
      ? 'https://api.sandbox.africastalking.com/version1/messaging'
      : 'https://api.africastalking.com/version1/messaging';
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        apiKey,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: new URLSearchParams({ username, to, message: body, from: from || undefined }).toString()
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.errorMessage || ('AT error ' + res.status));
      err.code = res.status;
      throw err;
    }
    const msg = data.SMSMessageData?.Messages?.[0];
    if (msg && msg.status !== 'Success') {
      const err = new Error(msg.status || 'AT send failed');
      err.code = msg.statusCode;
      throw err;
    }
    return { provider: 'africastalking', message_id: msg?.messageId || ('at-' + Date.now()) };
  }
};

const backends = { stub, twilio, africastalking };
const active = backends[PROVIDER] || stub;

module.exports = {
  send: active.send.bind(active),
  provider: PROVIDER,
  available: Object.keys(backends)
};