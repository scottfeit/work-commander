import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { Repo } from '../src/core/repo.js';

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
