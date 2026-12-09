import { forwardHtml } from './forwardEmail.js';
import { emailHtml, withoutSignature } from './emailSignature.js';
import { notFound, conflict } from './errors.js';
import { isQuickRun } from './quickReply.js';
import type { Proposal, Settings, ThreadMessage } from '@wc/shared';
import { Repo } from './repo.js';
import type { IntegrationHub } from '../integrations/hub.js';
import type { GrantService, AuthScheme } from '../onepassword/grants.js';
import type { SecretStore } from '../secrets/store.js';
import { McpConnection, extractRefs } from '../integrations/mcp.js';
import { bus } from './bus.js';
import { MAX_EMAIL_ATTACHMENT_BYTES, type AttachmentStore, type OutFile } from './attachments.js';

function checkEmailSize(files: OutFile[]) {
  const total = files.reduce((n, f) => n + f.data.length, 0);
  if (total > MAX_EMAIL_ATTACHMENT_BYTES) throw new Error(`Attachments total ${(total / 1048576).toFixed(1)} MB; Gmail allows about ${MAX_EMAIL_ATTACHMENT_BYTES / 1048576} MB. Share a Drive link instead.`);
}

type InternalRunner = (name: string, args: any, ctx: { streamId: string | null; runId: string }) => Promise<string>;

/** Replace {{ticket.key}}, {{ticket.url}}, {{p_xxx.key}} and {{p_xxx.url}} in every string of a payload. */
export function fillPlaceholders(payload: Record<string, unknown>, deps: Proposal[]): Record<string, unknown> {
  const withKey = deps.find((d) => (d.result as any)?.key);
  const sub = (v: string) =>
    v.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, path: string) => {
      const [head, field] = path.split('.');
      const src = head === 'ticket' ? withKey : deps.find((d) => d.id === head);
      const val = (src?.result as any)?.[field];
      return val != null ? String(val) : m;
    });
  const walk = (x: unknown): unknown =>
    typeof x === 'string' ? sub(x) : Array.isArray(x) ? x.map(walk) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v)])) : x;
  return walk(payload) as Record<string, unknown>;
}

const asList = (v: unknown) => (Array.isArray(v) ? v.map(String) : String(v ?? '').split(/[,;\s]+/)).map((x) => x.trim()).filter(Boolean);

/**
 * Runs approved proposals against the target systems. Each approved proposal executes as soon as
 * everything it depends on has executed; when no proposal of a run is left undecided, the agent is
 * told what happened (via onRunSettled) so it can continue.
 */
export class Executor {
  onRunSettled?: (runId: string, streamId: string | null, proposals: Proposal[]) => Promise<void>;
  private draining = new Set<string>();
  private redrain = new Set<string>();
  readonly autoApproved = new Set<string>();

  constructor(
    private repo: Repo,
    private hub: IntegrationHub,
    private grants: GrantService,
    private settings: () => Promise<Settings>,
    private secrets: SecretStore,
    private runInternal: () => InternalRunner,
    private attachments?: AttachmentStore,
    private saveSettings?: (patch: Partial<Settings>) => Promise<unknown>,
  ) {}

  async approve(id: string, payload?: Record<string, unknown>, opts: { auto?: boolean } = {}) {
    const p = await this.repo.getProposal(id);
    if (!p) throw notFound('Proposal');
    if (p.status !== 'pending') throw conflict(`Proposal is ${p.status}`);
    if (opts.auto) this.autoApproved.add(id);
    await this.repo.updateProposal(id, { status: 'approved', payload: payload ?? p.payload, error: null });
    await this.repo.audit(opts.auto ? 'policy' : 'pu', 'proposal.approved', { id, kind: p.kind, edited: !!payload && JSON.stringify(payload) !== JSON.stringify(p.originalPayload) });
    await this.drain(p.runId, opts.auto);
    return (await this.repo.getProposal(id))!;
  }

  async reject(id: string, reason?: string) {
    const p = await this.repo.getProposal(id);
    if (!p) throw notFound('Proposal');
    if (p.status !== 'pending') throw conflict(`Proposal is ${p.status}`);
    await this.repo.updateProposal(id, { status: 'rejected', error: reason ?? null });
    await this.repo.audit('pu', 'proposal.rejected', { id, reason });
    await this.drain(p.runId);
  }

  /** Save PU edits without approving. */
  async edit(id: string, payload: Record<string, unknown>) {
    const p = await this.repo.getProposal(id);
    if (!p) throw notFound('Proposal');
    if (p.status !== 'pending') throw conflict(`Proposal is ${p.status}`);
    return this.repo.updateProposal(id, { payload });
  }

  async drain(runId: string, suppressSettle = false) {
    // A drain already in progress may have listed proposals before this approval landed: ask it to go around again.
    if (this.draining.has(runId)) {
      this.redrain.add(runId);
      return;
    }
    this.draining.add(runId);
    try {
      for (;;) {
        this.redrain.delete(runId);
        const all = await this.repo.listProposals({ runId });
        const byId = new Map(all.map((p) => [p.id, p]));
        let progressed = false;
        for (const p of all.filter((x) => x.status === 'approved')) {
          const deps = p.dependsOn.map((d) => byId.get(d)).filter((x): x is Proposal => !!x);
          if (deps.some((d) => ['rejected', 'failed', 'expired', 'withdrawn'].includes(d.status))) {
            await this.repo.updateProposal(p.id, { status: 'failed', error: 'Not executed: a proposal it depends on was rejected or failed' });
            progressed = true;
            continue;
          }
          if (deps.some((d) => d.status !== 'executed')) continue;
          await this.execute(p, deps);
          progressed = true;
        }
        if (!progressed && !this.redrain.has(runId)) break;
      }
      const after = await this.repo.listProposals({ runId });
      const open = after.some((p) => ['pending', 'approved', 'executing'].includes(p.status));
      // Claude is told how its own drafts turned out; a Quick Reply is the PU's and Claude is never woken for it.
      if (!open && !suppressSettle && !isQuickRun(runId) && this.onRunSettled) await this.onRunSettled(runId, after[0]?.streamId ?? null, after);
    } finally {
      this.draining.delete(runId);
    }
  }

  private async execute(p: Proposal, deps: Proposal[]) {
    await this.repo.updateProposal(p.id, { status: 'executing' });
    const payload = fillPlaceholders(p.payload, deps);
    const unresolved = JSON.stringify(payload).match(/\{\{[^}]+\}\}/);
    try {
      if (unresolved) throw new Error(`Unresolved placeholder ${unresolved[0]}`);
      const result = await this.run(p, payload);
      await this.repo.updateProposal(p.id, { status: 'executed', result, payload });
      await this.repo.audit('executor', 'proposal.executed', { id: p.id, kind: p.kind, result });
      // a reply you approved is your next move on it: a "Reopened" stream isn't any more
      if (p.streamId) await this.repo.updateStream(p.streamId, { touch: true, ...(/reply|send|post|comment/.test(p.kind) ? { reopened: false } : {}) });
    } catch (e: any) {
      // It did not go: the draft goes back to waiting, with the reason beside its buttons, so it can be fixed and sent again.
      await this.repo.updateProposal(p.id, { status: 'pending', error: e.message });
      await this.repo.audit('executor', 'proposal.failed', { id: p.id, kind: p.kind, error: e.message });
      bus.publish({ type: 'notify', streamId: p.streamId, title: 'Action failed', body: `${p.title}: ${e.message}` });
    }
  }

  /**
   * Show what was just sent or done in the stream. It has already happened by now, so a failure here is logged and never reported as
   * the action failing: the draft would go back to waiting, and sending it again would do it twice.
   */
  private async afterSend<T>(streamId: string | null, show: () => Promise<T>): Promise<T | null> {
    try {
      return await show();
    } catch (e: any) {
      console.warn(`[executor] done, but could not show it in the work stream yet: ${e.message}`);
      // Say so where you will see it: it was sent, but it is not in the stream's tabs yet.
      if (streamId) await this.repo.addChat({ streamId, role: 'system', content: `It was sent, but I could not add it to this work stream yet (${e.message}). Ask me to add it, or it will appear when it next syncs.` }).catch(() => undefined);
      return null;
    }
  }

  private async attachInbound(streamId: string | null, make: () => Promise<Parameters<Repo['upsertItem']>[0]> | Parameters<Repo['upsertItem']>[0]) {
    return this.afterSend(streamId, async () => {
      const { item } = await this.repo.upsertItem({ ...(await make()), streamId });
      if (streamId && item.streamId !== streamId) await this.repo.attachItem(item.id, streamId);
      return item;
    });
  }

  /**
   * After something is sent or created through an MCP server (Slack message, email, ticket), make sure it shows up as an item
   * in the stream's tabs. MCP gives no way to re-fetch it, so the item is built from what was sent. Native drafts aren't sent, so they're skipped.
   */
  private async recordMcpSend(p: Proposal, x: Record<string, any>, resultText: string) {
    if (!p.streamId || /draft/i.test(x.tool)) return;
    const a = x.args ?? {};
    const pu = (await this.settings()).pu;
    const me = { name: pu.name, email: pu.email };
    const at = new Date().toISOString();
    const refs = extractRefs(resultText);
    if (x.system === 'slack' && /(send|post|reply)/i.test(x.tool)) {
      // Sending to a user id opens a DM; the result names the real channel, which later replies will use.
      const channel = resultText.match(/"channel(?:_id)?"\s*:\s*"([CDG][A-Z0-9]+)"/)?.[1] ?? a.channel_id ?? a.channel;
      const text = a.message ?? a.text;
      if (!channel || typeof text !== 'string') return;
      const ts = resultText.match(/"(?:message_ts|ts)"\s*:\s*"([\d.]+)"/)?.[1];
      const msg: ThreadMessage = { id: `sent-${ts ?? p.id}`, author: me, text, at, isFromPU: true };
      const who = a.recipient_name ?? a.user_name ?? a.recipient ?? a.channel_name;
      await this.repo
        .recordSentOrCreate(p.streamId, 'slack', { channel, threadTs: a.thread_ts }, msg, {
          kind: 'slack_thread',
          externalId: `${channel}:${a.thread_ts ?? ts ?? p.id}`,
          title: typeof who === 'string' && who ? (String(channel).startsWith('D') ? `DM with ${who}` : `Slack: ${who}`) : String(channel).startsWith('D') ? 'Slack DM' : 'Slack message',
          url: refs.url,
          data: { slack: { channel, channelName: undefined, threadTs: a.thread_ts } },
        })
        .catch(() => undefined);
    } else if (x.system === 'google' && /(send|reply)/i.test(x.tool)) {
      const body = a.body ?? a.message ?? a.text;
      if (typeof body !== 'string') return;
      const threadId = resultText.match(/"threadId"\s*:\s*"([^"]+)"/)?.[1];
      const to = asList(a.to);
      const msg: ThreadMessage = { id: `sent-${p.id}`, author: me, to, cc: asList(a.cc), text: body, at, isFromPU: true };
      await this.repo
        .recordSentOrCreate(p.streamId, 'gmail', { threadId }, msg, { kind: 'email_thread', externalId: threadId ?? `mcp-sent-${p.id}`, title: a.subject || '(no subject)', data: {} })
        .catch(() => undefined);
    } else if (x.system === 'atlassian' && /create/i.test(x.tool) && /(issue|request|ticket)/i.test(x.tool) && refs.key) {
      const flavor = /service|request|jsm/i.test(`${x.tool} ${a.serviceDeskId ?? a.service_desk_id ?? ''}`) ? 'jsm' : 'jira';
      const ticket = { key: refs.key, summary: String(a.summary ?? refs.key), status: 'Open', description: typeof a.description === 'string' ? a.description : undefined, flavor: flavor as 'jsm' | 'jira', comments: [] as ThreadMessage[] };
      await this.repo
        .recordSentOrCreate(p.streamId, flavor, { ticketKey: refs.key }, null, { kind: 'ticket', externalId: refs.key, title: `${refs.key}: ${ticket.summary}`, url: refs.url, data: { ticket } })
        .catch(() => undefined);
    }
  }

  private async run(p: Proposal, x: Record<string, any>): Promise<Record<string, unknown>> {
    if (!this.attachments && Array.isArray(x.attachments) && x.attachments.length) throw new Error('Attachments are not available');
    // A draft started with Quick Reply can still be blank: never send nothing.
    const written = p.kind === 'email_reply' || p.kind === 'email_send' ? withoutSignature(x.body, x.signature_text) : p.kind === 'slack_post' ? x.text : p.kind === 'ticket_comment' ? x.body : p.kind === 'mcp_tool_call' && x.args && x.quick ? x.args.message : 'ok';
    if (typeof written === 'string' && !written.trim() && !(Array.isArray(x.attachments) && x.attachments.length)) throw new Error('Write a message first');
    const files = this.attachments ? await this.attachments.resolve(x.attachments, p.streamId) : [];
    const attached = files.length ? { attachments: files.map((f) => f.filename) } : {};
    switch (p.kind) {
      case 'email_reply': {
        const email = await this.hub.api('email');
        checkEmailSize(files);
        const r = await email.reply({ threadId: x.thread_id, to: asList(x.to), cc: asList(x.cc), subject: x.subject ?? '', body: x.body, html: emailHtml(x.body, x) ?? undefined, files });
        await this.attachInbound(p.streamId, () => email.getThread(r.threadId));
        return { ...r, ...attached };
      }
      case 'email_send': {
        if (!asList(x.to).length) throw new Error('Add who it goes to (the To field) first');
        const email = await this.hub.api('email');
        checkEmailSize(files);
        const r = await email.send({ to: asList(x.to), cc: asList(x.cc), subject: x.subject, body: x.body, html: forwardHtml(x.body, x.forward) ?? emailHtml(x.body, x) ?? undefined, files });
        await this.attachInbound(p.streamId, () => email.getThread(r.threadId));
        return { ...r, ...attached };
      }
      case 'slack_post': {
        const chat = await this.hub.api('chat');
        const r = await chat.postMessage({ channel: x.channel, userEmail: x.recipient_email, text: await slackMentions(chat, String(x.text ?? ''), x.mentions), threadTs: x.thread_ts, files });
        // Track the thread so replies flow back into this stream.
        await this.afterSend(p.streamId, async () => {
          const sent = await chat.getThread(r.channel, x.thread_ts ?? r.ts);
          // A DM or group DM is one flowing conversation: a message posted into it (not in a thread) is not a new "thread" of its own, and it
          // goes into THIS stream's part of the conversation. (The conversation may be held by another work stream, which keeps its own part.)
          const flat = !x.thread_ts && (Repo.slackIsFlat(r.channel, await this.repo.slackFamily(r.channel)) || Repo.isGroupDmName(sent.data.slack?.channelName));
          const dmChat = chat as { getDmConversation?: (c: string, trigger?: string, after?: number) => Promise<Parameters<Repo['upsertItem']>[0]> };
          if (flat && dmChat.getDmConversation && p.streamId) {
            const dm = await dmChat.getDmConversation(r.channel, r.ts, Number(r.ts) - 1);
            await this.repo.placeSlackMessages({ channel: r.channel, toStreamId: p.streamId, messages: dm.data.messages ?? [], title: dm.title, channelName: dm.data.slack?.channelName, flat: true });
          } else {
            const { item } = await this.repo.upsertItem({ ...sent, streamId: p.streamId });
            if (p.streamId && item.streamId !== p.streamId) await this.repo.attachItem(item.id, p.streamId);
          }
        });
        return { ...r, ...attached };
      }
      case 'ticket_create': {
        const t = await this.hub.api('tickets');
        const r =
          x.flavor === 'jsm'
            ? await t.createJsmRequest({ serviceDeskId: x.service_desk_id, requestTypeId: x.type_id, summary: x.summary, description: x.description, requesterEmail: x.requester_email, assignToSelf: true })
            : await t.createJiraIssue({ projectKey: x.project_key, issueType: x.type_id, summary: x.summary, description: x.description, requesterEmail: x.requester_email, assignToSelf: true });
        if (files.length) await t.attach({ key: r.key, files });
        await this.attachInbound(p.streamId, () => t.getIssue(r.key));
        return { ...r, ...attached };
      }
      case 'ticket_comment': {
        const t = await this.hub.api('tickets');
        const issue = await t.getIssue(x.key);
        const r = await t.comment({ key: x.key, body: x.body, public: x.visibility !== 'internal', flavor: issue.data.ticket?.flavor ?? 'jira', files, mentions: Array.isArray(x.mentions) ? x.mentions : undefined });
        await this.attachInbound(p.streamId, () => t.getIssue(x.key));
        return { ...r, key: x.key, ...attached };
      }
      case 'ticket_transition': {
        const t = await this.hub.api('tickets');
        const r = await t.transition({ key: x.key, to: x.to_status, resolution: x.resolution || undefined });
        const moved = await this.attachInbound(p.streamId, () => t.getIssue(x.key));
        if (moved) await this.repo.noteWcTransition(moved.id);
        return { ...r, key: x.key };
      }
      case 'ticket_assign': {
        const t = await this.hub.api('tickets');
        const who = String(x.assignee ?? '').trim();
        const r = await t.assign({ key: x.key, assignee: !who || /^unassign/i.test(who) ? null : /^(me|myself)$/i.test(who) ? 'me' : who });
        await this.attachInbound(p.streamId, () => t.getIssue(x.key));
        return { ...r, key: x.key };
      }
      case 'ticket_link': {
        const t = await this.hub.api('tickets');
        if (!t.linkIssues) throw new Error('Linking issues needs Jira connected directly (not through an MCP server)');
        const keys = asList(x.keys).map((k) => k.trim().toUpperCase()).filter(Boolean);
        if (!keys.length || !x.to_key) throw new Error('Name the issues to link and the issue to link them to');
        const r = await t.linkIssues({ keys, to: String(x.to_key).trim().toUpperCase(), relation: String(x.relation ?? 'relates to') });
        await this.attachInbound(p.streamId, () => t.getIssue(String(x.to_key).trim().toUpperCase()));
        return r;
      }
      case 'ticket_epic':
      case 'ticket_sprint': {
        const t = await this.hub.api('tickets');
        const keys = asList(x.keys).map((k) => k.trim().toUpperCase()).filter(Boolean);
        if (!keys.length) throw new Error('Name the issues first');
        let r: Record<string, unknown>;
        if (p.kind === 'ticket_epic') {
          if (!t.setEpic) throw new Error('Changing the epic needs Jira connected directly (not through an MCP server)');
          r = await t.setEpic({ keys, epic: String(x.epic_key ?? '') });
        } else {
          if (!t.setSprint) throw new Error('Changing the sprint needs Jira connected directly (not through an MCP server)');
          if (!String(x.sprint ?? '').trim()) throw new Error('Name the sprint first');
          r = await t.setSprint({ keys, sprint: String(x.sprint) });
        }
        for (const k of keys) await this.attachInbound(p.streamId, () => t.getIssue(k));
        return { ...r, keys };
      }
      case 'credential_request': {
        const g = await this.grants.create({ streamId: p.streamId, item: x.item, allowedHosts: asList(x.allowed_hosts), authScheme: (x.auth_scheme || 'bearer') as AuthScheme });
        return { grant_id: g.id, item: g.title, allowed_hosts: g.hosts, expires_at: g.expiresAt };
      }
      case 'playbook': {
        // Approving adds the (possibly edited) instruction to the PU's standing instructions.
        const text = String(x.text ?? '').trim();
        if (!text) throw new Error('Write the instruction first');
        if (!this.saveSettings) throw new Error('Cannot save settings here');
        const current = ((await this.settings()).playbooks ?? '').trim();
        if (current.toLowerCase().includes(text.toLowerCase())) return { saved: false, note: 'Already in your playbooks' };
        await this.saveSettings({ playbooks: `${current}${current ? '\n' : ''}- ${text}` });
        return { saved: true };
      }
      case 'stream_close': {
        if (p.streamId) await this.repo.updateStream(p.streamId, { status: 'closed' });
        return { closed: true };
      }
      case 'mcp_tool_call':
      case 'read_approval': {
        if (x.server === 'wc') {
          const text = await this.runInternal()(x.tool, x.args, { streamId: p.streamId, runId: p.runId });
          return { text: text.slice(0, 20_000), ...extractRefs(text) };
        }
        const s = await this.settings();
        const sys = x.system as 'google' | 'slack' | 'atlassian';
        const mcp = s[sys]?.mcp;
        if (!mcp) throw new Error(`No MCP server configured for ${sys}`);
        const conn = await McpConnection.open(mcp, (id) => this.secrets.get(id));
        try {
          const r = await conn.call(x.tool, x.args ?? {});
          // (the tool has already acted: failing to show it in the stream must not make the draft look unsent)
          await this.recordMcpSend(p, x, r.text).catch((e: any) => console.warn(`[executor] done, but could not show it in the work stream yet: ${e.message}`));
          return { text: r.text.slice(0, 20_000), ...extractRefs(r.text) };
        } finally {
          await conn.close();
        }
      }
    }
  }

  /** On restart, proposals mid-execution are unknown state; flag them for the PU. */
  async recoverInterrupted() {
    for (const p of await this.repo.listProposals({ status: ['executing'] })) {
      await this.repo.updateProposal(p.id, { status: 'failed', error: 'Server restarted while executing; check the target system before retrying' });
    }
  }
}

/** "@Name" in a Slack message becomes a real mention (<@U…>) for everyone the draft @-mentioned whom Slack knows. */
export async function slackMentions(chat: { lookupUserByEmail(email: string): Promise<{ id: string } | null> }, text: string, mentions: unknown): Promise<string> {
  if (!Array.isArray(mentions)) return text;
  let out = text;
  for (const m of mentions as { name?: string; email?: string; slackUserId?: string }[]) {
    if (!m?.name || !out.includes(`@${m.name}`)) continue;
    const id = m.slackUserId || (m.email ? (await chat.lookupUserByEmail(m.email).catch(() => null))?.id : undefined);
    if (id) out = out.split(`@${m.name}`).join(`<@${id}>`);
  }
  return out;
}

