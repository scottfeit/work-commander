import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { Repo } from '../src/core/repo.js';
import { GmailIngestor, backoff } from '../src/integrations/google.js';

const quota = () => Object.assign(new Error("Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user'"), { code: 429 });

describe("Google's per-minute quota", () => {
  it('is waited out and the call retried', async () => {
    let calls = 0;
    const slept: number[] = [];
    const said: string[] = [];
    const r = await backoff(async () => (++calls < 3 ? Promise.reject(quota()) : 'ok'), (m) => said.push(m), [20_000, 40_000, 60_000], async (ms) => void slept.push(ms));
    expect(r).toBe('ok');
    expect(slept).toEqual([20_000, 40_000]);
    expect(said[0]).toMatch(/asked us to slow down; waiting 20s/);
  });
  it('gives up after the waits are used, and passes other errors straight on', async () => {
    await expect(backoff(() => Promise.reject(quota()), undefined, [1, 1], async () => undefined)).rejects.toThrow(/Quota exceeded/);
    let calls = 0;
    await expect(backoff(async () => (calls++, Promise.reject(new Error('invalid_grant'))), undefined, [1, 1], async () => undefined)).rejects.toThrow(/invalid_grant/);
    expect(calls).toBe(1);
  });
});

describe('catching up on a lot of mail', () => {
  const setup = async (failOn?: string, failWith?: any) => {
    const repo = new Repo((await openDatabase('sqlite::memory:')).db);
    await repo.setSync('gmail.historyId', '100');
    const history = Array.from({ length: 5 }, (_, i) => ({ id: String(101 + i), messagesAdded: [{ message: { id: `m${i}`, threadId: `t${i}`, labelIds: ['INBOX'] } }] }));
    const delivered: string[] = [];
    const g: any = {
      gmail: { users: { history: { list: async () => ({ data: { historyId: '200', history } }) } } },
      getThread: async (id: string) => {
        if (id === failOn) throw failWith;
        return { source: 'gmail', kind: 'email_thread', externalId: id, title: id, eventId: id, data: { messages: [{ id: `${id}-1`, author: { email: 'a@x.com' }, text: 'hi', at: new Date().toISOString() }] } };
      },
    };
    const ing = new GmailIngestor(g, { oauth: { gmailQuery: 'in:inbox' }, ingestion: 'polling', pollSeconds: 30 } as any, repo, async (i) => void delivered.push(i.externalId), () => undefined);
    return { repo, ing, delivered };
  };

  it('a stop partway keeps the place: the next poll carries on from there, not from the start', async () => {
    const { repo, ing, delivered } = await setup('t3', new Error('Gmail went away'));
    await ing.pollOnce(); // stops at t3
    expect(delivered).toEqual(['t0', 't1', 't2']);
    expect(await repo.getSync('gmail.historyId')).toBe('103'); // after the third record, not back at 100
  });

  it('a thread that was deleted meanwhile is skipped, and the rest are still read', async () => {
    const { repo, ing, delivered } = await setup('t1', Object.assign(new Error('Requested entity was not found'), { code: 404 }));
    await ing.pollOnce();
    expect(delivered).toEqual(['t0', 't2', 't3', 't4']);
    expect(await repo.getSync('gmail.historyId')).toBe('200');
  });
});
