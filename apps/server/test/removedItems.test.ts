import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import { Repo } from '../src/core/repo.js';
import { defaultSettings } from '../src/core/settings.js';
import { refreshOverview } from '../src/core/overview.js';
import { removedItemsBlock } from '../src/agent/prompts.js';

const mail = (repo: Repo, id: string, title: string, streamId: string) =>
  repo.upsertItem({ source: 'gmail', kind: 'email_thread', externalId: id, title, data: { messages: [{ id: `${id}-1`, author: { name: 'Okta' }, text: `${title} body`, at: new Date().toISOString() }] }, streamId });

describe('an item you take out of a work stream', () => {
  const setup = async () => {
    const repo = new Repo((await openDatabase('sqlite::memory:')).db);
    const stream = await repo.createStream({ title: 'Okta advisory', summary: 'The Okta advisory needs no action. It also holds a TeamViewer critical advisory.' });
    const okta = (await mail(repo, 'okta', 'Okta Node.js advisory', stream.id)).item;
    const tv = (await mail(repo, 'tv', 'Critical security update: Please update TeamViewer now', stream.id)).item;
    await repo.addChat({ streamId: stream.id, role: 'system', content: 'You replied directly on "Critical security update: Please update TeamViewer now": can you check?' });
    await repo.addChat({ streamId: stream.id, role: 'assistant', content: 'The Okta notice needs nothing more.' });
    await repo.markItemNotRelevant(tv.id, stream.id);
    return { repo, stream, okta, tv };
  };

  it('is remembered as removed, until it comes back', async () => {
    const { repo, stream, tv } = await setup();
    expect(await repo.removedItems(stream.id)).toEqual([{ id: tv.id, title: tv.title }]);
    await repo.attachItem(tv.id, stream.id);
    expect(await repo.removedItems(stream.id)).toEqual([]);
  });

  it('is left out when the overview is rewritten, along with the notes that name it', async () => {
    const { repo, stream } = await setup();
    let prompt = '';
    await refreshOverview({ repo, settings: async () => defaultSettings(), structured: async (i: any) => ((prompt = i.prompt), { title: null, summary: 'Okta advisory: no action.' }) } as any, stream.id);
    expect(prompt).toMatch(/took these items OUT of this work stream[\s\S]*TeamViewer/);
    expect(prompt).toMatch(/Rewrite the overview WITHOUT them/);
    expect(prompt).not.toMatch(/You replied directly on "Critical security update/); // the note that named it is not shown
    expect(prompt).toContain('The Okta notice needs nothing more.'); // other notes are
    expect((await repo.getStream(stream.id))!.summary).toBe('Okta advisory: no action.');
  });

  it('is named to Claude as no longer part of the stream', () => {
    expect(removedItemsBlock([])).toBe('');
    const b = removedItemsBlock([{ id: 'x', title: 'Critical security update: Please update TeamViewer now' }]);
    expect(b).toMatch(/OUT of this work stream/);
    expect(b).toMatch(/Ignore everything earlier in this conversation/);
  });
});
