import type { StreamItem } from '@wc/shared';
import type { IntegrationHub } from '../integrations/hub.js';
import type { AttachmentStore } from './attachments.js';
import { buildForward } from './forwardEmail.js';
import { fetchAttachment } from './itemAttachments.js';
import type { Repo } from './repo.js';

/**
 * Forward button on an email: a draft of the PU's own, in the item's work stream, with the original message below an empty note and its
 * files re-attached. They add the recipients (and a note) and send it, like any draft.
 */
export async function startQuickForward(d: { repo: Repo; hub: IntegrationHub; attachments?: AttachmentStore }, item: StreamItem, messageId?: string) {
  if (item.source !== 'gmail') throw new Error('Only emails can be forwarded');
  if (!item.streamId) throw new Error('Add this item to a work stream first');
  const msgs = item.data.messages ?? [];
  const m = (messageId ? msgs.find((x) => x.id === messageId) : undefined) ?? [...msgs].reverse().find((x) => !x.isFromPU) ?? msgs[msgs.length - 1];
  if (!m) throw new Error('That email has no message to forward');
  const { subject, body, forward } = buildForward(item, m, (await d.repo.getMessageHtml(item.id))[m.id], '');
  const attachments = [];
  let total = 0;
  for (const att of m.attachments ?? []) {
    if (!d.attachments || total + (att.size ?? 0) > 20 * 1_048_576) continue;
    try {
      const data = await fetchAttachment(d.hub, item, { a: att, messageId: m.id });
      total += data.length;
      attachments.push(await d.attachments.save({ streamId: item.streamId, filename: att.name, mimeType: att.mimeType, data, source: 'upload' }));
    } catch {
      /* an attachment that cannot be fetched is left off; the draft still shows the message */
    }
  }
  const proposal = await d.repo.createProposal({
    streamId: item.streamId,
    runId: `quick-${Math.random().toString(36).slice(2, 10)}`,
    kind: 'email_send',
    system: 'google',
    title: `Forward: ${subject.replace(/^Fwd:\s*/i, '').slice(0, 60)}`,
    rationale: 'Started by you with Forward.',
    payload: { to: [], cc: [], subject, body, forward, quick: true, ...(attachments.length ? { attachments } : {}) },
    editable: [
      { key: 'to', label: 'To', type: 'list' },
      { key: 'cc', label: 'Cc', type: 'list' },
      { key: 'subject', label: 'Subject', type: 'text' },
      { key: 'body', label: 'Message (your note, then the forwarded email)', type: 'textarea' },
    ],
    quick: true,
  });
  return { proposal };
}
