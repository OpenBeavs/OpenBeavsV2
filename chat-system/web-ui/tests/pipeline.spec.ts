import { test, expect, type Page } from '@playwright/test';

// Real Chat, Chris and registry with scripted selection, expert and fallback replies.
async function ask(page: Page, text: string) {
  const pending = page.waitForResponse(r => r.url().endsWith('/chat/message') && r.request().method() === 'POST');
  await page.getByLabel('Message Chris', { exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  return pending;
}
const lastReply = (page: Page) => page.locator('.message-bubble[aria-label="Chris"]').last();

async function chooseChatAction(page: Page, title: string, action: 'Rename' | 'Delete chat') {
  await page.getByRole('button', { name: `Chat actions for ${title}`, exact: true }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}

async function unavailable(page: Page, question: string) {
  const response = await ask(page, question);
  expect(response.status()).toBe(503);
  expect(await response.json()).toEqual({ detail: 'Chris is temporarily unavailable. Please try again shortly.' });
  await expect(page.getByRole('alert')).toContainText('Chris is temporarily unavailable');
  await expect(page.getByTestId('message')).toHaveCount(0);
  await expect(page.locator('[data-status]')).toHaveCount(0);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Account menu for Guest' })).toBeVisible({ timeout: 15_000 });
});

test('shows the expert answer and attribution without debug details', async ({ page }) => {
  const response = await ask(page, 'What is 15 percent of 240? (math)');
  expect(response.status()).toBe(200);
  await expect(lastReply(page)).toHaveText('Expert answer.');
  await expect(page.getByTestId('message')).toHaveCount(2);
  await expect(page.getByText('Answered by Math Expert', { exact: true })).toBeVisible();
  const text = await page.locator('body').innerText();
  for (const detail of ['math-expert', 'Confidence', 'Selection only.', 'example.test']) expect(text).not.toContain(detail);
  await expect(page.locator('[data-status]')).toHaveCount(0);
});

test('selects the OSU expert', async ({ page }) => {
  await ask(page, 'Tell me about OSU housing');
  await expect(lastReply(page)).toHaveText('Expert answer.');
});

test('shows Gemini fallback without expert attribution', async ({ page }) => {
  await ask(page, 'hello there');
  await expect(lastReply(page)).toHaveText('Gemini answer.');
  await expect(page.getByText('Answered by', { exact: false })).toHaveCount(0);
  await ask(page, 'weak match please');
  await expect(page.getByTestId('message')).toHaveCount(4);
});

test('uses earlier successful turns for a follow-up', async ({ page }) => {
  const first = await ask(page, 'Tell me about OSU housing');
  expect((await first.json()).agent_name).toBe('OSU Expert');
  await expect(lastReply(page)).toHaveText('Expert answer.');
  const followup = await ask(page, 'followup please');
  expect((await followup.json()).agent_name).toBe('OSU Expert');
  await expect(lastReply(page)).toHaveText('Expert answer.');
  await page.getByRole('button', { name: 'New Chat', exact: true }).click();
  await ask(page, 'followup please');
  await expect(lastReply(page)).toHaveText('Gemini answer.');
});

test('keeps registry errors out of messages and browser payloads', async ({ page }) => {
  await unavailable(page, 'please break');
});

test('does not turn an unusable model reply into a message', async ({ page }) => {
  await unavailable(page, 'garbage in');
});

test('handles registry timeout without saving a failed reply', async ({ page }) => {
  await unavailable(page, 'this is slow');
});

test('does not present a revoked expert as selected', async ({ page }) => {
  await unavailable(page, 'please revoke');
  await page.waitForTimeout(2000);
  const response = await ask(page, 'Tell me about OSU admissions');
  expect((await response.json()).agent_name).toBe('OSU Expert');
  await expect(lastReply(page)).toHaveText('Expert answer.');
});

test('keeps failed turns out of follow-up history and recovers', async ({ page }) => {
  await ask(page, 'something with math');
  await expect(page.getByTestId('message')).toHaveCount(2);
  const failed = await ask(page, 'break it');
  expect(failed.status()).toBe(503);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByTestId('message')).toHaveCount(2);
  const recovered = await ask(page, 'Tell me about OSU housing');
  const sent = recovered.request().postDataJSON();
  expect(sent.history).toHaveLength(2);
  expect(JSON.stringify(sent.history)).not.toContain('break it');
  expect(JSON.stringify(sent.history)).not.toContain('unavailable');
  await expect(page.getByTestId('message')).toHaveCount(4);
});

test('renames and deletes a pinned saved chat and verifies it stays gone after reload', async ({ page }) => {
  const guestAccount = page.getByRole('button', { name: 'Account menu for Guest' });
  const signedInAccount = page.getByRole('button', { name: 'Account menu for Benny Beaver' });
  const settings = page.getByRole('region', { name: 'Account settings' });
  await guestAccount.click();
  await settings.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await expect(signedInAccount).toBeVisible();

  const first = await ask(page, 'Tell me about OSU housing');
  const { chat_id: savedId } = await first.json();
  expect(savedId).toBeTruthy();
  await expect(lastReply(page)).toHaveText('Expert answer.');
  await expect(page.getByText('Answered by OSU Expert', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Recent' }).getByRole('button', { name: 'Tell me about OSU housing', exact: true })
  ).toBeVisible();

  await page.reload();
  await expect(signedInAccount).toBeVisible();

  await page.getByRole('region', { name: 'Recent' }).getByRole('button', { name: 'Tell me about OSU housing', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveText(['Tell me about OSU housing', 'Expert answer.']);
  await expect(page.getByText('Answered by OSU Expert', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Pin Tell me about OSU housing', exact: true }).click();
  const pinned = page.getByRole('region', { name: 'Pinned' });
  await chooseChatAction(page, 'Tell me about OSU housing', 'Rename');
  await pinned.getByRole('textbox', { name: 'Chat title' }).fill('OSU housing options');
  const patch = page.waitForResponse((response) => response.request().method() === 'PATCH');
  await pinned.getByRole('button', { name: 'Save', exact: true }).click();
  expect((await patch).status()).toBe(200);
  const renamed = pinned.getByRole('button', { name: 'OSU housing options', exact: true });
  await expect(renamed).toHaveAttribute('aria-current', 'true');

  // Follow-up omits client history and relies on backend DB history to route "followup please" to OSU Expert.
  const followup = await ask(page, 'followup please');
  expect(followup.request().postDataJSON().history).toEqual([]);
  expect((await followup.json()).agent_name).toBe('OSU Expert');
  await expect(page.getByTestId('message')).toHaveCount(4);
  await expect(renamed).toBeVisible();

  await page.reload();
  await renamed.click();
  await expect(page.getByTestId('message')).toHaveCount(4);

  await chooseChatAction(page, 'OSU housing options', 'Delete chat');
  const deleting = page.waitForResponse((result) =>
    result.request().method() === 'DELETE' && result.url().endsWith(`/chat/chats/${savedId}`)
  );
  await pinned.getByRole('button', { name: 'Delete chat', exact: true }).click();
  expect((await deleting).status()).toBe(204);
  await expect(renamed).toHaveCount(0);
  await expect(page.getByTestId('message')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'How can Chris help?' })).toBeVisible();
  await page.reload();
  await expect(signedInAccount).toBeVisible();
  await expect(renamed).toHaveCount(0);
  expect((await page.request.get(`/chat/chats/${savedId}`)).status()).toBe(404);

  await signedInAccount.click();
  await settings.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(renamed).toHaveCount(0);
});

test('does not save guest turns when /auth/me fails despite a valid session cookie', async ({ page }) => {
  const guestAccount = page.getByRole('button', { name: 'Account menu for Guest' });
  const signedInAccount = page.getByRole('button', { name: 'Account menu for Benny Beaver' });
  const settings = page.getByRole('region', { name: 'Account settings' });
  await guestAccount.click();
  await settings.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(signedInAccount).toBeVisible();

  await page.route('**/auth/me', (route) => route.fulfill({ status: 500, json: { detail: 'Auth unavailable' } }));
  await page.reload();
  await guestAccount.click();
  await expect(settings.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();

  const guestTurn = await ask(page, 'Should remain guest even with cookie');
  expect((await guestTurn.json()).chat_id).toBeNull();
  await expect(lastReply(page)).toHaveText('Gemini answer.');

  await page.unroute('**/auth/me');
  await page.reload();
  await expect(signedInAccount).toBeVisible();
  await expect(page.getByRole('button', { name: 'Should remain guest even with cookie', exact: true })).toHaveCount(0);
});

test('automatically saves completed guest chats to the account and reopens the active chat', async ({ page }) => {
  const first = await ask(page, 'Tell me about OSU housing for this guest import');
  expect((await first.json()).chat_id).toBeNull();
  await expect(lastReply(page)).toHaveText('Expert answer.');
  await page.getByRole('button', { name: 'Pin Tell me about OSU housing for this guest import' }).click();
  const pinned = page.getByRole('region', { name: 'Pinned' });
  await chooseChatAction(page, 'Tell me about OSU housing for this guest import', 'Rename');
  await pinned.getByRole('textbox', { name: 'Chat title' }).fill('Guest housing notes');
  await pinned.getByRole('textbox', { name: 'Chat title' }).press('Enter');
  await page.getByRole('button', { name: 'New Chat', exact: true }).click();
  const discarded = 'Guest chat to discard';
  await ask(page, discarded);
  await expect(lastReply(page)).toHaveText('Gemini answer.');
  await chooseChatAction(page, discarded, 'Delete chat');
  const discard = page.getByRole('form', { name: `Delete ${discarded}` });
  await expect(discard).toContainText('removes the chat and its messages from this tab');
  await discard.getByRole('button', { name: 'Delete chat', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveCount(0);

  const second = await ask(page, 'What should an OSU guest import know about admissions?');
  expect((await second.json()).chat_id).toBeNull();
  await expect(lastReply(page)).toHaveText('Expert answer.');
  await ask(page, 'hello there');
  await expect(lastReply(page)).toHaveText('Gemini answer.');
  await expect(page.getByText('Answered by OSU Expert')).toHaveCount(1);
  await page.getByLabel('Message Chris', { exact: true }).fill('Never sent or imported');

  await page.getByRole('button', { name: 'Account menu for Guest' }).click();
  const submitted = page.waitForResponse((response) => response.url().endsWith('/chat/chats/import'));
  await page.getByRole('button', { name: 'Sign in and save 2 chats' }).click();
  const imported = await submitted;
  expect(imported.status()).toBe(200);
  expect(imported.request().postData()).not.toContain('Never sent or imported');
  expect(imported.request().postData()).not.toContain(discarded);
  expect(imported.request().postData()).not.toContain('guestAgentName');
  expect(imported.request().postDataJSON().chats.map(({ title }: { title?: string }) => title)).toEqual([undefined, 'Guest housing notes']);
  const savedIds = Object.values((await imported.json()).chat_ids);
  expect(savedIds).toHaveLength(2);
  const importedTitle = pinned.getByRole('button', { name: 'Guest housing notes', exact: true });
  await expect(importedTitle).toBeVisible();
  await expect(page.getByTestId('message')).toHaveText([
    'What should an OSU guest import know about admissions?', 'Expert answer.', 'hello there', 'Gemini answer.'
  ]);
  await expect(page.locator('.message-attribution')).toHaveText(['Answered by OSU Expert']);
  expect(await page.evaluate(() => sessionStorage.getItem('openbeavs-guest-transfer'))).toBeNull();

  const followup = await ask(page, 'followup please');
  expect(followup.request().postDataJSON().history).toEqual([]);
  expect(savedIds).toContain((await followup.json()).chat_id);
  await expect(page.getByTestId('message')).toHaveCount(6);
  await page.reload();
  await expect(importedTitle).toBeVisible();
  await page.getByRole('region', { name: 'Recent' }).getByRole('button', { name: /^What should an OSU guest/ }).click();
  await expect(page.getByTestId('message')).toHaveCount(6);
  await expect(page.getByText('Answered by OSU Expert').first()).toBeVisible();
});
