import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { enqueue } from './queue.js';

export interface EmailMessage {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
}

const transport = nodemailer.createTransport({
  host: config.SMTP_HOST,
  port: config.SMTP_PORT,
  secure: config.SMTP_SECURE,
  auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } : undefined,
});

/** Sends right away. Called by the email worker. */
export async function deliverEmail(msg: EmailMessage): Promise<void> {
  await transport.sendMail({ from: config.MAIL_FROM, ...msg });
}

/** Queues an email; the worker retries on SMTP failures. */
export async function sendEmail(msg: EmailMessage): Promise<void> {
  await enqueue('email', 'send', msg, { attempts: 5 });
}

export function contractUrl(id: number | string): string {
  return `${config.APP_URL}/contracts/${id}`;
}

/** Minimal HTML wrapper so emails read well in Mailpit and real clients. */
export function emailHtml(heading: string, lines: string[], cta?: { label: string; url: string }): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><html><body style="font-family:Georgia,serif;background:#f6f4ef;padding:24px;color:#1d2a26">
  <div style="max-width:560px;margin:auto;background:#fff;border:1px solid #e3ded3;padding:28px">
    <p style="font:600 12px/1 Arial,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:#5b6b64;margin:0 0 18px">Heron Contracts</p>
    <h1 style="font-size:22px;font-weight:500;margin:0 0 16px">${esc(heading)}</h1>
    ${lines.map((l) => `<p style="font:15px/1.55 Arial,sans-serif;margin:0 0 10px">${esc(l)}</p>`).join('')}
    ${cta ? `<p style="margin:22px 0 0"><a href="${cta.url}" style="background:#1f4a3f;color:#fff;padding:10px 16px;text-decoration:none;font:600 14px Arial,sans-serif">${esc(cta.label)}</a></p>` : ''}
  </div></body></html>`;
}
