import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { Repo } from '../src/core/repo.js';
import { defaultSettings } from '../src/core/settings.js';
import { buildTools } from '../src/agent/tools.js';
import { buildForward, forwardHtml, forwardSubject } from '../src/core/forwardEmail.js';

const msg = (over: any = {}) => ({ id: 'm1', author: { name: 'Amazon', email: 'ship@amazon.com' }, to: ['scott@x.com'], cc: [], subject: 'Shipped: PDU (order 112)', text: 'Your package has shipped.\nArriving Dec 10.', at: '2026-12-09T11:00:00.000Z', attachments: [{ id: 'a1', name: 'invoice.pdf', mimeType: 'application/pdf', size: 5, ref: 'r1' }], ...over });
const item: any = { id: 'i1', streamId: 's1', source: 'gmail', kind: 'email_thread', externalId: 't1', title: '[X] Shipped: PDU (order 112)', data: { messages: [msg()] }, updatedAt: '' };

describe('forwarding an email', () => {
  it('Fwd: is added once', () => {
    expect(forwardSubject('Shipped: PDU')).toBe('Fwd: Shipped: PDU');
    expect(forwardSubject('Fwd: Shipped: PDU')).toBe('Fwd: Shipped: PDU');
    expect(forwardSubject('FW: Shipped')).toBe('FW: Shipped');
  });

  it('the draft is the note, then the original message with who sent it, when, to whom and its whole text', () => {
    const { subject, body, forward } = buildForward(item, msg(), '<table><tr><td>Your package</td></tr></table>', 'Jeuri, FYI.');
    expect(subject).toBe('Fwd: Shipped: PDU (order 112)');
    expect(body.startsWith('Jeuri, FYI.\n\n---------- Forwarded message ---------\nFrom: Amazon <ship@amazon.com>')).toBe(true);
    expect(body).toContain('Subject: Shipped: PDU (order 112)');
    expect(body).toContain('To: scott@x.com');
    expect(body.endsWith('Your package has shipped.\nArriving Dec 10.')).toBe(true);
    expect(forward.html).toContain('<table><tr><td>Your package</td></tr></table>'); // the original's own formatting
  });

  it('keeps the original formatting only while the forwarded text is untouched', () => {
    const { body, forward } = buildForward(item, msg(), '<b>fancy</b>', 'FYI');
    expect(forwardHtml(body, forward)).toMatch(/FYI[\s\S]*Forwarded message[\s\S]*<b>fancy<\/b>/);
    expect(forwardHtml(body.replace('Arriving Dec 10.', 'Arriving Dec 11.'), forward)).toBeNull(); // edited: sent as the text you wrote
    expect(forwardHtml('plain email', undefined)).toBeNull();
  });
});

describe('the forward tool', () => {
  const setup = async () => {
    const repo = new Repo((await openDatabase('sqlite::memory:')).db);
    const stream = await repo.createStream({ title: 'PDUs', summary: '' });
    const { item: it } = await repo.upsertItem({ source: 'gmail', kind: 'email_thread', externalId: 't1', title: 'Shipped: PDU', data: { messages: [msg({ attachments: [] })] }, streamId: stream.id });
    const hub = { systemMode: async () => 'api', api: async () => ({ attachment: async () => Buffer.from('x') }) } as any;
    const tools = await buildTools({ streamId: stream.id, runId: 'run1' }, { repo, hub, grants: {} as any, executor: {} as any, settings: async () => defaultSettings() });
    return { repo, stream, it, tool: tools.find((t) => t.name === 'propose_email_forward')! };
  };
  it('makes an email draft that is a real forward, with no signature after the forwarded text', async () => {
    const { repo, stream, it, tool } = await setup();
    expect(tool).toBeTruthy();
    const out = await tool.handler({ item_id: it.id, to: ['jeuri@x.com'], cc: [], note: 'FYI', rationale: 'asked' });
    expect(out).toMatch(/draft pane/);
    const [p] = await repo.listProposals({ streamId: stream.id, status: ['pending'] });
    expect(p.kind).toBe('email_send');
    expect((p.payload as any).subject).toBe('Fwd: Shipped: PDU (order 112)'); // the message's own subject
    expect((p.payload as any).body).toMatch(/^FYI\n\n---------- Forwarded message ---------/);
    expect((p.payload as any).forward.marker).toContain('Your package has shipped.');
    expect((p.payload as any).signature_text).toBeUndefined();
  });
  it('refuses an item that is not an email in this stream', async () => {
    const { repo, tool } = await setup();
    const other = (await repo.upsertItem({ source: 'gmail', kind: 'email_thread', externalId: 't2', title: 'Other', data: { messages: [msg()] } })).item;
    expect(await tool.handler({ item_id: other.id, to: ['a@x.com'], cc: [], rationale: 'r' })).toMatch(/not an email item in this work stream/);
  });
});

describe('sending a forward', () => {
  it('goes out with the original\'s formatting in the HTML version, and as plain text when the forwarded part was edited', async () => {
    const { Executor } = await import('../src/core/executor.js');
    const repo = new Repo((await openDatabase('sqlite::memory:')).db);
    const stream = await repo.createStream({ title: 'PDUs', summary: '' });
    const sent: any[] = [];
    const email = { send: async (i: any) => (sent.push(i), { threadId: 'new1' }), getThread: async () => ({ source: 'gmail', kind: 'email_thread', externalId: 'new1', title: 'Fwd', eventId: 'e', data: { messages: [] } }) };
    const ex = new Executor(repo, { api: async () => email } as any, {} as any, async () => defaultSettings(), {} as any, () => async () => '');
    const { body, forward } = buildForward(item, msg(), '<b>fancy</b>', 'FYI');
    const mk = () => repo.createProposal({ streamId: stream.id, runId: 'r', kind: 'email_send', system: 'google', title: 'f', rationale: '', payload: { to: ['j@x.com'], cc: [], subject: 'Fwd: x', body, forward }, editable: [] } as any);
    const a = await mk();
    await ex.approve(a.id);
    expect(sent[0].html).toMatch(/<b>fancy<\/b>/);
    const b = await mk();
    await ex.approve(b.id, { to: ['j@x.com'], cc: [], subject: 'Fwd: x', body: body.replace('Arriving Dec 10.', 'Arriving later.'), forward });
    expect(sent[1].html).toBeUndefined();
    expect(sent[1].body).toContain('Arriving later.');
  });
});
