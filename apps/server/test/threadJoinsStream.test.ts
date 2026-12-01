import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { Repo } from '../src/core/repo.js';

describe('an item that joins a work stream', () => {
  it('tells the app, which re-reads a Slack thread then (replies that came while it waited are not followed)', async () => {
    const repo = new Repo((await openDatabase('sqlite::memory:')).db);
    const seen: string[] = [];
    repo.onAttached = (i) => void seen.push(i.externalId);
    const st = (await repo.createStream({ title: 's', summary: '' })).id;
    const { item } = await repo.upsertItem({ source: 'slack', kind: 'slack_thread', externalId: 'C1:100.000001', title: '#x: hi', data: { messages: [{ id: '100.000001', author: { name: 'V' }, text: 'hi', at: new Date().toISOString() }], slack: { channel: 'C1', channelName: '#x', threadTs: '100.000001' } } });
    await repo.attachItem(item.id, st);
    expect(seen).toEqual(['C1:100.000001']);
  });
});
