import { nanoid } from 'nanoid';
import type {
  ChatMessage,
  EditableField,
  ItemData,
  ThreadMessage,
  Person,
  Proposal,
  ProposalKind,
  ProposalStatus,
  StreamItem,
  SystemId,
  TicketTarget,
  WorkStream,
  StreamDeadline,
  SearchHit,
  StreamStatus,
  ItemSource,
} from '@wc/shared';
import type { Database, DB } from '../db/index.js';
import { j, now, pj } from '../db/index.js';
import { bus } from './bus.js';
import { Vips, vipActivity, type VipIndex } from './vip.js';
import { slackBaseOf, slackMessageUrl } from '../integrations/slackUrl.js';

/** Where a draft goes: two pending drafts with the same target are versions of one message. null = not comparable. */
export function draftTarget(p: { kind: string; system: string; payload: Record<string, any> }): string | null {
  const x = p.payload ?? {};
  switch (p.kind) {
    case 'email_reply':
      return x.thread_id ? `email_reply:${x.thread_id}` : null;
    case 'slack_post':
      return `slack:${x.channel ?? x.recipient_email ?? ''}:${x.thread_ts ?? ''}`;
    case 'ticket_comment':
      return x.key ? `ticket_comment:${x.key}:${x.visibility ?? ''}` : null;
    case 'ticket_assign':
      return x.key ? `ticket_assign:${x.key}` : null;
    case 'mcp_tool_call': {
      // Messaging tools: same tool to the same conversation.
      const a = x.args ?? {};
      const where = a.channel_id ?? a.channel ?? a.thread_id ?? a.issueIdOrKey ?? a.key;
      return where ? `mcp:${x.server}:${String(x.tool).replace(/_?drafts?/i, '')}:${where}:${a.thread_ts ?? ''}` : null;
    }
    default:
      return null;
  }
}

export type SummaryAuthor = 'claude' | 'you';

type StreamRow = DB['streams'];
type ItemRow = DB['items'];
type ProposalRow = DB['proposals'];

/** Data access for streams, items, proposals and chat. Every mutation publishes a bus event. */
export class Repo {
  private runStates = new Map<string, WorkStream['runState']>();
  /** VIPs: who they are, and the managerial-lineage sync. */
  readonly vips: Vips;
  constructor(public db: Database) {
    this.vips = new Vips(db);
  }
  private vipMemo = new Map<string, { key: string; idx: VipIndex; act: ReturnType<typeof vipActivity> }>();

  /**
   * The red VIP chip: a VIP wrote in this (open) stream, and it isn't dealt with yet. It stays, read or unread, until someone else
   * has written after the VIP and the stream has been read since; then it is cleared for those messages.
   */
  private async streamVip(r: StreamRow): Promise<boolean> {
    if (r.status !== 'open') return false;
    const idx = await this.vips.index();
    if (!idx.emails.size) return false;
    const stamps = await this.db.selectFrom('items').select(['id', 'updated_at']).where('stream_id', '=', r.id).execute();
    const key = stamps.map((x) => `${x.id}@${x.updated_at}`).sort().join('|');
    let memo = this.vipMemo.get(r.id);
    if (!memo || memo.key !== key || memo.idx !== idx) {
      const rows = await this.db.selectFrom('items').select('data').where('stream_id', '=', r.id).execute();
      memo = { key, idx, act: vipActivity(rows, idx) };
      this.vipMemo.set(r.id, memo);
    }
    const { vipAt, otherAfter } = memo.act;
    if (vipAt === null || (r.vip_cleared_at != null && vipAt <= r.vip_cleared_at)) return false;
    if (!r.unread && otherAfter) {
      await this.db.updateTable('streams').set({ vip_cleared_at: vipAt }).where('id', '=', r.id).execute();
      return false;
    }
    return true;
  }

  // ---------- streams ----------
  private async toStream(r: StreamRow): Promise<WorkStream> {
    // A stream started by hand without a title takes the title of the first work item added to it.
    if (r.untitled) {
      const first = await this.db.selectFrom('items').select('title').where('stream_id', '=', r.id).orderBy('updated_at', 'asc').limit(1).executeTakeFirst();
      if (first?.title?.trim()) {
        const title = first.title.trim().slice(0, 120);
        await this.db.updateTable('streams').set({ title, untitled: 0 }).where('id', '=', r.id).execute();
        r = { ...r, title, untitled: 0 };
      }
    }
    const pending = await this.db
      .selectFrom('proposals')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('stream_id', '=', r.id)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    const pendingN = Number(pending?.n ?? 0);
    const latest = await this.db.selectFrom('items').select('source').where('stream_id', '=', r.id).orderBy('updated_at', 'desc').limit(1).executeTakeFirst();
    const items = await this.db.selectFrom('items').select((eb) => eb.fn.countAll<number>().as('n')).where('stream_id', '=', r.id).executeTakeFirst();
    const rs = this.runStates.get(r.id) ?? 'idle';
    return {
      id: r.id,
      title: r.title,
      summary: r.summary,
      status: r.status as WorkStream['status'],
      labels: pj(r.labels, []),
      ticketTarget: pj<TicketTarget | undefined>(r.ticket_target, undefined),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      closedAt: r.closed_at,
      lastActivityAt: r.last_activity_at,
      pendingProposals: pendingN,
      unread: !!r.unread,
      pending: !!r.pending,
      reminderAt: r.reminder_at,
      snoozeUntil: r.snooze_until ?? null,
      backAt: r.back_at ?? null,
      reopenedAt: r.reopened_at ?? null,
      ...(() => {
        const d = pj<{ due?: StreamDeadline | null; promised?: StreamDeadline | null }>(r.deadlines ?? null, {});
        return { deadlines: d, due: d.due ?? null, promised: d.promised ?? null };
      })(),
      lastSource: (latest?.source as WorkStream['lastSource']) ?? undefined,
      itemCount: Number(items?.n ?? 0),
      reason: r.status === 'open' ? await this.streamReason(r, pendingN) : null,
      timers: await this.db
        .selectFrom('timers')
        .select(['id', 'instruction', 'run_at', 'status'])
        .where('stream_id', '=', r.id)
        .where('status', 'in', ['waiting', 'missed', 'running'])
        .orderBy('run_at')
        .execute()
        .then((rows) => rows.map((t) => ({ id: t.id, instruction: t.instruction, at: t.run_at, status: t.status as 'waiting' | 'missed' | 'running' }))),
      vip: await this.streamVip(r),
      timerDone: pj<WorkStream['timerDone']>(r.timer_done ?? null, null),
      waitingOn: r.pending ? pj<{ who: string; since: string } | null>(r.waiting_on ?? null, null) : null,
      runState: rs === 'idle' && pendingN > 0 ? 'waiting_approval' : rs,
    };
  }

  /** Why a work stream is in front of the PU now: the most pressing of what's going on, in a few words. null = nothing notable. */
  private async streamReason(r: StreamRow, pendingN: number): Promise<string | null> {
    const latest = await this.db.selectFrom('items').select(['source', 'data']).where('stream_id', '=', r.id).orderBy('updated_at', 'desc').limit(1).executeTakeFirst();
    const data = pj<ItemData>(latest?.data ?? null, {} as ItemData);
    const msgs = data.messages?.length ? data.messages : (data.ticket?.comments ?? []);
    const last = msgs.length ? msgs.reduce((a, b) => (a.at >= b.at ? a : b)) : null;
    const tool = latest ? ({ gmail: 'email', slack: 'Slack', jira: 'Jira', jsm: 'Jira', gdoc: 'Google Docs' } as Record<string, string>)[latest.source] : undefined;
    const fromOther = last && !last.isFromPU ? `${last.author.name}${tool ? ` on ${tool === 'email' ? 'email' : tool}` : ''}` : null;
    if (r.reopened_at) return fromOther ? `Reopened: new message from ${fromOther}` : 'Reopened by new activity';
    if (r.back_at) return 'Back from snooze';
    if (r.reminder_at) {
      const days = r.pending_at ? Math.max(1, Math.round((Date.parse(r.reminder_at) - Date.parse(r.pending_at)) / 86_400_000)) : null;
      return days ? `Reminder: nothing new in ${days} day${days === 1 ? '' : 's'}` : 'Reminder: nothing new for a while';
    }
    const chat = await this.db.selectFrom('chat_messages').select('role').where('stream_id', '=', r.id).where('role', 'in', ['question', 'user', 'assistant']).orderBy('created_at', 'desc').limit(1).executeTakeFirst();
    if (chat?.role === 'question') return 'Claude has a question for you';
    const due = pj<{ due?: StreamDeadline | null }>(r.deadlines ?? null, {}).due;
    if (due?.at) {
      const ms = Date.parse(due.at) - Date.now();
      if (ms < 0) return 'Overdue';
      if (ms < 2 * 86_400_000) return ms < 86_400_000 ? 'Due within a day' : 'Due tomorrow';
    }
    if (pendingN > 0) return `${pendingN} draft${pendingN === 1 ? '' : 's'} to review`;
    if (r.unread && fromOther) return `New message from ${fromOther}`;
    if (r.unread && Date.now() - Date.parse(r.created_at) < 86_400_000) return 'New work stream';
    return null;
  }

  /** A timed instruction finished (ok) or failed: the ⏱ chip on the tile, until the PU next opens the stream. */
  async setTimerDone(id: string, done: { instruction: string; at: string; ok: boolean }) {
    await this.db.updateTable('streams').set({ timer_done: j(done) }).where('id', '=', id).execute();
  }
  async clearTimerDone(id: string) {
    const r = await this.db.updateTable('streams').set({ timer_done: null }).where('id', '=', id).where('timer_done', 'is not', null).executeTakeFirst();
    if (Number(r.numUpdatedRows) > 0) {
      const st = await this.getStream(id);
      if (st) bus.publish({ type: 'stream.updated', stream: st });
    }
  }

  async setWaitingOn(id: string, w: { who: string; since: string } | null) {
    await this.db.updateTable('streams').set({ waiting_on: w ? j(w) : null }).where('id', '=', id).execute();
    const st = await this.getStream(id);
    if (st) bus.publish({ type: 'stream.updated', stream: st });
  }

  async listStreams(includeClosed: boolean) {
    let q = this.db.selectFrom('streams').selectAll().orderBy('last_activity_at', 'desc');
    if (!includeClosed) q = q.where('status', '=', 'open');
    return Promise.all((await q.execute()).map((r) => this.toStream(r)));
  }

  async getStream(id: string) {
    const r = await this.db.selectFrom('streams').selectAll().where('id', '=', id).executeTakeFirst();
    return r ? this.toStream(r) : null;
  }

  async getStreamRow(id: string) {
    return this.db.selectFrom('streams').selectAll().where('id', '=', id).executeTakeFirst();
  }

  async createStream(input: { title: string; summary: string; labels?: string[]; ticketTarget?: TicketTarget; untitled?: boolean }, by: SummaryAuthor = 'claude') {
    const t = now();
    const row: StreamRow = {
      id: nanoid(10),
      title: input.title,
      summary: input.summary,
      status: 'open',
      labels: j(input.labels ?? []),
      ticket_target: input.ticketTarget ? j(input.ticketTarget) : null,
      agent_session_id: null,
      unread: 1,
      pending: 0,
      pending_at: null,
      reminder_at: null,
      snooze_until: null,
      back_at: null,
      deadlines: null,
      reopened_at: null,
      untitled: input.untitled ? 1 : 0,
      waiting_on: null,
      created_at: t,
      updated_at: t,
      closed_at: null,
      last_activity_at: t,
    };
    await this.db.insertInto('streams').values(row).execute();
    await this.db.insertInto('stream_summaries').values({ stream_id: row.id, summary: row.summary, by, at: t }).execute();
    const s = await this.toStream(row);
    bus.publish({ type: 'stream.updated', stream: s });
    return s;
  }

  async updateStream(
    id: string,
    patch: Partial<{ title: string; summary: string; status: 'open' | 'closed'; labels: string[]; ticketTarget: TicketTarget | null; unread: boolean; pending: boolean; snoozeUntil: string | null; agentSessionId: string | null; touch: boolean; reopened: boolean }>,
    by: SummaryAuthor = 'claude',
  ) {
    const t = now();
    if (patch.summary !== undefined) await this.recordSummary(id, patch.summary, by, t);
    const set: Partial<StreamRow> = { updated_at: t };
    if (patch.title !== undefined) {
      set.title = patch.title;
      set.untitled = 0; // named on purpose: the first item no longer renames it
    }
    if (patch.summary !== undefined) set.summary = patch.summary;
    if (patch.status !== undefined) {
      set.status = patch.status;
      set.closed_at = patch.status === 'closed' ? t : null;
      if (patch.status === 'closed') {
        set.pending = 0; // a closed stream is done, not waiting
        if (patch.unread === undefined) set.unread = 0; // and read, whatever the read settings (new activity reopens it as unread)
        set.reminder_at = null;
        set.snooze_until = null;
        set.back_at = null;
      }
    }
    if (patch.labels !== undefined) set.labels = j(patch.labels);
    if (patch.ticketTarget !== undefined) set.ticket_target = patch.ticketTarget ? j(patch.ticketTarget) : null;
    if (patch.unread !== undefined) set.unread = patch.unread ? 1 : 0;
    if (patch.pending !== undefined) {
      set.pending = patch.pending ? 1 : 0;
      set.pending_at = patch.pending ? t : null;
      if (!patch.pending) set.waiting_on = null; // out of Pending: no longer waiting on anyone
      set.reminder_at = null; // snoozed again, or new activity: the reminder is answered
      set.back_at = null;
      set.snooze_until = patch.pending ? (patch.snoozeUntil ?? null) : null; // plain Pending, or Pending until a date
    }
    // "Reopened" (by new activity) lasts until the PU's next move: marking it Pending, or closing it again. (New activity takes a
    // stream out of Pending too; that doesn't count.)
    if (patch.pending === true || patch.status === 'closed') set.reopened_at = null;
    if (patch.reopened !== undefined) set.reopened_at = patch.reopened ? t : null;
    if (patch.agentSessionId !== undefined) set.agent_session_id = patch.agentSessionId;
    if (patch.touch) set.last_activity_at = t;
    await this.db.updateTable('streams').set(set).where('id', '=', id).execute();
    await this.emitStream(id);
  }

  /**
   * A pending stream has sat untouched too long: bring it back to the top of Open as a Reminder and mark the stream (not its
   * work items) unread.
   */
  async surfaceReminder(id: string) {
    const t = now();
    await this.db.updateTable('streams').set({ pending: 0, pending_at: null, reminder_at: t, unread: 1, last_activity_at: t, updated_at: t }).where('id', '=', id).execute();
    await this.emitStream(id);
  }

  /** A stream's due date and "they'll deliver by" date. */
  async setDeadlines(id: string, d: { due?: StreamDeadline | null; promised?: StreamDeadline | null }) {
    const clean = { ...(d.due ? { due: d.due } : {}), ...(d.promised ? { promised: d.promised } : {}) };
    await this.db.updateTable('streams').set({ deadlines: Object.keys(clean).length ? j(clean) : null, updated_at: now() }).where('id', '=', id).execute();
    await this.emitStream(id);
  }

  /** Snoozed streams whose time has come: back to the top of Open, unread, marked Back. */
  async surfaceSnoozed(nowMs = Date.now()) {
    const t = new Date(nowMs).toISOString();
    const rows = await this.db.selectFrom('streams').select(['id', 'title']).where('status', '=', 'open').where('pending', '=', 1).where('snooze_until', 'is not', null).where('snooze_until', '<=', t).execute();
    for (const r of rows) {
      await this.db.updateTable('streams').set({ pending: 0, pending_at: null, snooze_until: null, back_at: t, unread: 1, last_activity_at: t, updated_at: t }).where('id', '=', r.id).execute();
      await this.emitStream(r.id);
    }
    return rows;
  }

  /** Open pending streams whose last activity (or the moment they were snoozed, if later) is at least `days` ago. */
  async pendingStreamsDue(days: number, nowMs = Date.now()) {
    if (!(days > 0)) return [];
    // (snoozed-to-a-date streams wait for their date instead)
    const rows = await this.db.selectFrom('streams').selectAll().where('status', '=', 'open').where('pending', '=', 1).where('snooze_until', 'is', null).execute();
    const cutoff = nowMs - days * 86_400_000;
    return rows.filter((r) => Math.max(Date.parse(r.last_activity_at), r.pending_at ? Date.parse(r.pending_at) : 0) <= cutoff).map((r) => r.id);
  }

  /** Keep every version of the Overview. Streams created before history existed get their old summary saved undated first. */
  private async recordSummary(id: string, next: string, by: SummaryAuthor, at: string) {
    const cur = await this.db.selectFrom('streams').select('summary').where('id', '=', id).executeTakeFirst();
    if (!cur || cur.summary === next) return;
    const has = await this.db.selectFrom('stream_summaries').select('id').where('stream_id', '=', id).limit(1).executeTakeFirst();
    if (!has && cur.summary) await this.db.insertInto('stream_summaries').values({ stream_id: id, summary: cur.summary, by: 'unknown', at: null }).execute();
    await this.db.insertInto('stream_summaries').values({ stream_id: id, summary: next, by, at }).execute();
  }

  /** All versions of a stream's Overview, newest first (the first is the current one). */
  async listSummaries(id: string) {
    const rows = await this.db.selectFrom('stream_summaries').selectAll().where('stream_id', '=', id).orderBy('id', 'desc').execute();
    return rows.map((r) => ({ id: r.id, summary: r.summary, by: r.by as SummaryAuthor | 'unknown', at: r.at }));
  }

  // ---------- Claude Code hand-offs ----------
  async createHandoff(streamId: string, folder: string) {
    const row = { id: nanoid(10), stream_id: streamId, folder, created_at: now(), result_mtime: null, returned_at: null };
    await this.db.insertInto('handoffs').values(row).execute();
    return row;
  }
  listHandoffs() {
    return this.db.selectFrom('handoffs').selectAll().execute();
  }
  latestHandoff(streamId: string) {
    return this.db.selectFrom('handoffs').selectAll().where('stream_id', '=', streamId).orderBy('created_at', 'desc').limit(1).executeTakeFirst();
  }
  async markHandoffReturned(id: string, resultMtime: string) {
    await this.db.updateTable('handoffs').set({ result_mtime: resultMtime, returned_at: now() }).where('id', '=', id).execute();
  }
  /** Hand-offs made before they were tracked are only in the audit log; adopt them so their results still come back. */
  async adoptLoggedHandoffs() {
    const known = new Set((await this.listHandoffs()).map((h) => `${h.stream_id}|${h.folder}`));
    const logged = await this.db.selectFrom('audit_log').selectAll().where('action', '=', 'stream.handoff').orderBy('id', 'asc').execute();
    for (const a of logged) {
      const d = pj<{ streamId?: string; folder?: string }>(a.detail, {});
      if (!d.streamId || !d.folder || known.has(`${d.streamId}|${d.folder}`)) continue;
      known.add(`${d.streamId}|${d.folder}`);
      await this.db.insertInto('handoffs').values({ id: nanoid(10), stream_id: d.streamId, folder: d.folder, created_at: a.at, result_mtime: null, returned_at: null }).execute();
    }
  }

  async emitStream(id: string | null) {
    if (!id) return;
    const s = await this.getStream(id);
    if (s) bus.publish({ type: 'stream.updated', stream: s });
  }

  setRunState(streamId: string | null, state: WorkStream['runState']) {
    if (!streamId) return;
    this.runStates.set(streamId, state);
    void this.emitStream(streamId);
  }

  // ---------- items ----------
  private toItem(r: ItemRow): StreamItem {
    return {
      id: r.id,
      streamId: r.stream_id,
      source: r.source as StreamItem['source'],
      kind: r.kind as StreamItem['kind'],
      externalId: r.external_id,
      title: r.title,
      url: r.url ?? undefined,
      data: pj<ItemData>(r.data, {}),
      updatedAt: r.updated_at,
    };
  }

  async listItems(streamId: string) {
    const rows = await this.db.selectFrom('items').selectAll().where('stream_id', '=', streamId).orderBy('updated_at', 'asc').execute();
    // Tabs the PU has arranged keep their order; the rest follow, oldest activity first.
    return rows
      .map((r, i) => ({ it: this.toItem(r), i }))
      .sort((a, b) => (a.it.data.tabOrder ?? Infinity) - (b.it.data.tabOrder ?? Infinity) || a.i - b.i)
      .map((x) => x.it);
  }

  /** New activity on an item in a work stream: flag its tab until the PU opens it. */
  /** Replace an item's data (e.g. a meeting's brief/follow-up marks) and tell the page. */
  async setItemData(itemId: string, data: ItemData) {
    await this.db.updateTable('items').set({ data: j(data) }).where('id', '=', itemId).execute();
    const it = await this.getItem(itemId);
    if (it) bus.publish({ type: 'item.updated', item: it });
  }

  async markItemUnread(itemId: string, force = false) {
    const it = await this.getItem(itemId);
    if (!it?.streamId || it.data.unread || (it.data.muted && !force)) return; // a silenced item raises a dot only when something breaks through
    const data: ItemData = { ...it.data, unread: true };
    await this.db.updateTable('items').set({ data: j(data) }).where('id', '=', itemId).execute();
    bus.publish({ type: 'item.updated', item: { ...it, data } });
  }

  /** Silence (or un-silence) an item's updates. Updates keep arriving; they just stop making noise. */
  async setItemMuted(itemId: string, muted: boolean) {
    const it = await this.getItem(itemId);
    if (!it) throw new Error('Item not found');
    const data: ItemData = { ...it.data, muted: muted || undefined, unread: muted ? undefined : it.data.unread };
    await this.db.updateTable('items').set({ data: j(data) }).where('id', '=', itemId).execute();
    await this.audit('pu', muted ? 'item.silenced' : 'item.unsilenced', { itemId });
    bus.publish({ type: 'item.updated', item: { ...it, data } });
    if (it.streamId) await this.emitStream(it.streamId);
  }

  async markItemRead(itemId: string) {
    const it = await this.getItem(itemId);
    if (!it?.data.unread) return;
    const data: ItemData = { ...it.data, unread: undefined };
    await this.db.updateTable('items').set({ data: j(data) }).where('id', '=', itemId).execute();
    bus.publish({ type: 'item.updated', item: { ...it, data } });
  }

  /** The PU opened this item: remember when (what arrives after is "new since you last looked"). Not broadcast. */
  async markItemSeen(itemId: string) {
    const it = await this.getItem(itemId);
    if (!it) return;
    await this.db.updateTable('items').set({ data: j({ ...it.data, seenAt: now() }) }).where('id', '=', itemId).execute();
  }

  /** Remember the PU's tab order for a work stream (ids in display order). */
  async setItemOrder(streamId: string, ids: string[]) {
    const at = now();
    for (const [i, id] of ids.entries()) {
      const it = await this.getItem(id);
      if (!it || it.streamId !== streamId) continue;
      const data: ItemData = { ...it.data, tabOrder: i, tabOrderAt: at };
      await this.db.updateTable('items').set({ data: j(data) }).where('id', '=', id).execute();
      bus.publish({ type: 'item.updated', item: { ...it, data } });
    }
  }

  async getItem(id: string) {
    const r = await this.db.selectFrom('items').selectAll().where('id', '=', id).executeTakeFirst();
    return r ? this.toItem(r) : null;
  }

  /** The item an incoming (source, externalId) will land in, if there already is one (same lookup upsertItem does, without writing). */
  async findExistingItem(source: string, externalId: string) {
    const dm = await this.findSlackDmItem(source, externalId);
    const id = dm ? dm.externalId : externalId;
    return (await this.findItem(source, id)) ?? (source === 'slack' ? await this.findAliasItem(id) : null);
  }

  async findAliasItem(externalId: string) {
    const rows = await this.db.selectFrom('items').selectAll().where('source', '=', 'slack').where('data', 'like', `%"${externalId}"%`).execute();
    const hit = rows.map((r) => this.toItem(r)).find((i) => i.data.mergedExternalIds?.includes(externalId));
    return hit ?? null;
  }

  /** The Slack channel an item belongs to (null if it isn't a Slack item). */
  static slackChannelOf(it: { source: string; externalId: string; data: ItemData }) {
    if (it.source !== 'slack') return null;
    return it.data.slack?.channel ?? /^([A-Z][A-Z0-9]{6,})(?::|$)/.exec(it.externalId)?.[1] ?? null;
  }

  /**
   * Slack messages from the same channel that ended up in one work stream are one discussion: fold them into a single item
   * (the earliest), keeping every message and remembering the folded ids so re-ingesting them lands in the same item.
   */
  async mergeSiblingChannelItems(streamId: string) {
    const groups = new Map<string, StreamItem[]>();
    for (const it of await this.listItems(streamId)) {
      const ch = Repo.slackChannelOf(it);
      if (ch) groups.set(ch, [...(groups.get(ch) ?? []), it]);
    }
    let merged = 0;
    for (const [channel, group] of groups) {
      if (group.length < 2) continue;
      const firstAt = (i: StreamItem) => (i.data.messages ?? []).map((m) => m.at).sort()[0] ?? i.updatedAt;
      group.sort((a, b) => firstAt(a).localeCompare(firstAt(b)));
      const [keep, ...rest] = group;
      const messages = new Map((keep.data.messages ?? []).map((m) => [m.id, m]));
      const aliases = new Set([...(keep.data.mergedExternalIds ?? [])]);
      let unread = !!keep.data.unread;
      for (const r of rest) {
        for (const m of r.data.messages ?? []) messages.set(m.id, m);
        aliases.add(r.externalId);
        for (const a of r.data.mergedExternalIds ?? []) aliases.add(a);
        unread = unread || !!r.data.unread;
        await this.db.updateTable('inbound_events').set({ item_id: keep.id }).where('item_id', '=', r.id).execute();
        await this.db.deleteFrom('message_html').where('item_id', '=', r.id).execute();
        await this.db.deleteFrom('items').where('id', '=', r.id).execute();
        bus.publish({ type: 'item.updated', item: { ...r, streamId: null } }); // takes its tab away
        merged++;
      }
      aliases.delete(keep.externalId);
      const label = [keep, ...rest].map((i) => /^(#[^\s:]+)/.exec(i.title)?.[1]).find(Boolean);
      const data: ItemData = {
        ...keep.data,
        messages: [...messages.values()].sort((a, b) => a.at.localeCompare(b.at)),
        mergedExternalIds: [...aliases],
        slack: { channel, channelName: keep.data.slack?.channelName, threadTs: keep.data.slack?.threadTs ?? '' },
        unread: unread || undefined,
      };
      await this.db.updateTable('items').set({ title: label ?? keep.title, data: j(data), updated_at: now() }).where('id', '=', keep.id).execute();
      const item = await this.getItem(keep.id);
      if (item) bus.publish({ type: 'item.updated', item });
    }
    if (merged) await this.emitStream(streamId);
    return merged;
  }

  /** Cleanup pass over every stream (items that were filed before channel discussions were folded together). */
  async mergeAllChannelItems() {
    let n = 0;
    for (const s of await this.listStreams(true)) n += await this.mergeSiblingChannelItems(s.id);
    return n;
  }

  /** The channel id when `externalId` ("D…" or "D…:ts") is a Slack DM. */
  static slackDmChannel(source: string, externalId: string) {
    // D… is a DM; "<channel>:dm" is how the ingestor labels a whole conversation (including group DMs).
    return source === 'slack' ? /^(D[A-Z0-9]+)(?::.*)?$/.exec(externalId)?.[1] ?? /^([A-Z][A-Z0-9]+):dm(?:@.*)?$/.exec(externalId)?.[1] ?? null : null;
  }

  private slackBase?: string | null;
  /** The workspace address, learned from any Slack link seen (Slack links carry it; messages alone do not). */
  async slackBaseUrl() {
    if (this.slackBase === undefined) this.slackBase = (await this.getSync('slack.base')) || null;
    return this.slackBase;
  }
  private async noteSlackUrl(url?: string | null) {
    const base = slackBaseOf(url);
    if (!base || base === (await this.slackBaseUrl())) return;
    this.slackBase = base;
    await this.setSync('slack.base', base);
  }
  /** A DM or group DM is one flowing conversation, so its link opens the conversation at its latest message. Null until the workspace address is known. */
  private async flatSlackUrl(channel: string | null, messages: ThreadMessage[] | undefined) {
    const base = await this.slackBaseUrl();
    const last = (messages ?? []).filter((m) => !m.id.startsWith('sent-')).map((m) => m.id).sort((a, b) => Number(a) - Number(b)).pop();
    return base && channel && last ? slackMessageUrl(base, channel, last) : null;
  }
  /** Items that were stored before this: give every DM / group DM item its link (once the workspace address is known). */
  async fillSlackUrls() {
    if (!(await this.slackBaseUrl())) {
      const withUrl = await this.db.selectFrom('items').select('url').where('source', '=', 'slack').where('url', 'is not', null).limit(20).execute();
      for (const r of withUrl) await this.noteSlackUrl(r.url);
    }
    let n = 0;
    for (const it of await this.db.selectFrom('items').selectAll().where('source', '=', 'slack').where('url', 'is', null).execute()) {
      const channel = Repo.slackDmChannel('slack', it.external_id);
      const url = await this.flatSlackUrl(channel, this.toItem(it).data.messages);
      if (!url) continue;
      await this.db.updateTable('items').set({ url }).where('id', '=', it.id).execute();
      const item = await this.getItem(it.id);
      if (item) bus.publish({ type: 'item.updated', item });
      n++;
    }
    return n;
  }

  /** Every Slack item of one channel or conversation. A conversation can be split across work streams, one item per stream. */
  /**
   * Keep stored Slack reactions in step with Slack: `set` replaces a message's reactions (read from Slack); `event` applies one
   * reaction_added / reaction_removed. The PU's own (including ones WC added, which Slack echoes back) only flip "mine",
   * so they are never counted twice. Only the reactions change: no triage, nothing marked unread. Returns the items updated.
   */
  async applySlackReactions(channel: string, change: { set: Map<string, ThreadMessage['reactions']> } | { ts: string; name: string; added: boolean; byPU: boolean }) {
    const touched: string[] = [];
    for (const it of await this.slackFamily(channel)) {
      let changed = false;
      const messages = (it.data.messages ?? []).map((m) => {
        let next = m.reactions ?? [];
        if ('set' in change) {
          if (!change.set.has(m.id)) return m;
          next = change.set.get(m.id) ?? [];
        } else {
          if (m.id !== change.ts) return m;
          const r = next.find((x) => x.name === change.name);
          if (change.added) {
            if (change.byPU && r?.mine) return m;
            next = r ? next.map((x) => (x.name === change.name ? { ...x, count: x.count + 1, mine: x.mine || change.byPU } : x)) : [...next, { name: change.name, count: 1, mine: change.byPU }];
          } else {
            if (!r || (change.byPU && !r.mine)) return m;
            next = r.count > 1 ? next.map((x) => (x.name === change.name ? { ...x, count: x.count - 1, mine: change.byPU ? false : x.mine } : x)) : next.filter((x) => x.name !== change.name);
          }
        }
        if (JSON.stringify(next) === JSON.stringify(m.reactions ?? [])) return m;
        changed = true;
        return { ...m, reactions: next.length ? next : undefined };
      });
      if (changed) {
        await this.setItemData(it.id, { ...it.data, messages });
        touched.push(it.id);
      }
    }
    return touched;
  }

  async slackFamily(channel: string): Promise<StreamItem[]> {
    const rows = await this.db
      .selectFrom('items')
      .selectAll()
      .where('source', '=', 'slack')
      .where((eb) => eb.or([eb('external_id', '=', channel), eb('external_id', 'like', `${channel}:%`)]))
      .orderBy('updated_at', 'asc')
      .execute();
    return rows.map((r) => this.toItem(r));
  }

  /** A DM or group DM is one flowing conversation (as opposed to a channel, whose threads are separate discussions). */
  static slackIsFlat(channel: string, family: StreamItem[]) {
    return channel.startsWith('D') || family.some((i) => /:dm(?:@.*)?$/.test(i.externalId) || Repo.isGroupDmName(i.data.slack?.channelName));
  }

  /** A group DM is named "#mpdm-a--b--c-1" by Slack (or "Group DM" over MCP); its id starts with C, like a channel's. */
  static isGroupDmName(name?: string | null) {
    return /^#?mpdm-|^Group DM/i.test(name ?? '');
  }

  /**
   * The item new messages of a DM conversation go to by default: the one holding its latest message (so a conversation carries on
   * in the work stream it is currently being discussed in). Which messages belong to which stream is otherwise the PU's call
   * (moving them) or, later, triage's.
   */
  async findSlackDmItem(source: string, externalId: string) {
    let channel = Repo.slackDmChannel(source, externalId);
    if (!channel && source === 'slack') {
      // A group DM has a C… id, so a single message of it ("<channel>:<ts>") looks like a channel thread. If we already hold that
      // conversation as "<channel>:dm" (in a work stream, open or closed), the message belongs there.
      const ch = /^([A-Z][A-Z0-9]+):\d+\.\d+(?:@.*)?$/.exec(externalId)?.[1];
      if (ch && (await this.db.selectFrom('items').select('id').where('source', '=', 'slack').where((eb) => eb.or([eb('external_id', '=', `${ch}:dm`), eb('external_id', 'like', `${ch}:dm@%`)])).executeTakeFirst())) channel = ch;
    }
    if (!channel) return null;
    const family = await this.slackFamily(channel);
    if (!family.length) return null;
    const latest = (i: StreamItem) => (i.data.messages ?? []).map((m) => m.at).sort().pop() ?? '';
    return [...family].sort((a, b) => latest(b).localeCompare(latest(a)) || b.updatedAt.localeCompare(a.updatedAt))[0];
  }

  /**
   * Put Slack messages into a work stream's item for their conversation (creating it), taking them out of whichever item held
   * them before. This is how a conversation is split by topic: each work stream holds only the messages that belong to it.
   * `toStreamId` null puts them in the conversation's "no stream" item (not relevant to any work stream).
   */
  async placeSlackMessages(input: {
    channel: string;
    toStreamId: string | null;
    messages: ThreadMessage[];
    title: string;
    channelName?: string;
    flat?: boolean;
    /** Leave messages that another work stream holds where they are (a link's "later messages" must not pull in other topics). */
    keepOtherStreams?: boolean;
  }) {
    const family = await this.slackFamily(input.channel);
    const flat = input.flat ?? Repo.slackIsFlat(input.channel, family);
    const holderOf = (id: string) => family.find((i) => i.data.messages?.some((m) => m.id === id));
    const todo = input.messages.filter((m) => {
      const h = holderOf(m.id);
      return !(input.keepOtherStreams && h?.streamId && h.streamId !== input.toStreamId);
    });
    if (!todo.length) return { item: null as StreamItem | null, added: 0, moved: [] as { itemId: string; streamId: string | null; title: string; count: number }[] };
    const first = [...todo].sort((a, b) => a.at.localeCompare(b.at))[0];
    let target =
      input.toStreamId !== null
        ? family.find((i) => i.streamId === input.toStreamId)
        : flat
          ? family.find((i) => !i.streamId && Repo.slackChannelOf(i) === input.channel)
          : holderOf(first.id)?.streamId === null
            ? holderOf(first.id)
            : undefined;
    const t = now();
    let created = false;
    if (!target) {
      const base = flat ? `${input.channel}:dm` : `${input.channel}:${first.id}`;
      const taken = new Set(family.map((i) => i.externalId));
      let externalId = !taken.has(base) ? base : `${base}@${input.toStreamId ?? '-'}`;
      for (let n = 2; taken.has(externalId); n++) externalId = `${base}@${input.toStreamId ?? '-'}~${n}`;
      const row: ItemRow = {
        id: nanoid(12),
        stream_id: input.toStreamId,
        source: 'slack',
        kind: 'slack_thread',
        external_id: externalId,
        title: input.title,
        url: null,
        data: j({ messages: [], slack: { channel: input.channel, channelName: input.channelName, threadTs: first.id } } as ItemData),
        updated_at: t,
      };
      await this.db.insertInto('items').values(row).execute();
      target = this.toItem(row);
      created = true;
    }
    const aliases = new Set(target.data.mergedExternalIds ?? []);
    const moved = new Map<string, { itemId: string; streamId: string | null; title: string; count: number }>();
    const gone = new Map<string, Set<string>>();
    for (const m of todo) {
      const h = holderOf(m.id);
      if (h && h.id !== target.id) {
        gone.set(h.id, (gone.get(h.id) ?? new Set()).add(m.id));
        const e = moved.get(h.id) ?? { itemId: h.id, streamId: h.streamId, title: h.title, count: 0 };
        e.count++;
        moved.set(h.id, e);
        if (!flat) {
          aliases.add(`${input.channel}:${m.id}`);
          if (h.data.slack?.threadTs === m.id) for (const a of [h.externalId, ...(h.data.mergedExternalIds ?? [])]) aliases.add(a);
        }
      }
    }
    const have = new Map((target.data.messages ?? []).map((m) => [m.id, m]));
    let added = 0;
    for (const m of todo) {
      if (!have.has(m.id)) added++;
      have.set(m.id, m);
    }
    aliases.delete(target.externalId);
    const data: ItemData = {
      ...target.data,
      messages: [...have.values()].sort((a, b) => a.at.localeCompare(b.at)),
      mergedExternalIds: aliases.size ? [...aliases] : undefined,
    };
    const url = Repo.slackDmChannel('slack', target.externalId) ? await this.flatSlackUrl(input.channel, data.messages) : null;
    await this.db.updateTable('items').set({ data: j(data), updated_at: t, ...(url ? { url } : {}) }).where('id', '=', target.id).execute();
    const affected = new Set<string>();
    if (input.toStreamId) affected.add(input.toStreamId);
    for (const [holderId, ids] of gone) {
      const h = family.find((i) => i.id === holderId)!;
      const left = (h.data.messages ?? []).filter((m) => !ids.has(m.id));
      if (h.streamId) affected.add(h.streamId);
      if (left.length) {
        const hd: ItemData = { ...h.data, messages: left };
        const hUrl = Repo.slackDmChannel('slack', h.externalId) ? await this.flatSlackUrl(input.channel, left) : null;
        await this.db.updateTable('items').set({ data: j(hd), ...(hUrl ? { url: hUrl } : {}) }).where('id', '=', h.id).execute();
        bus.publish({ type: 'item.updated', item: { ...h, data: hd, url: hUrl ?? h.url } });
      } else {
        await this.db.updateTable('inbound_events').set({ item_id: target.id }).where('item_id', '=', h.id).execute();
        await this.db.deleteFrom('message_html').where('item_id', '=', h.id).execute();
        await this.db.deleteFrom('items').where('id', '=', h.id).execute();
        bus.publish({ type: 'item.updated', item: { ...h, streamId: null } }); // takes its tab away
      }
    }
    const item = (await this.getItem(target.id))!;
    bus.publish({ type: 'item.updated', item });
    for (const id of affected) await this.emitStream(id);
    return { item, added, created, moved: [...moved.values()] };
  }

  /**
   * One-time cleanup of DM items an earlier version split per message: fold them into the first one
   * (only within the same work stream, or when at most one is in a stream).
   */
  async mergeSlackDmItems() {
    const rows = await this.db.selectFrom('items').selectAll().where('source', '=', 'slack').orderBy('updated_at', 'asc').execute();
    const byChannel = new Map<string, ItemRow[]>();
    for (const r of rows) {
      const c = Repo.slackDmChannel('slack', r.external_id);
      if (c) byChannel.set(c, [...(byChannel.get(c) ?? []), r]);
    }
    let merged = 0;
    for (const group of byChannel.values()) {
      if (group.length < 2) continue;
      // A conversation split across work streams has one item per stream on purpose; only duplicates inside one stream are folded.
      const streams = new Set(group.map((r) => r.stream_id));
      if (streams.size > 1 || !group[0].stream_id) continue;
      const keep = group[0];
      const kept = this.toItem(keep);
      const messages = new Map((kept.data.messages ?? []).map((m) => [m.id, m]));
      for (const r of group) {
        if (r.id === keep.id) continue;
        for (const m of this.toItem(r).data.messages ?? []) messages.set(m.id, m);
        await this.db.updateTable('inbound_events').set({ item_id: keep.id }).where('item_id', '=', r.id).execute();
        await this.db.deleteFrom('message_html').where('item_id', '=', r.id).execute();
        await this.db.deleteFrom('items').where('id', '=', r.id).execute();
        merged++;
      }
      const data: ItemData = { ...kept.data, messages: [...messages.values()].sort((a, b) => a.at.localeCompare(b.at)) };
      await this.db.updateTable('items').set({ data: j(data) }).where('id', '=', keep.id).execute();
      const item = await this.getItem(keep.id);
      if (item) bus.publish({ type: 'item.updated', item });
      if (keep.stream_id) await this.emitStream(keep.stream_id);
    }
    return merged;
  }

  async findItem(source: string, externalId: string) {
    const r = await this.db.selectFrom('items').selectAll().where('source', '=', source).where('external_id', '=', externalId).executeTakeFirst();
    return r ? this.toItem(r) : null;
  }

  /**
   * Insert or update an item by (source, externalId). Thread messages are merged by id so repeated
   * ingestion is idempotent. Returns the item and the messages that were new.
   */
  async upsertItem(input: Omit<StreamItem, 'id' | 'updatedAt' | 'streamId'> & { streamId?: string | null }) {
    // Email HTML is kept apart from the item (which Claude reads and the UI lists); only the text stays in item data.
    const htmls = (input.data.messages ?? []).filter((m) => m.html).map((m) => ({ id: m.id, html: m.html! }));
    if (htmls.length) input = { ...input, data: { ...input.data, messages: input.data.messages!.map(({ html: _h, ...m }) => m) } };
    const res = await this.upsertItemInner(input);
    for (const h of htmls) await this.saveMessageHtml(res.item.id, h.id, h.html);
    return res;
  }

  async saveMessageHtml(itemId: string, messageId: string, html: string) {
    await this.db
      .insertInto('message_html')
      .values({ item_id: itemId, message_id: messageId, html })
      .onConflict((oc) => oc.columns(['item_id', 'message_id']).doUpdateSet({ html }))
      .execute();
  }

  /** Original HTML by message id for an item's emails. */
  async getMessageHtml(itemId: string): Promise<Record<string, string>> {
    const rows = await this.db.selectFrom('message_html').select(['message_id', 'html']).where('item_id', '=', itemId).execute();
    return Object.fromEntries(rows.map((r) => [r.message_id, r.html]));
  }

  private async upsertItemInner(input: Omit<StreamItem, 'id' | 'updatedAt' | 'streamId'> & { streamId?: string | null }) {
    // A Slack DM is one conversation: later messages go into its existing item instead of starting a new "thread" per message.
    const dm = await this.findSlackDmItem(input.source, input.externalId);
    if (dm) input = { ...input, externalId: dm.externalId, title: /^Slack (DM|message)\b/.test(dm.title) && input.title ? input.title : dm.title };
    let existing = await this.findItem(input.source, input.externalId);
    if (!existing && input.source === 'slack') {
      // A message that was folded into another item arrives again: it belongs to that item.
      const alias = await this.findAliasItem(input.externalId);
      if (alias) {
        input = { ...input, externalId: alias.externalId, title: alias.title };
        existing = alias;
      }
    }
    if (input.source === 'slack') {
      await this.noteSlackUrl(input.url);
      const flat = Repo.slackDmChannel('slack', input.externalId);
      if (flat) input = { ...input, url: (await this.flatSlackUrl(flat, input.data.messages)) ?? input.url };
    }
    // A conversation can be split across work streams: a message another item of the same conversation already holds stays there.
    let holder: StreamItem | undefined;
    if (input.source === 'slack' && input.data.messages?.length) {
      const channel = input.data.slack?.channel ?? /^([A-Z][A-Z0-9]{6,})(?::|$)/.exec(input.externalId)?.[1];
      if (channel) {
        const claimed = new Map<string, StreamItem>();
        for (const it of await this.slackFamily(channel)) if (it.id !== existing?.id) for (const m of it.data.messages ?? []) claimed.set(m.id, it);
        const mine = input.data.messages.filter((m) => !claimed.has(m.id));
        if (mine.length !== input.data.messages.length) {
          holder = claimed.get(input.data.messages.find((m) => claimed.has(m.id))!.id);
          input = { ...input, data: { ...input.data, messages: mine } };
          if (!mine.length && !existing) return { item: holder!, newMessages: [] as ThreadMessage[], created: false, changed: false, ticketMeta: undefined };
        }
      }
    }
    const t = now();
    if (!existing) {
      const row: ItemRow = {
        id: nanoid(12),
        stream_id: input.streamId ?? null,
        source: input.source,
        kind: input.kind,
        external_id: input.externalId,
        title: input.title,
        url: input.url ?? null,
        data: j(input.data),
        updated_at: t,
      };
      await this.db.insertInto('items').values(row).execute();
      const item = this.toItem(row);
      bus.publish({ type: 'item.updated', item });
      return { item, newMessages: input.data.messages ?? [], created: true, changed: true, ticketMeta: undefined };
    }
    const prev = existing.data;
    const before = stable(prev); // (the code below edits prev in place)
    const incoming = input.data.messages ?? [];
    // A locally recorded copy of something the PU sent ("sent-…") gives way to the real message once it arrives.
    // (Slack sends carry a "Sent using Work Commander" footer that the local copy lacks.)
    const norm = (t: string) => t.replace(/\s+/g, ' ').replace(/\s*\*?Sent using\*? Work Commander\s*$/i, '').trim();
    const same = (a: string, b: string) => norm(a) === norm(b);
    const echoes = new Set<string>(); // real messages that are just WC's own sends coming back
    if (prev.messages?.some((m) => m.id.startsWith('sent-'))) {
      const copies = prev.messages.filter((m) => m.id.startsWith('sent-'));
      // The copy is named after the real message ("sent-<ts>"), which settles it however the text was rendered; the text match is the fallback.
      const realIds = new Set([...incoming, ...(prev.messages ?? [])].filter((m) => !m.id.startsWith('sent-')).map((m) => m.id));
      for (const x of incoming) if (x.isFromPU && (copies.some((m) => m.id === `sent-${x.id}`) || copies.some((m) => same(x.text, m.text)))) echoes.add(x.id);
      prev.messages = prev.messages.filter((m) => !(m.id.startsWith('sent-') && (realIds.has(m.id.slice(5)) || incoming.some((x) => x.isFromPU && same(x.text, m.text)))));
    }
    const known = new Set((prev.messages ?? []).map((m) => m.id));
    const newMessages = incoming.filter((m) => !known.has(m.id));
    const messages = [...(prev.messages ?? []), ...newMessages].sort((a, b) => a.at.localeCompare(b.at));
    let ticket = input.data.ticket ?? prev.ticket;
    const ticketChanged = !!(prev.ticket && input.data.ticket && (prev.ticket.status !== input.data.ticket.status || prev.ticket.assignee !== input.data.ticket.assignee));
    if (prev.ticket && input.data.ticket) {
      const knownC = new Set(prev.ticket.comments.map((c) => c.id));
      const newComments = input.data.ticket.comments.filter((c) => !knownC.has(c.id));
      newMessages.push(...newComments);
      ticket = { ...input.data.ticket, comments: [...prev.ticket.comments, ...newComments] };
    }
    const data: ItemData = { ...prev, ...input.data, messages: messages.length ? messages : undefined, ticket };
    const streamId = existing.streamId ?? input.streamId ?? null;
    const flatCh = input.source === 'slack' ? Repo.slackDmChannel('slack', existing.externalId) : null;
    if (flatCh) input = { ...input, url: (await this.flatSlackUrl(flatCh, messages)) ?? input.url };
    // Reading something again that has not changed is not activity: leave it (and its "updated" time, which Dismiss and sorting go by) alone.
    if ((input.title || existing.title) === existing.title && (input.url ?? existing.url ?? null) === (existing.url ?? null) && streamId === existing.streamId && stable(data) === before)
      return { item: existing, newMessages: [] as ThreadMessage[], created: false, changed: false, ticketMeta: undefined };
    await this.db
      .updateTable('items')
      .set({ title: input.title || existing.title, url: input.url ?? existing.url ?? null, data: j(data), updated_at: t, stream_id: streamId })
      .where('id', '=', existing.id)
      .execute();
    const item = { ...existing, title: input.title || existing.title, url: input.url ?? existing.url, data, updatedAt: t, streamId };
    bus.publish({ type: 'item.updated', item });
    const ticketMeta = ticketChanged && prev.ticket && input.data.ticket ? { status: [prev.ticket.status, input.data.ticket.status] as [string, string], assignee: [prev.ticket.assignee, input.data.ticket.assignee] as [string | undefined, string | undefined] } : undefined;
    const fresh = newMessages.filter((m) => !echoes.has(m.id));
    return { item, newMessages: fresh, created: false, changed: fresh.length > 0 || ticketChanged, ticketMeta };
  }

  /**
   * Add a message the PU just sent through an MCP server to the stream's matching conversation item.
   * MCP servers give no reliable way to re-fetch the thread, so this records it until the next poll brings the real copy.
   */
  async recordSentMessage(streamId: string, source: 'slack', match: { channel: string; threadTs?: string }, text: string, id: string, pu: { name?: string; email?: string }) {
    const items = (await this.listItems(streamId)).filter((i) => i.source === source && (i.data.slack?.channel ?? i.externalId.split(':')[0]) === match.channel);
    const it = (match.threadTs ? items.find((i) => i.data.slack?.threadTs === match.threadTs) : undefined) ?? items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (!it) return null;
    const m: ThreadMessage = { id: `sent-${id}`, author: { name: pu.name, email: pu.email }, text, at: now(), isFromPU: true };
    const data: ItemData = { ...it.data, messages: [...(it.data.messages ?? []), m] };
    const t = now();
    await this.db.updateTable('items').set({ data: j(data), updated_at: t }).where('id', '=', it.id).execute();
    const item = { ...it, data, updatedAt: t };
    bus.publish({ type: 'item.updated', item });
    return item;
  }

  /**
   * Something the PU sent or created through an MCP server: add it to the stream's matching item, or create the item there.
   * An item that already lives in another work stream is left where it is.
   */
  async recordSentOrCreate(
    streamId: string,
    source: 'slack' | 'gmail' | 'jira' | 'jsm',
    match: { channel?: string; threadTs?: string; threadId?: string; ticketKey?: string },
    msg: ThreadMessage | null,
    create: { kind: StreamItem['kind']; externalId: string; title: string; url?: string; data: ItemData },
  ) {
    const inStream = await this.listItems(streamId);
    if (match.ticketKey && inStream.some((i) => i.data.ticket?.key === match.ticketKey)) return null;
    if (source === 'slack' && match.channel && msg) {
      const r = await this.recordSentMessage(streamId, 'slack', { channel: match.channel, threadTs: match.threadTs }, msg.text, msg.id.replace(/^sent-/, ''), { name: msg.author.name, email: msg.author.email });
      if (r) return r;
    }
    if (source === 'gmail' && match.threadId && msg) {
      const it = inStream.find((i) => i.source === 'gmail' && i.externalId === match.threadId);
      if (it) {
        const t = now();
        const data: ItemData = { ...it.data, messages: [...(it.data.messages ?? []), msg] };
        await this.db.updateTable('items').set({ data: j(data), updated_at: t }).where('id', '=', it.id).execute();
        const item = { ...it, data, updatedAt: t };
        bus.publish({ type: 'item.updated', item });
        return item;
      }
    }
    const data: ItemData = { ...create.data, ...(msg ? { messages: [msg] } : {}) };
    const { item } = await this.upsertItem({ source, kind: create.kind, externalId: create.externalId, title: create.title, url: create.url, data, streamId });
    if (!item.streamId) await this.attachItem(item.id, streamId);
    return (await this.getItem(item.id)) ?? item;
  }

  async attachItem(itemId: string, streamId: string) {
    const cur = await this.getItem(itemId);
    const set: { stream_id: string; updated_at: string; data?: string } = { stream_id: streamId, updated_at: now() };
    // Deliberately (re)attaching an item to a stream overrides an earlier "not relevant" for that stream.
    if (cur && (cur.data.notRelevantTo?.includes(streamId) || cur.data.proposedStream)) {
      const notRelevantTo = (cur.data.notRelevantTo ?? []).filter((x) => x !== streamId);
      // In a work stream now, so a new-stream proposal waiting on it is settled.
      set.data = j({ ...cur.data, notRelevantTo: notRelevantTo.length ? notRelevantTo : undefined, proposedStream: undefined });
    }
    await this.db.updateTable('items').set(set).where('id', '=', itemId).execute();
    const item = await this.getItem(itemId);
    if (item) bus.publish({ type: 'item.updated', item });
    if (item?.source === 'slack') await this.mergeSiblingChannelItems(streamId);
    if (item) this.onAttached?.(item);
  }

  /** Called after an item is attached to a work stream (set by the app: a Slack thread is re-read then, to pick up replies it missed). */
  onAttached?: (item: StreamItem) => void;

  /**
   * Slack threads held but in no work stream (waiting for triage, or skipped) and recently active: their replies are checked for now and
   * then, since they are not followed like the threads of an open stream.
   */
  async waitingSlackThreads(days = 3, max = 40): Promise<StreamItem[]> {
    const rows = await this.db
      .selectFrom('items')
      .selectAll()
      .where('source', '=', 'slack')
      .where('stream_id', 'is', null)
      .where('updated_at', '>', new Date(Date.now() - days * 86_400_000).toISOString())
      .orderBy('updated_at', 'desc')
      .limit(max * 3)
      .execute();
    return rows
      .map((r) => this.toItem(r))
      .filter((i) => /^[A-Z0-9]+:\d+\.\d+$/.test(i.externalId) && !i.data.proposalsMuted && !(i.data.dismissedAt && i.updatedAt <= i.data.dismissedAt))
      .slice(0, max);
  }

  /** The single open work stream that already mentions `needle` (a ticket key) in its title, summary or items; null if none or several. */
  async findOpenStreamMentioning(needle: string, excluded: string[] = []) {
    const n = needle.toLowerCase();
    const like = `%${needle}%`;
    const rows = await this.db.selectFrom('items').select('stream_id').where('stream_id', 'is not', null).where((eb) => eb.or([eb('title', 'like', like), eb('data', 'like', like)])).execute();
    const ids = new Set(rows.map((r) => r.stream_id as string));
    const open = (await this.listStreams(false)).filter((s) => !excluded.includes(s.id) && (ids.has(s.id) || `${s.title} ${s.summary}`.toLowerCase().includes(n)));
    return open.length === 1 ? open[0] : null;
  }

  /** Work streams closed within `days` days, newest first (0 or less: none). Activity on these can reopen them. */
  async recentlyClosedStreams(days: number) {
    if (!(days > 0)) return [];
    const since = Date.now() - days * 86_400_000;
    return (await this.listStreams(true)).filter((s) => s.status === 'closed' && s.closedAt && Date.parse(s.closedAt) >= since).sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''));
  }

  /** The single recently closed work stream that mentions `needle` (a ticket key) in its title, summary or items; null if none or several. */
  async findRecentlyClosedStreamMentioning(needle: string, days: number, excluded: string[] = []) {
    const n = needle.toLowerCase();
    const like = `%${needle}%`;
    const rows = await this.db.selectFrom('items').select('stream_id').where('stream_id', 'is not', null).where((eb) => eb.or([eb('title', 'like', like), eb('data', 'like', like)])).execute();
    const ids = new Set(rows.map((r) => r.stream_id as string));
    const hit = (await this.recentlyClosedStreams(days)).filter((s) => !excluded.includes(s.id) && (ids.has(s.id) || `${s.title} ${s.summary}`.toLowerCase().includes(n)));
    return hit.length === 1 ? hit[0] : null;
  }

  /** Move an item into another open work stream (from a stream, or from the skipped list). */
  async moveItem(itemId: string, toStreamId: string) {
    const it = await this.getItem(itemId);
    if (!it) throw new Error('Item not found');
    const to = await this.getStream(toStreamId);
    if (!to) throw new Error('Work stream not found');
    if (it.streamId === toStreamId) return; // (a closed stream takes items too, and stays closed)
    const from = it.streamId ? await this.getStream(it.streamId) : null;
    await this.attachItem(itemId, toStreamId);
    await this.audit('pu', 'item.moved', { itemId, from: it.streamId, to: toStreamId });
    await this.addChat({ streamId: toStreamId, role: 'system', content: `"${it.title}" moved here${from ? ` from "${from.title}"` : ''}.` });
    await this.updateStream(toStreamId, { touch: true });
    if (from && !(await this.removeIfEmpty(from.id, toStreamId))) {
      await this.addChat({ streamId: from.id, role: 'system', content: `"${it.title}" moved to "${to.title}".` });
      await this.emitStream(from.id);
    }
  }

  /**
   * After the PU moves work items out: a work stream left with no items is removed. Its pending drafts are about what was moved,
   * so they follow it to `movedTo` (or are withdrawn when it left every stream). A stream waiting on a Claude Code hand-off stays.
   * Returns true if the stream was removed.
   */
  async removeIfEmpty(streamId: string | null, movedTo: string | null) {
    if (!streamId || streamId === movedTo) return false;
    const st = await this.getStreamRow(streamId);
    if (!st) return false;
    const left = await this.db.selectFrom('items').select('id').where('stream_id', '=', streamId).limit(1).executeTakeFirst();
    if (left) return false;
    const waiting = await this.db.selectFrom('handoffs').select('id').where('stream_id', '=', streamId).where('returned_at', 'is', null).limit(1).executeTakeFirst();
    if (waiting) return false;
    const pending = await this.listProposals({ streamId, status: ['pending'] });
    if (movedTo) {
      await this.db.updateTable('proposals').set({ stream_id: movedTo }).where('stream_id', '=', streamId).where('status', '=', 'pending').execute();
      for (const p of pending) bus.publish({ type: 'proposal.updated', proposal: { ...p, streamId: movedTo } });
    } else if (pending.length) await this.withdrawProposals(pending.map((p) => p.id), 'its work stream was removed');
    await this.db.deleteFrom('chat_messages').where('stream_id', '=', streamId).execute();
    await this.db.deleteFrom('stream_summaries').where('stream_id', '=', streamId).execute();
    await this.db.deleteFrom('handoffs').where('stream_id', '=', streamId).execute();
    await this.db.deleteFrom('streams').where('id', '=', streamId).execute();
    this.runStates.delete(streamId);
    await this.audit('pu', 'stream.removed_empty', { streamId, title: st.title, movedTo });
    bus.publish({ type: 'stream.deleted', streamId, movedTo });
    return true;
  }

  /**
   * The PU says this item isn't relevant to the work stream. It leaves the stream (it shows up under "Skipped",
   * where it can be triaged again) and triage won't attach it to this stream again.
   */
  async markItemNotRelevant(itemId: string, streamId: string) {
    const it = await this.getItem(itemId);
    if (!it || it.streamId !== streamId) throw new Error('That item is not in this work stream');
    const data: ItemData = { ...it.data, notRelevantTo: [...new Set([...(it.data.notRelevantTo ?? []), streamId])] };
    await this.db.updateTable('items').set({ stream_id: null, data: j(data), updated_at: now() }).where('id', '=', itemId).execute();
    await this.audit('pu', 'item.not_relevant', { itemId, streamId });
    await this.addChat({ streamId, role: 'system', content: `"${it.title}" marked not relevant to this work stream and removed from it.`, meta: { removedItem: { id: it.id, title: it.title } } });
    bus.publish({ type: 'item.updated', item: { ...it, data, streamId: null } });
    await this.emitStream(streamId);
  }

  /** Items the PU took out of this work stream (and that have not come back): what was said about them earlier is not part of the stream. */
  async removedItems(streamId: string): Promise<{ id: string; title: string }[]> {
    const rows = await this.db.selectFrom('chat_messages').select(['meta']).where('stream_id', '=', streamId).where('role', '=', 'system').where('meta', 'like', '%removedItem%').orderBy('created_at', 'desc').limit(30).execute();
    const out = new Map<string, { id: string; title: string }>();
    for (const r of rows) {
      const x = pj<ChatMessage['meta']>(r.meta, {}).removedItem;
      if (x && !out.has(x.id)) out.set(x.id, x);
    }
    const back = new Set((await this.listItems(streamId)).map((i) => i.id));
    return [...out.values()].filter((x) => !back.has(x.id));
  }

  /**
   * The PU turned down Claude's suggested next step. If nothing else is waiting on them in the stream,
   * offer to close it (a normal close proposal the PU still approves). Returns the proposal, or null if not offered.
   */
  async offerCloseAfterDecline(streamId: string | null, suggestionId: string) {
    if (!streamId) return null;
    const stream = await this.getStream(streamId);
    if (!stream || stream.status !== 'open') return null;
    if ((await this.listProposals({ streamId, status: ['pending'] })).length) return null; // drafts or a close already waiting
    if ((await this.listChat(streamId)).some((m) => m.role === 'suggestion' && (m.meta.suggestion?.status ?? 'open') === 'open')) return null; // another next step still open
    const p = await this.createProposal({
      streamId,
      runId: `declined-${suggestionId}`,
      kind: 'stream_close',
      system: 'internal',
      title: 'Close this work stream',
      rationale: 'You turned down the suggested next step and nothing else is pending here.',
      payload: { reason: 'The suggested next step was declined and nothing else is pending.' },
      editable: [{ key: 'reason', label: 'Reason', type: 'readonly' }],
    });
    await this.addChat({ streamId, role: 'system', content: 'You passed on that next step, so I\'ve offered to close this work stream. Approve the close in the drafts pane, or leave it open.' });
    return p;
  }

  // ---------- proposals ----------
  private toProposal(r: ProposalRow): Proposal {
    return {
      id: r.id,
      streamId: r.stream_id,
      runId: r.run_id,
      kind: r.kind as ProposalKind,
      system: r.system as Proposal['system'],
      title: r.title,
      rationale: r.rationale,
      payload: pj(r.payload, {}),
      originalPayload: pj(r.original_payload, {}),
      editable: pj<EditableField[]>(r.editable, []),
      dependsOn: pj<string[]>(r.depends_on, []),
      status: r.status as ProposalStatus,
      result: pj(r.result, null),
      error: r.error,
      createdAt: r.created_at,
      decidedAt: r.decided_at,
      executedAt: r.executed_at,
    };
  }

  async createProposal(input: {
    streamId: string | null;
    runId: string;
    kind: ProposalKind;
    system: SystemId | 'internal';
    title: string;
    rationale: string;
    payload: Record<string, unknown>;
    editable: EditableField[];
    dependsOn?: string[];
    /** A draft the PU started themselves: it doesn't count as Claude starting more work (so it leaves a pending close suggestion alone). */
    quick?: boolean;
  }) {
    const row: ProposalRow = {
      id: `p_${nanoid(8)}`,
      stream_id: input.streamId,
      run_id: input.runId,
      kind: input.kind,
      system: input.system,
      title: input.title,
      rationale: input.rationale,
      payload: j(input.payload),
      original_payload: j(input.payload),
      editable: j(input.editable),
      depends_on: j(input.dependsOn ?? []),
      status: 'pending',
      result: null,
      error: null,
      created_at: now(),
      decided_at: null,
      executed_at: null,
    };
    await this.db.insertInto('proposals').values(row).execute();
    const p = this.toProposal(row);
    bus.publish({ type: 'proposal.updated', proposal: p });
    await this.emitStream(input.streamId);
    // New work on a stream means it isn't finished: drop a close suggestion from an earlier turn.
    if (p.streamId && p.kind !== 'stream_close' && !input.quick) await this.withdrawStaleClose(p.streamId, 'Claude started more work on this stream', p.runId);
    // A new draft to the same place from a later turn replaces the older unsent one (e.g. "change that reply").
    const target = draftTarget(p);
    // Drafts the PU started themselves (Quick Reply) never replace Claude's, and Claude's never replace theirs.
    if (target && !input.quick) {
      const older = (await this.listProposals({ streamId: p.streamId, status: ['pending'] })).filter((x) => x.id !== p.id && x.runId !== p.runId && draftTarget(x) === target && !(x.payload as any).quick);
      // A draft the PU has changed is theirs: it stays, and the new one is shown next to it.
      await this.withdrawProposals(older.filter((x) => !Repo.editedByPU(x)).map((x) => x.id), `replaced by the new draft "${p.title}"`);
    }
    return p;
  }

  /** Has the PU changed this draft from what was proposed? (The mentions list is worked out from the text, so it does not count.) */
  static editedByPU(p: Pick<Proposal, 'payload' | 'originalPayload'>) {
    const plain = (x: Record<string, unknown>) => JSON.stringify(Object.entries(x ?? {}).filter(([k]) => k !== 'mentions').sort(([a], [b]) => a.localeCompare(b)));
    return plain(p.payload) !== plain(p.originalPayload);
  }

  async getProposal(id: string) {
    const r = await this.db.selectFrom('proposals').selectAll().where('id', '=', id).executeTakeFirst();
    return r ? this.toProposal(r) : null;
  }

  async listProposals(filter: { streamId?: string | null; status?: ProposalStatus[]; runId?: string }) {
    let q = this.db.selectFrom('proposals').selectAll().orderBy('created_at', 'asc');
    if (filter.streamId !== undefined) q = filter.streamId === null ? q.where('stream_id', 'is', null) : q.where('stream_id', '=', filter.streamId);
    if (filter.status) q = q.where('status', 'in', filter.status);
    if (filter.runId) q = q.where('run_id', '=', filter.runId);
    return (await q.execute()).map((r) => this.toProposal(r));
  }

  /** Pending drafts aimed at the conversation an item represents (same Slack channel / email thread). */
  async pendingDraftsForItem(streamId: string, item: StreamItem) {
    const channel = item.data.slack?.channel ?? (item.source === 'slack' ? item.externalId.split(':')[0] : undefined);
    const thread = item.data.gmail?.threadId ?? (item.source === 'gmail' ? item.externalId : undefined);
    return (await this.listProposals({ streamId, status: ['pending'] })).filter((p) => {
      const x = p.payload as any;
      const a = x.args ?? {};
      return (!!channel && [x.channel, a.channel_id, a.channel].includes(channel)) || (!!thread && [x.thread_id, a.thread_id, a.threadId].includes(thread));
    });
  }

  /** Mark open questions to the PU as answered-elsewhere (they replied on their own). */
  async supersedeQuestions(streamId: string) {
    let n = 0;
    for (const m of await this.listChat(streamId)) {
      if (m.role === 'question' && !m.meta.question?.answered) {
        await this.updateChatMeta(m.id, { ...m.meta, question: { ...m.meta.question, answered: true } });
        n++;
      }
    }
    return n;
  }

  /** Withdraw pending drafts (never ones already approved or sent), noting it in their stream's chat. */
  async withdrawProposals(ids: string[], why: string) {
    let n = 0;
    for (const id of ids) {
      const x = await this.getProposal(id);
      if (!x || x.status !== 'pending') continue;
      await this.updateProposal(x.id, { status: 'withdrawn', error: why });
      await this.audit('system', 'proposal.withdrawn', { id: x.id, kind: x.kind, why });
      if (x.streamId) {
        await this.addChat({ streamId: x.streamId, role: 'system', content: `Draft "${x.title}" withdrawn: ${why}.` });
        await this.emitStream(x.streamId);
      }
      n++;
    }
    return n;
  }

  /** Withdraw pending "close this stream" suggestions (except ones from `keepRunId`, the turn that is proposing more work alongside them). */
  async withdrawStaleClose(streamId: string, why: string, keepRunId?: string) {
    const stale = (await this.listProposals({ streamId, status: ['pending'] })).filter((x) => x.kind === 'stream_close' && x.runId !== keepRunId);
    for (const x of stale) {
      await this.updateProposal(x.id, { status: 'withdrawn', error: why });
      await this.audit('system', 'proposal.withdrawn', { id: x.id, kind: x.kind, why });
    }
    if (stale.length) {
      await this.emitStream(streamId);
      await this.addChat({ streamId, role: 'system', content: `Close suggestion withdrawn: ${why.charAt(0).toLowerCase() + why.slice(1)}.` });
    }
    return stale.length;
  }

  async updateProposal(id: string, patch: Partial<{ payload: Record<string, unknown>; status: ProposalStatus; result: unknown; error: string | null }>) {
    const set: Partial<ProposalRow> = {};
    if (patch.payload) set.payload = j(patch.payload);
    if (patch.status) {
      set.status = patch.status;
      if (['approved', 'rejected'].includes(patch.status)) set.decided_at = now();
      if (['executed', 'failed'].includes(patch.status)) set.executed_at = now();
    }
    if (patch.result !== undefined) set.result = j(patch.result);
    if (patch.error !== undefined) set.error = patch.error;
    await this.db.updateTable('proposals').set(set).where('id', '=', id).execute();
    const p = (await this.getProposal(id))!;
    bus.publish({ type: 'proposal.updated', proposal: p });
    await this.emitStream(p.streamId);
    return p;
  }

  // ---------- chat ----------
  async addChat(input: { streamId: string | null; role: ChatMessage['role']; content: string; meta?: ChatMessage['meta'] }) {
    const m: ChatMessage = { id: nanoid(12), streamId: input.streamId, role: input.role, content: input.content, meta: input.meta ?? {}, createdAt: now() };
    await this.db.insertInto('chat_messages').values({ id: m.id, stream_id: m.streamId, role: m.role, content: m.content, meta: j(m.meta), created_at: m.createdAt }).execute();
    bus.publish({ type: 'chat.message', message: m });
    return m;
  }

  async updateChatMeta(id: string, meta: ChatMessage['meta']) {
    await this.db.updateTable('chat_messages').set({ meta: j(meta) }).where('id', '=', id).execute();
    const r = await this.db.selectFrom('chat_messages').selectAll().where('id', '=', id).executeTakeFirst();
    if (r) bus.publish({ type: 'chat.message', message: { id: r.id, streamId: r.stream_id, role: r.role as ChatMessage['role'], content: r.content, meta: pj(r.meta, {}), createdAt: r.created_at } });
  }

  async getChat(id: string) {
    const r = await this.db.selectFrom('chat_messages').selectAll().where('id', '=', id).executeTakeFirst();
    return r ? ({ id: r.id, streamId: r.stream_id, role: r.role as ChatMessage['role'], content: r.content, meta: pj(r.meta, {}), createdAt: r.created_at } as ChatMessage) : null;
  }

  async listChat(streamId: string | null, limit = 200) {
    let q = this.db.selectFrom('chat_messages').selectAll().orderBy('created_at', 'asc').limit(limit);
    q = streamId === null ? q.where('stream_id', 'is', null) : q.where('stream_id', '=', streamId);
    return (await q.execute()).map((r) => ({ id: r.id, streamId: r.stream_id, role: r.role as ChatMessage['role'], content: r.content, meta: pj(r.meta, {}), createdAt: r.created_at }) as ChatMessage);
  }

  // ---------- people ----------
  async listPeople() {
    const rows = await this.db.selectFrom('people').selectAll().orderBy('name').execute();
    return rows.map(toPerson);
  }
  async findPersonByEmail(email: string) {
    const r = await this.db.selectFrom('people').selectAll().where('email', '=', email.toLowerCase()).executeTakeFirst();
    return r ? toPerson(r) : null;
  }
  async replacePeople(source: Person['source'], people: Omit<Person, 'id' | 'source'>[]) {
    this.vips.invalidate();
    await this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('people').where('source', '=', source).execute();
      for (const p of people) {
        await tx
          .insertInto('people')
          .values({
            id: nanoid(10),
            name: p.name,
            email: p.email.toLowerCase(),
            title: p.title ?? null,
            department: p.department ?? null,
            manager_email: p.managerEmail?.toLowerCase() ?? null,
            slack_user_id: p.slackUserId ?? null,
            atlassian_account_id: p.atlassianAccountId ?? null,
            source,
          })
          .execute();
      }
    });
    this.vips.invalidate();
    await this.onPeopleChanged?.().catch(() => undefined);
  }
  /** Set by the app: runs after the org chart changes (new managers in the PU's lineage become VIPs). */
  onPeopleChanged?: () => Promise<unknown>;

  // ---------- sync state & audit ----------
  async getSync(key: string) {
    return (await this.db.selectFrom('sync_state').select('value').where('key', '=', key).executeTakeFirst())?.value ?? null;
  }
  async setSync(key: string, value: string) {
    await this.db.insertInto('sync_state').values({ key, value }).onConflict((oc) => oc.column('key').doUpdateSet({ value })).execute();
  }
  async audit(actor: string, action: string, detail: unknown) {
    await this.db.insertInto('audit_log').values({ at: now(), actor, action, detail: j(detail) }).execute();
  }

  /** Dedupe inbound events by (source, externalId). Returns false if already seen. */
  /** WC just changed this ticket's status (e.g. resolved it): remember, so the resulting state isn't treated as new activity. */
  async noteWcTransition(itemId: string) {
    const it = await this.getItem(itemId);
    if (it) await this.db.updateTable('items').set({ data: j({ ...it.data, wcTransitionAt: now() }) }).where('id', '=', itemId).execute();
  }

  /**
   * Find earlier work streams that look like a query (keywords against titles, summaries, item titles and what Claude said or did in
   * their chat). Plain keyword scoring, so it is explainable; `matched` is how many distinct words hit.
   */
  /**
   * Search across everything: work streams (open and closed: title, overview), the messages in work items (including ones not
   * in any stream), and chat. Every word must appear; a "quoted phrase" must appear as written. Newest first.
   */
  async searchAll(query: string, limit = 25): Promise<SearchHit[]> {
    const phrases = [...query.matchAll(/"([^"]+)"/g)].map((m) => m[1].toLowerCase().trim()).filter((x) => x.length >= 2);
    const words = query.replace(/"[^"]*"/g, ' ').toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
    const terms = [...new Set([...phrases, ...words])].slice(0, 8);
    if (!terms.length) return [];
    // (the database narrows it down; every hit is then checked here, so % or _ typed in a search can't widen it)
    const all = (cols: string[]) => (eb: any) => eb.and(terms.map((t) => eb.or(cols.map((c) => eb(eb.fn('lower', [c]), 'like', `%${t}%`)))));
    const has = (text: string) => terms.every((t) => text.toLowerCase().includes(t));
    const snip = (text: string) => {
      const flat = text.replace(/\s+/g, ' ').trim();
      const i = Math.max(0, ...terms.map((t) => flat.toLowerCase().indexOf(t)).filter((n) => n >= 0).slice(0, 1));
      const from = Math.max(0, i - 60);
      return `${from > 0 ? '…' : ''}${flat.slice(from, from + 220)}${from + 220 < flat.length ? '…' : ''}`;
    };
    const streams = new Map((await this.db.selectFrom('streams').select(['id', 'title', 'status']).execute()).map((s) => [s.id, s]));
    const st = (id: string | null) => (id ? streams.get(id) : undefined);
    const out: SearchHit[] = [];

    for (const s of await this.db.selectFrom('streams').selectAll().where(all(['title', 'summary'])).orderBy('last_activity_at', 'desc').limit(limit).execute()) {
      if (!has(`${s.title} ${s.summary}`)) continue;
      out.push({ kind: 'stream', streamId: s.id, streamTitle: s.title, streamStatus: s.status as StreamStatus, snippet: snip(has(s.title) ? s.summary || s.title : s.summary), at: s.last_activity_at });
    }
    // Work items: the stored JSON narrows it down, then the actual title/messages are checked (so markup and ids don't match).
    for (const r of await this.db.selectFrom('items').selectAll().where(all(['title', 'data'])).orderBy('updated_at', 'desc').limit(300).execute()) {
      const data = pj<ItemData>(r.data, {});
      const msgs = [...(data.messages ?? []), ...(data.ticket?.comments ?? [])];
      const m = [...msgs].reverse().find((x) => has(`${r.title} ${x.text}`));
      const body = data.ticket?.description ?? data.body;
      if (!m && !(body && has(`${r.title} ${body}`)) && !has(r.title)) continue;
      const s = st(r.stream_id);
      out.push({ kind: 'message', streamId: r.stream_id, streamTitle: s?.title ?? null, streamStatus: (s?.status as StreamStatus) ?? null, itemId: r.id, itemTitle: r.title, source: r.source as ItemSource, who: m?.author.name ?? m?.author.email, snippet: snip(m?.text ?? body ?? r.title), at: m?.at ?? r.updated_at });
      if (out.filter((x) => x.kind === 'message').length >= limit) break;
    }
    for (const c of await this.db.selectFrom('chat_messages').selectAll().where(all(['content'])).orderBy('created_at', 'desc').limit(limit).execute()) {
      const s = st(c.stream_id);
      if ((c.stream_id && !s) || !has(c.content)) continue;
      out.push({ kind: 'chat', streamId: c.stream_id, streamTitle: s?.title ?? (c.stream_id ? null : 'All open work'), streamStatus: (s?.status as StreamStatus) ?? null, who: c.role === 'user' ? 'You' : c.role === 'assistant' ? 'Claude' : 'Note', snippet: snip(c.content), at: c.created_at });
    }
    return out;
  }

  async searchPastWork(query: string, opts: { excludeStreamId?: string | null; closedOnly?: boolean; limit?: number; minMatched?: number } = {}) {
    const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'was', 'are', 'you', 'your', 'can', 'could', 'please', 'will', 'would', 'about', 'there', 'their', 'what', 'when', 'which', 'into', 'just', 'need', 'hello', 'thanks', 'thank', 'regards']);
    const tokens = [...new Set(query.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [])].filter((t) => !STOP.has(t)).slice(0, 14);
    if (!tokens.length) return [];
    let q = this.db.selectFrom('streams').selectAll().orderBy('last_activity_at', 'desc').limit(500);
    if (opts.closedOnly) q = q.where('status', '=', 'closed');
    const streams = (await q.execute()).filter((s) => s.id !== opts.excludeStreamId);
    if (!streams.length) return [];
    const hits = new Map<string, { score: number; matched: Set<string>; snippet?: string; best: number }>();
    const hit = (id: string) => hits.get(id) ?? hits.set(id, { score: 0, matched: new Set(), best: 0 }).get(id)!;
    for (const s of streams) {
      const title = s.title.toLowerCase();
      const summary = s.summary.toLowerCase();
      for (const t of tokens) {
        const w = (title.includes(t) ? 3 : 0) + (summary.includes(t) ? 2 : 0);
        if (w) Object.assign(hit(s.id), { score: hit(s.id).score + w }), hit(s.id).matched.add(t);
      }
    }
    const ids = new Set(streams.map((s) => s.id));
    const like = (col: any) => (eb: any) => eb.or(tokens.map((t) => eb(col, 'like', `%${t}%`)));
    const items = await this.db.selectFrom('items').select(['stream_id', 'title']).where('stream_id', 'is not', null).where(like('title')).limit(400).execute();
    for (const it of items) {
      if (!it.stream_id || !ids.has(it.stream_id)) continue;
      const title = it.title.toLowerCase();
      for (const t of tokens) if (title.includes(t)) Object.assign(hit(it.stream_id), { score: hit(it.stream_id).score + 2 }), hit(it.stream_id).matched.add(t);
    }
    const chat = await this.db.selectFrom('chat_messages').select(['stream_id', 'content', 'role']).where('role', 'in', ['assistant', 'system']).where(like('content')).orderBy('created_at', 'desc').limit(400).execute();
    for (const m of chat) {
      if (!m.stream_id || !ids.has(m.stream_id)) continue;
      const text = m.content.toLowerCase();
      const found = tokens.filter((t) => text.includes(t));
      const h = hit(m.stream_id);
      for (const t of found) {
        if (!h.matched.has(t)) h.score += 1;
        h.matched.add(t);
      }
      if (found.length > h.best) Object.assign(h, { best: found.length, snippet: m.content.replace(/\s+/g, ' ').slice(0, 260) });
    }
    const byId = new Map(streams.map((s) => [s.id, s]));
    return [...hits]
      .filter(([, h]) => h.matched.size >= (opts.minMatched ?? 1))
      .sort((a, b) => b[1].matched.size - a[1].matched.size || b[1].score - a[1].score)
      .slice(0, opts.limit ?? 5)
      .map(([id, h]) => {
        const s = byId.get(id)!;
        return { id, title: s.title, status: s.status, closedAt: s.closed_at ?? undefined, summary: s.summary.slice(0, 400), snippet: h.snippet, matched: h.matched.size, score: h.score };
      });
  }

  /** Triage proposes a new work stream for an item in no stream (or withdraws the proposal, with null). */
  async proposeStream(itemId: string, p: ItemData['proposedStream'] | null) {
    const it = await this.getItem(itemId);
    if (!it || it.streamId) return;
    // A fresh proposal shows again even if an earlier one was declined.
    const data: ItemData = { ...it.data, proposedStream: p ?? undefined, ...(p ? { dismissedAt: undefined } : {}) };
    await this.db.updateTable('items').set({ data: j(data), updated_at: now() }).where('id', '=', itemId).execute();
    bus.publish({ type: 'item.updated', item: { ...it, data } });
  }

  /** Hide a skipped item from the Skipped list until it has new activity. */
  async dismissSkipped(itemId: string, mute = false) {
    const it = await this.getItem(itemId);
    if (!it || it.streamId) throw new Error('Not a skipped item');
    await this.db.updateTable('items').set({ data: j({ ...it.data, dismissedAt: now(), ...(mute ? { proposalsMuted: true } : {}) }) }).where('id', '=', itemId).execute();
    await this.audit('pu', mute ? 'item.skipped_dismissed_muted' : 'item.skipped_dismissed', { itemId });
  }

  /** Recent items triage passed over (in no stream), with the reason from their latest triage decision. */
  async listSkipped(days = 14, includeDismissed = false) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    // Up to 50 waiting items, and (when asked) up to 50 declined ones: counted separately, so a pile of newer declined items never hides an
    // older one that is still waiting. Scanned newest first, a page at a time.
    const LIMIT = 50;
    const out = [];
    let waiting = 0;
    let declined = 0;
    for (let offset = 0; offset < 1500 && (waiting < LIMIT || (includeDismissed && declined < LIMIT)); offset += 150) {
      const rows = await this.db.selectFrom('items').selectAll().where('stream_id', 'is', null).where('updated_at', '>=', since).orderBy('updated_at', 'desc').limit(150).offset(offset).execute();
      if (!rows.length) break;
      for (const r of rows) {
        const it = this.toItem(r);
        // Dismissed until new activity, or for good when muted ("Dismiss and mute").
        const dismissed = !!it.data.proposalsMuted || (!!it.data.dismissedAt && it.updatedAt <= it.data.dismissedAt);
        if (dismissed ? !includeDismissed || declined >= LIMIT : waiting >= LIMIT) continue;
        const ev = await this.db.selectFrom('inbound_events').select(['decision', 'processed_at']).where('item_id', '=', r.id).where('processed_at', 'is not', null).orderBy('processed_at', 'desc').limit(1).executeTakeFirst();
        const d = pj<{ reason?: string; skipped?: string }>(ev?.decision, {});
        const last = (it.data.messages ?? it.data.ticket?.comments ?? []).slice(-1)[0];
        const prop = it.data.proposedStream;
        dismissed ? declined++ : waiting++;
        out.push({
          id: it.id,
          source: it.source,
          title: it.title,
          updatedAt: it.updatedAt,
          from: last?.author.name ?? last?.author.email ?? '',
          reason: prop ? prop.reason : it.data.notRelevantTo?.length ? 'You marked it not relevant to a work stream' : d.reason ?? (d.skipped === 'authored by PU' ? 'Not triaged: it looks like you sent it (it was sent from your own mailbox)' : d.skipped) ?? '',
          dismissed,
          muted: !!it.data.proposalsMuted,
          ...(prop ? { proposed: { title: prop.title, summary: prop.summary } } : {}),
        });
      }
    }
    return out.sort((x, y) => y.updatedAt.localeCompare(x.updatedAt));
  }

  async recordInbound(source: string, externalId: string, itemId: string | null) {
    try {
      await this.db.insertInto('inbound_events').values({ id: nanoid(12), source, external_id: externalId, item_id: itemId, received_at: now(), processed_at: null, relevant: null, decision: null }).execute();
      return true;
    } catch {
      return false;
    }
  }
  /** Events that were recorded but never judged (e.g. the server stopped mid-triage). Recent ones only. */
  async listUnprocessedInbound(olderThanMs: number, limit = 10) {
    const before = new Date(Date.now() - olderThanMs).toISOString();
    const since = new Date(Date.now() - 3 * 86_400_000).toISOString();
    return this.db.selectFrom('inbound_events').select(['source', 'external_id', 'item_id']).where('processed_at', 'is', null).where('received_at', '<=', before).where('received_at', '>', since).orderBy('received_at', 'asc').limit(limit).execute();
  }

  async markInbound(source: string, externalId: string, relevant: boolean, decision: unknown) {
    await this.db
      .updateTable('inbound_events')
      .set({ processed_at: now(), relevant: relevant ? 1 : 0, decision: j(decision) })
      .where('source', '=', source)
      .where('external_id', '=', externalId)
      .execute();
  }
}

function toPerson(r: DB['people']): Person {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    title: r.title ?? undefined,
    department: r.department ?? undefined,
    managerEmail: r.manager_email ?? undefined,
    slackUserId: r.slack_user_id ?? undefined,
    atlassianAccountId: r.atlassian_account_id ?? undefined,
    source: r.source as Person['source'],
  };
}

/** JSON with sorted keys, for comparing two values regardless of the order their keys were written in. */
function stable(v: unknown): string {
  const norm = (x: any): any => (Array.isArray(x) ? x.map(norm) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().filter((k) => x[k] !== undefined).map((k) => [k, norm(x[k])])) : x);
  return JSON.stringify(norm(v));
}
