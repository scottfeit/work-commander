import { test, expect, freshApp, api, stream, WEB } from './helpers';

freshApp();

test.beforeAll(async () => {
  await api.waitPending(['ticket_create', 'email_reply']);
});

test('viewing a ? item deselects the stream you were on; closing or declining goes back to it; accepting opens the new stream', async ({ page }) => {
  await page.goto(WEB);
  await stream(page, /contractor access/i).click();
  const contractor = page.locator('.sidebar .stream', { hasText: /contractor access/i });
  await expect(contractor).toHaveClass(/active/);
  await expect(page.locator('.tabbar [role=tab]', { hasText: /Contractor access/ })).toBeVisible();

  const q = page.locator('.sidebar .skipped-tile').first();
  await q.locator('.skipped-open').click();
  await expect(q).toHaveClass(/active/);
  await expect(contractor).not.toHaveClass(/active/); // not highlighted
  await expect(page.locator('.sidebar .stream.general')).not.toHaveClass(/active/);
  await expect(page.locator('.tabbar [role=tab]')).toHaveCount(1); // only the preview's tab
  await expect(page.locator('.tabbar [role=tab]', { hasText: /Contractor access/ })).toHaveCount(0);
  await expect(page.locator('.overview-pane')).toHaveCount(0);
  await page.screenshot({ path: 'qa/results/preview-deselects.png' });

  // close the preview: back on the stream
  await page.getByRole('button', { name: 'Close preview' }).click();
  await expect(contractor).toHaveClass(/active/);
  await expect(page.locator('.tabbar [role=tab]', { hasText: /Contractor access/ })).toBeVisible();

  // decline from the preview: on to the next item in the Open list, whatever kind it is
  await q.locator('.skipped-open').click();
  await expect(contractor).not.toHaveClass(/active/);
  // The Open list in order: each entry's text, and which one is the item being viewed
  const list = await page.evaluate(() => {
    const labels = [...document.querySelectorAll('.sidebar .section-label')];
    const open = labels.find((e) => /^Open/.test(e.textContent ?? ''))!;
    const next = labels[labels.indexOf(open) + 1];
    return [...document.querySelectorAll('.sidebar .stream:not(.general)')]
      .filter((el) => open.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING && (!next || next.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING))
      .map((el) => ({ text: (el.textContent ?? '').replace(/\s+/g, ' ').trim(), viewing: el.classList.contains('active') }));
  });
  const at = list.findIndex((e) => e.viewing);
  expect(at).toBeGreaterThanOrEqual(0);
  const expected = (list[at + 1] ?? list[at - 1]).text;
  await page.locator('.top-pane .item-head').getByRole('button', { name: 'Decline' }).click();
  await expect(page.locator('.sidebar .stream.active')).toHaveText(new RegExp(expected.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // (then back to the contractor stream, for what follows)
  await contractor.locator('.stream-open').click();
  await expect(contractor).toHaveClass(/active/);

  // accept: the new stream opens
  await page.locator('.sidebar').getByRole('checkbox', { name: /Show declined/ }).check();
  const declined = page.locator('.sidebar .skipped-tile').first();
  await declined.locator('.skipped-open').click();
  await expect(contractor).not.toHaveClass(/active/);
  const before = (await api.streams()).map((s) => s.id);
  await declined.getByRole('button', { name: 'Accept' }).click();
  await expect.poll(async () => (await api.streams()).length).toBeGreaterThan(before.length);
  const made = (await api.streams()).find((s) => !before.includes(s.id))!;
  await expect(page.locator('.sidebar .stream.active')).toContainText(made.title);
  await expect(page.locator('.overview-pane')).toBeVisible();
});
