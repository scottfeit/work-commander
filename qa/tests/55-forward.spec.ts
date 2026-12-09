import { test, expect, freshApp, api, stream, WEB } from './helpers';

freshApp();

test.beforeAll(async () => {
  await api.waitPending(['ticket_create', 'email_reply']);
});

test('Forward on an email opens a draft with the original message below your note, and nothing is sent until you add recipients and send', async ({ page }) => {
  await page.goto(WEB);
  await stream(page, /contractor access/i).click();
  await page.locator('.top-pane .item-head').getByRole('button', { name: 'Forward' }).click();
  const draft = page.locator('.draft', { hasText: 'Forward:' });
  await expect(draft).toBeVisible();
  await expect(draft.locator('textarea').first()).toHaveValue(/---------- Forwarded message ---------\nFrom: /);
  await expect(draft.getByLabel('Subject')).toHaveValue(/^Fwd: /);
  await draft.screenshot({ path: 'qa/results/forward-draft.png' });
  // with no one to send it to, it does not go: it stays, with the reason beside its buttons
  await draft.getByRole('button', { name: /send/i }).first().click();
  await expect(draft.locator('.send-error')).toContainText(/who it goes to/);
});
