import { pool, query } from '../db/pool.js';
import { contractUrl, emailHtml, sendEmail } from '../lib/mailer.js';

interface Recipient {
  email: string;
  name: string;
}

async function users(ids: number[]): Promise<Recipient[]> {
  if (!ids.length) return [];
  return query<Recipient>(pool, 'SELECT email, name FROM users WHERE id IN (?) AND active = 1', [ids]);
}

const label = (title: string | null, id: number) => title || `Contract #${id}`;

export async function emailApprovalNeeded(userIds: number[], c: { id: number; title: string | null }, priority: string): Promise<void> {
  for (const u of await users(userIds)) {
    const subject = `${priority === 'urgent' || priority === 'high' ? `[${priority.toUpperCase()}] ` : ''}Approval needed: ${label(c.title, c.id)}`;
    const lines = [`Hi ${u.name},`, `"${label(c.title, c.id)}" is waiting for your approval (priority: ${priority}).`];
    await sendEmail({
      to: u.email,
      subject,
      text: `${lines.join('\n\n')}\n\n${contractUrl(c.id)}`,
      html: emailHtml('A contract needs your approval', lines, { label: 'Review contract', url: contractUrl(c.id) }),
    });
  }
}

export async function emailOwnerOutcome(
  ownerId: number,
  c: { id: number; title: string | null },
  outcome: 'negotiation' | 'rejected',
  reason: string,
): Promise<void> {
  const [u] = await users([ownerId]);
  if (!u) return;
  const heading = outcome === 'rejected' ? 'Your contract was rejected' : 'Your contract was sent back for negotiation';
  const lines = [
    `Hi ${u.name},`,
    outcome === 'rejected'
      ? `"${label(c.title, c.id)}" was rejected. This is final.`
      : `"${label(c.title, c.id)}" needs changes. Upload a revised version and submit it again.`,
    `${outcome === 'rejected' ? 'Reason' : 'Comment'}: ${reason}`,
  ];
  await sendEmail({
    to: u.email,
    subject: `${outcome === 'rejected' ? 'Rejected' : 'Changes requested'}: ${label(c.title, c.id)}`,
    text: `${lines.join('\n\n')}\n\n${contractUrl(c.id)}`,
    html: emailHtml(heading, lines, { label: 'Open contract', url: contractUrl(c.id) }),
  });
}

export async function emailNoticeDeadlineApproaching(
  orgId: number,
  ownerId: number,
  c: { id: number; title: string | null; notice_deadline: string; end_date: string; auto_renew: boolean },
): Promise<void> {
  const admins = await query<{ id: number }>(pool, "SELECT id FROM users WHERE org_id = ? AND role = 'admin' AND active = 1", [orgId]);
  const ids = [...new Set([ownerId, ...admins.map((a) => a.id)])];
  const recipients = await users(ids);
  if (!recipients.length) return;
  const lines = [
    `The notice deadline for "${label(c.title, c.id)}" is ${c.notice_deadline}, 30 days from now.`,
    c.auto_renew
      ? `If no notice is given by then, it renews automatically the next day.`
      : `The contract ends on ${c.end_date} unless it is renewed.`,
  ];
  await sendEmail({
    to: recipients.map((r) => r.email),
    subject: `Notice deadline in 30 days: ${label(c.title, c.id)}`,
    text: `${lines.join('\n\n')}\n\n${contractUrl(c.id)}`,
    html: emailHtml('Notice deadline in 30 days', lines, { label: 'Open contract', url: contractUrl(c.id) }),
  });
}

export async function emailMention(userIds: number[], c: { id: number; title: string | null }, author: string, body: string): Promise<void> {
  for (const u of await users(userIds)) {
    const lines = [`${author} mentioned you on "${label(c.title, c.id)}":`, body];
    await sendEmail({
      to: u.email,
      subject: `${author} mentioned you: ${label(c.title, c.id)}`,
      text: `${lines.join('\n\n')}\n\n${contractUrl(c.id)}`,
      html: emailHtml('You were mentioned', lines, { label: 'Open contract', url: contractUrl(c.id) }),
    });
  }
}
