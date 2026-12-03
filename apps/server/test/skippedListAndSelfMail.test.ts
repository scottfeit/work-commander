import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { Repo } from '../src/core/repo.js';
import { sentByPU } from '../src/integrations/google.js';

const m = (labelIds: string[], headers: Record<string, string>) => ({ labelIds, payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) } }) as any;
const ME = 'scott@x.com';

describe('who wrote a Gmail message', () => {
  it('a notice sent through your mailbox as a shared address, to you only, came to you', () => {
    expect(sentByPU(m(['SENT', 'INBOX'], { From: 'Helpdesk <helpdesk@x.com>', To: 'scott@x.com' }), 'helpdesk@x.com', ME)).toBe(false);
  });
  it('but what you send is yours: from your address, or to anyone else, or sent without reaching your inbox', () => {
    expect(sentByPU(m(['SENT', 'INBOX'], { From: 'Scott <scott@x.com>', To: 'scott@x.com' }), 'scott@x.com', ME)).toBe(true); // a note to yourself
    expect(sentByPU(m(['SENT'], { From: 'Helpdesk <helpdesk@x.com>', To: 'dana@x.com' }), 'helpdesk@x.com', ME)).toBe(true);
    expect(sentByPU(m(['SENT', 'INBOX'], { From: 'Helpdesk <helpdesk@x.com>', To: 'all@x.com' }), 'helpdesk@x.com', ME)).toBe(true); // to a group you are in
    expect(sentByPU(m(['SENT', 'INBOX'], { From: 'Helpdesk <helpdesk@x.com>', To: 'scott@x.com', Cc: 'dana@x.com' }), 'helpdesk@x.com', ME)).toBe(true);
  });
  it('mail without the Sent label from someone else is theirs', () => {
    expect(sentByPU(m(['INBOX'], { From: 'Dana <dana@x.com>', To: 'scott@x.com' }), 'dana@x.com', ME)).toBe(false);
  });
});

describe('the "?" list', () => {
  const hold = async (repo: Repo, id: string, minutesAgo: number, dismissed: boolean) => {
    const { item } = await repo.upsertItem({ source: 'gmail', kind: 'email_thread', externalId: id, title: `T ${id}`, data: { messages: [{ id: `${id}-1`, author: { name: 'x' }, text: 'hi', at: new Date().toISOString() }] } });
    const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    await repo.db.updateTable('items').set({ updated_at: at, data: JSON.stringify({ ...item.data, ...(dismissed ? { dismissedAt: new Date(Date.now() + 1000).toISOString() } : {}) }) }).where('id', '=', item.id).execute();
    await repo.markInbound('gmail', `${id}@1`, false, { skipped: 'authored by PU' }).catch(() => undefined);
  };
  it('an older waiting item is not hidden by a pile of newer declined ones', async () => {
    const repo = new Repo((await openDatabase('sqlite::memory:')).db);
    for (let i = 0; i < 60; i++) await hold(repo, `new${i}`, i + 1, true); // 60 newer, all declined
    await hold(repo, 'older-waiting', 500, false);
    const shown = await repo.listSkipped(14, false);
    expect(shown.map((x) => x.title)).toEqual(['T older-waiting']);
    const withDeclined = await repo.listSkipped(14, true);
    expect(withDeclined.filter((x) => !x.dismissed).map((x) => x.title)).toEqual(['T older-waiting']);
    expect(withDeclined.filter((x) => x.dismissed)).toHaveLength(50); // declined ones are capped on their own
  });
});
