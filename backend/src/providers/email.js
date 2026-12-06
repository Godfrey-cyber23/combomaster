/**
 * providers/email.js — pluggable email adapter
 * ---------------------------------------------------------------------------
 * Single object with one method: `send({ to, subject, body })`.
 *
 * The active backend is chosen by `EMAIL_PROVIDER` (env):
 *   - 'stub'      (default) — logs to console, returns a fake id.
 *   - 'smtp'      — nodemailer SMTP transport. Requires SMTP_HOST,
 *                   SMTP_PORT, SMTP_USER, SMTP_PASS, EMAIL_FROM.
 *                   TLS is auto-detected from the port (465/587).
 *   - 'resend'    — Resend HTTP API. Requires RESEND_API_KEY,
 *                   EMAIL_FROM.
 *   - 'postmark'  — Postmark server API. Requires POSTMARK_SERVER_TOKEN,
 *                   EMAIL_FROM.
 *
 * All backends return { provider, message_id } on success and throw on
 * failure. The caller marks the recipient 'failed' and stores err.message.
 */

const crypto = require('node:crypto');
const PROVIDER = (process.env.EMAIL_PROVIDER || 'stub').toLowerCase();

const stub = {
  async send({ to, subject, body }) {
    if (!to) throw new Error('Recipient email is required');
    const id = 'stub-' + crypto.randomBytes(6).toString('hex');
    console.log('[email:stub] would email', to, 'subj=', JSON.stringify(subject), '→', JSON.stringify(body));
    return { provider: 'stub', message_id: id };
  }
};

const smtp = {
  _transport: null,
  async _getTransport() {
    if (this._transport) return this._transport;
    let nodemailer;
    try { nodemailer = require('nodemailer'); }
    catch { throw new Error('nodemailer is not installed — run `npm i nodemailer`'); }
    const port = Number(process.env.SMTP_PORT || 587);
    this._transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined
    });
    return this._transport;
  },
  async send({ to, subject, body }) {
    if (!process.env.SMTP_HOST) throw new Error('SMTP env not configured');
    if (!process.env.EMAIL_FROM) throw new Error('EMAIL_FROM env not configured');
    const transport = await this._getTransport();
    const info = await transport.sendMail({
      from: process.env.EMAIL_FROM,
      to, subject: subject || '(no subject)',
      text: body,
      html: body // body is plain text; UI may upgrade to HTML later
    });
    return { provider: 'smtp', message_id: info.messageId };
  }
};

const resend = {
  async send({ to, subject, body }) {
    if (!process.env.RESEND_API_KEY) throw new Error('RESEND_API_KEY not configured');
    if (!process.env.EMAIL_FROM) throw new Error('EMAIL_FROM env not configured');
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM,
        to, subject: subject || '(no subject)',
        text: body,
        html: body
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || ('Resend error ' + res.status));
      err.code = res.status;
      throw err;
    }
    return { provider: 'resend', message_id: data.id };
  }
};

const postmark = {
  async send({ to, subject, body }) {
    if (!process.env.POSTMARK_SERVER_TOKEN) throw new Error('POSTMARK_SERVER_TOKEN not configured');
    if (!process.env.EMAIL_FROM) throw new Error('EMAIL_FROM env not configured');
    const res = await fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Postmark-Server-Token': process.env.POSTMARK_SERVER_TOKEN
      },
      body: JSON.stringify({
        From: process.env.EMAIL_FROM,
        To: to,
        Subject: subject || '(no subject)',
        TextBody: body,
        HtmlBody: body
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ErrorCode) {
      const err = new Error(data.Message || ('Postmark error ' + res.status));
      err.code = data.ErrorCode || res.status;
      throw err;
    }
    return { provider: 'postmark', message_id: data.MessageID };
  }
};

const backends = { stub, smtp, resend, postmark };
const active = backends[PROVIDER] || stub;

module.exports = {
  send: active.send.bind(active),
  provider: PROVIDER,
  available: Object.keys(backends)
};