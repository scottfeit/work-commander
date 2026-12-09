import type { StreamItem, ThreadMessage } from '@wc/shared';
import { textHtml } from './emailSignature.js';

/**
 * A real forward of an email: the sender's note on top, then the original message below it ("---------- Forwarded message ---------", who
 * sent it, when, to whom, its subject, and its whole text), with the original's attachments re-attached. The original's formatting is
 * kept in the HTML version, as long as the forwarded part of the text is left as it is.
 */

export interface ForwardInfo {
  /** The exact text block that holds the original message at the end of the draft's body. */
  marker: string;
  /** The same block as HTML, with the original's own formatting. */
  html: string;
}

export const forwardSubject = (subject: string) => (/^\s*(fwd?|fw)\s*:/i.test(subject) ? subject.trim() : `Fwd: ${subject.trim() || '(no subject)'}`);

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const who = (name?: string, email?: string) => (name && email ? `${name} <${email}>` : name || email || 'unknown');
const when = (at: string) => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? at : d.toUTCString().replace(' GMT', ' UTC');
};

export function buildForward(item: StreamItem, m: ThreadMessage, originalHtml?: string, note = ''): { subject: string; body: string; forward: ForwardInfo } {
  const subject = forwardSubject(m.subject ?? item.title.replace(/^\[[^\]]*\]\s*/, ''));
  const head = [
    ['From', who(m.author.name, m.author.email)],
    ['Date', when(m.at)],
    ['Subject', m.subject ?? item.title],
    ...(m.to?.length ? [['To', m.to.join(', ')]] : []),
    ...(m.cc?.length ? [['Cc', m.cc.join(', ')]] : []),
  ] as [string, string][];
  const marker = `---------- Forwarded message ---------\n${head.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${(m.text ?? '').trim()}`;
  const htmlHead = head.map(([k, v]) => `<b>${k}:</b> ${esc(v)}`).join('<br>\n');
  const html =
    `<div class="gmail_quote"><div dir="ltr" class="gmail_attr">---------- Forwarded message ---------<br>\n${htmlHead}<br></div><br><br>\n` +
    (originalHtml ? `<div>${originalHtml}</div>` : `<div>${textHtml((m.text ?? '').trim())}</div>`) +
    '</div>';
  const n = note.replace(/\s+$/, '');
  return { subject, body: n ? `${n}\n\n${marker}` : marker, forward: { marker, html } };
}

/** The HTML version of a forward when the draft still ends with the forwarded text; null when it was edited (send plain text, as written). */
export function forwardHtml(body: string, forward?: ForwardInfo): string | null {
  if (!forward?.marker || !forward.html) return null;
  const b = (body ?? '').replace(/\s+$/, '');
  if (!b.endsWith(forward.marker.replace(/\s+$/, ''))) return null;
  const note = b.slice(0, b.length - forward.marker.replace(/\s+$/, '').length).replace(/\s+$/, '');
  return `<div dir="ltr">${note ? `${textHtml(note)}<br><br>` : ''}</div>\n${forward.html}`;
}
