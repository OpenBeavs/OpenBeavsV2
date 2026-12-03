import { test, expect, type Page } from '@playwright/test';

const response = { response: 'Hello from Chris', chat_id: null, routed_to: null, agent_name: null, routing_confidence: null, routing_reason: null };
async function mockBackend(page: Page) {
  await page.route('**/auth/me', (route) => route.fulfill({ status: 401, json: { detail: 'Authentication required.' } }));
  await page.route('**/chat/message', (route) => route.fulfill({ json: response }));
}
async function send(page: Page, text: string) {
  await page.getByLabel('Message Chris', { exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
}

function chatActions(page: Page, title: string) {
  return page.getByRole('button', { name: `Chat actions for ${title}`, exact: true });
}

async function chooseChatAction(page: Page, title: string, action: 'Rename' | 'Delete chat') {
  await chatActions(page, title).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}

async function holdReplies(page: Page, signedIn = false) {
  const release = new Map<string, () => void>();
  const saved: Array<{ id: string; title: string; agent_id: null; source_domain: null; is_pinned: boolean; created_at: number; updated_at: number }> = [];
  if (signedIn) {
    await page.route('**/auth/me', (route) => route.fulfill({ json: {
      id: 'beav', display_name: 'Benny Beaver', email: 'beav@example.test', role: 'student',
      trust_tier: 'authenticated', elevated_until: null
    } }));
    await page.route('**/chat/chats', (route) => route.fulfill({ json: saved }));
  }
  await page.route('**/chat/message', async (route) => {
    const { message }: { message: string } = route.request().postDataJSON();
    await new Promise<void>((resolve) => release.set(message, resolve));
    const id = signedIn ? `saved-${saved.length + 1}` : null;
    if (id) saved.push({ id, title: message, agent_id: null, source_domain: null, is_pinned: false, created_at: 1, updated_at: 1 });
    await route.fulfill({ json: { ...response, chat_id: id, response: `Answer to ${message}` } });
  });
  return async (message: string) => {
    await expect.poll(() => release.has(message)).toBe(true);
    release.get(message)?.();
  };
}

test.beforeEach(async ({ page }) => { await mockBackend(page); });

test('shows signed-in chats on Enter and tracks unread replies for background chats', async ({ page }) => {
  const finish = await holdReplies(page, true);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Account menu for Benny Beaver' })).toBeVisible();
  const recent = page.getByRole('region', { name: 'Recent' });
  const input = page.getByRole('textbox', { name: 'Message Chris' });
  const row = (title: string) => recent.getByRole('listitem').filter({ has: page.getByRole('button', { name: title, exact: true }) });

  await page.getByRole('button', { name: 'New Chat', exact: true }).click();
  await input.fill('First question');
  await expect(recent).toHaveCount(0);
  await input.press('Enter');
  await expect(row('First question').getByRole('status')).toHaveText('Reply in progress');
  await expect(row('First question').getByRole('button', { name: 'Pin First question' })).toHaveCount(0);
  await expect(chatActions(page, 'First question')).toHaveCount(0);

  await page.getByRole('button', { name: 'New Chat', exact: true }).click();
  await input.fill('Second question');
  await input.press('Enter');
  await expect(row('Second question').getByRole('status')).toHaveText('Reply in progress');
  await row('First question').getByRole('button', { name: 'First question', exact: true }).click();
  await finish('Second question');
  await expect(row('Second question').getByRole('status')).toHaveText('Unread reply');
  await expect(row('Second question').getByRole('button', { name: 'Pin Second question' })).toBeVisible();
  await expect(chatActions(page, 'Second question')).toBeEnabled();
  await expect(row('Second question')).toHaveCount(1);
  await expect(row('First question').getByRole('button', { name: 'First question', exact: true })).toHaveAttribute('aria-current', 'true');

  await row('Second question').getByRole('button', { name: 'Second question', exact: true }).click();
  await expect(row('Second question').getByRole('status')).toHaveCount(0);
  await expect(page.getByTestId('message')).toHaveText(['Second question', 'Answer to Second question']);
  await finish('First question');
  await expect(row('First question').getByRole('status')).toHaveText('Unread reply');
});

test('shows and clears the unread reply in the mobile guest sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const finish = await holdReplies(page);
  await page.goto('/');
  const sidebar = page.getByRole('dialog', { name: 'Sidebar' });
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  const input = page.getByRole('textbox', { name: 'Message Chris' });

  await toggle.click();
  await expect(sidebar.getByRole('region', { name: 'Recent' })).toHaveCount(0);
  await sidebar.getByRole('button', { name: 'New Chat', exact: true }).click();
  await input.fill('Guest question');
  await input.press('Enter');
  await toggle.click();
  await expect(sidebar.getByRole('status')).toHaveText('Reply in progress');
  await sidebar.getByRole('button', { name: 'New Chat', exact: true }).click();
  await finish('Guest question');
  await toggle.click();
  await expect(sidebar.getByRole('status')).toHaveText('Unread reply');
  await sidebar.getByRole('button', { name: 'Guest question', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveText(['Guest question', 'Answer to Guest question']);
  await toggle.click();
  await expect(sidebar.getByRole('status')).toHaveCount(0);
  await expect(sidebar.getByRole('button', { name: 'Pin Guest question' })).toBeVisible();
});

test('renames a different guest chat from the mobile drawer with the keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const sidebar = page.getByRole('dialog', { name: 'Sidebar' });
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await send(page, 'Original question');
  await expect(page.getByTestId('message')).toHaveCount(2);
  await toggle.click();
  await sidebar.getByRole('button', { name: 'New Chat', exact: true }).click();
  await send(page, 'Active question');
  await expect(page.getByTestId('message')).toHaveText(['Active question', response.response]);
  await toggle.click();

  const actions = chatActions(page, 'Original question');
  const title = sidebar.getByRole('textbox', { name: 'Chat title', exact: true });
  await actions.press('Enter');
  await expect(sidebar.getByRole('menuitem', { name: 'Rename' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(title).toHaveValue('Original question');
  await expect(title).toBeFocused();
  await title.fill('Discard this');
  await title.press('Escape');
  await expect(sidebar).toBeVisible();
  await expect(actions).toBeFocused();

  await chooseChatAction(page, 'Original question', 'Rename');
  await title.fill('   ');
  await title.press('Enter');
  await expect(sidebar.getByRole('alert')).toHaveText('Enter a chat title.');
  await expect(title).toHaveValue('   ');
  await title.fill('  Renamed   question  ');
  await title.press('Enter');
  await expect(chatActions(page, 'Renamed question')).toBeFocused();
  await expect(sidebar.getByRole('button', { name: 'Active question', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByTestId('message')).toHaveText(['Active question', response.response]);
});

test('retains a saved title edit after a failed request and lets the user retry', async ({ page }) => {
  const current = { id: 'saved-chat', title: 'Saved chat', agent_id: null, source_domain: null, is_pinned: true, created_at: 1, updated_at: 1 };
  const attempts: unknown[] = [];
  await page.route('**/auth/me', (route) => route.fulfill({ json: {
    id: 'beav', display_name: 'Benny Beaver', email: 'beav@example.test', role: 'student',
    trust_tier: 'authenticated', elevated_until: null
  } }));
  await page.route('**/chat/chats', (route) => route.fulfill({ json: [current] }));
  await page.route('**/chat/chats/saved-chat', async (route) => {
    expect(route.request().method()).toBe('PATCH');
    attempts.push(route.request().postDataJSON());
    if (attempts.length === 1) await route.fulfill({ status: 503, json: {} });
    else await route.fulfill({ json: { ...current, title: 'New saved title' } });
  });
  await page.goto('/');

  const pinned = page.getByRole('region', { name: 'Pinned' });
  const actions = chatActions(page, 'Saved chat');
  const title = pinned.getByRole('textbox', { name: 'Chat title', exact: true });
  await chooseChatAction(page, 'Saved chat', 'Rename');
  await title.fill('Discard this');
  await pinned.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(actions).toBeFocused();
  expect(attempts).toEqual([]);

  await chooseChatAction(page, 'Saved chat', 'Rename');
  await title.fill('New saved title');
  await pinned.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(pinned.getByRole('alert')).toHaveText('Could not save the chat title. Please try again.');
  await expect(title).toHaveValue('New saved title');
  await expect(title).toBeFocused();
  await pinned.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(chatActions(page, 'New saved title')).toBeFocused();
  await expect(pinned.getByRole('button', { name: 'New saved title', exact: true })).not.toHaveAttribute('aria-current', 'true');
  expect(attempts).toEqual([{ title: 'New saved title' }, { title: 'New saved title' }]);
});

for (const width of [390, 1100]) {
  test(`keeps Pin accessible and long chat titles in their row at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/');
    const title = 'A long conversation title with no room for extra actions';
    const sidebarTitle = 'A long conversation title with no room for extr…';
    await send(page, title);
    await expect(page.getByTestId('message')).toHaveCount(2);
    if (width < 768) await page.getByRole('button', { name: 'Toggle sidebar' }).click();

    const chat = page.getByRole('button', { name: sidebarTitle, exact: true });
    const pin = page.getByRole('button', { name: `Pin ${sidebarTitle}`, exact: true });
    const actions = chatActions(page, sidebarTitle);
    const menu = page.getByRole('menu', { name: `Chat actions for ${sidebarTitle}` });
    const rename = menu.getByRole('menuitem', { name: 'Rename', exact: true });
    const remove = menu.getByRole('menuitem', { name: 'Delete chat', exact: true });
    await expect(pin).toBeVisible();
    await expect(menu).toHaveCount(0);
    const chatBounds = await chat.boundingBox();
    const actionsBounds = await actions.boundingBox();
    const pinBounds = await pin.boundingBox();
    expect(chatBounds && actionsBounds && pinBounds &&
      chatBounds.width > 130 && chatBounds.x + chatBounds.width <= actionsBounds.x &&
      actionsBounds.x + actionsBounds.width <= pinBounds.x && pinBounds.x + pinBounds.width <= width).toBe(true);

    await actions.press('ArrowDown');
    await expect(actions).toHaveAttribute('aria-expanded', 'true');
    await expect(rename).toBeFocused();
    const menuBounds = await menu.boundingBox();
    expect(menuBounds && menuBounds.x >= 0 && menuBounds.x + menuBounds.width <= width &&
      menuBounds.y >= 0 && menuBounds.y + menuBounds.height <= 700).toBe(true);
    await page.keyboard.press('ArrowDown');
    await expect(remove).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(actions).toBeFocused();

    await actions.click();
    await page.keyboard.press('Tab');
    await expect(menu).toHaveCount(0);
    await expect(pin).toBeFocused();

    await actions.click();
    await page.getByRole('button', { name: 'Account menu for Guest' }).click();
    await expect(menu).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Account settings' })).toBeVisible();
    await pin.click();
    await expect(page.getByRole('region', { name: 'Pinned' }).getByRole('button', { name: `Unpin ${sidebarTitle}`, exact: true })).toBeVisible();
  });
}

test('cancels and retries deletion of a background saved chat without changing the draft', async ({ page }) => {
  const chat = { id: 'saved-chat', title: 'Saved chat', agent_id: null, source_domain: null, is_pinned: true, created_at: 1, updated_at: 1 };
  let attempts = 0;
  await page.route('**/auth/me', (route) => route.fulfill({ json: {
    id: 'beav', display_name: 'Benny Beaver', email: 'beav@example.test', role: 'student',
    trust_tier: 'authenticated', elevated_until: null
  } }));
  await page.route('**/chat/chats', (route) => route.fulfill({ json: [chat] }));
  await page.route('**/chat/chats/saved-chat', (route) => {
    expect(route.request().method()).toBe('DELETE');
    attempts += 1;
    return route.fulfill(attempts === 1 ? { status: 503, json: {} } : { status: 204 });
  });
  await page.goto('/');
  const composer = page.getByRole('textbox', { name: 'Message Chris' });
  await composer.fill('Keep this draft');
  await chooseChatAction(page, 'Saved chat', 'Delete chat');
  const form = page.getByRole('form', { name: 'Delete Saved chat' });
  const cancel = form.getByRole('button', { name: 'Cancel', exact: true });
  const remove = form.getByRole('button', { name: 'Delete chat', exact: true });
  await expect(cancel).toBeFocused();
  await expect(form).toContainText('permanently deletes the chat and its messages from your account');
  await cancel.press('Escape');
  await expect(chatActions(page, 'Saved chat')).toBeFocused();
  expect(attempts).toBe(0);

  await chooseChatAction(page, 'Saved chat', 'Delete chat');
  await remove.click();
  await expect(form.getByRole('alert')).toHaveText('Could not delete the chat. Please try again.');
  await expect(remove).toBeFocused();
  await expect(composer).toHaveValue('Keep this draft');
  await remove.click();
  await expect(page.getByRole('region', { name: 'Pinned' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New Chat', exact: true })).toBeFocused();
  await expect(composer).toHaveValue('Keep this draft');
  expect(attempts).toBe(2);
});

test('talks to Chris, carries in-memory history, and keeps each chat separate', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 430 });
  const requests: Record<string, unknown>[] = [];
  page.on('request', (request) => { if (request.url().endsWith('/chat/message')) requests.push(request.postDataJSON()); });
  await page.goto('/');
  await send(page, 'Hello');
  await expect(page.getByRole('textbox', { name: 'Message Chris' })).toBeFocused();
  await expect(page.getByTestId('message')).toHaveCount(2);
  const firstMessage = page.getByTestId('message').first();
  const start = await firstMessage.boundingBox();
  await send(page, 'Remember that?');
  await expect(page.getByTestId('message')).toHaveCount(4);
  await expect.poll(async () => {
    const current = await firstMessage.boundingBox();
    return !!start && !!current && current.y < start.y;
  }).toBe(true);
  await expect.poll(async () => {
    const reply = await page.getByTestId('message').last().boundingBox();
    const bar = await page.getByRole('form', { name: 'Chat composer' }).boundingBox();
    if (!reply || !bar) return false;
    const gap = bar.y - (reply.y + reply.height);
    return gap >= 0 && gap <= 40;
  }).toBe(true);
  expect(requests[1]).toMatchObject({ history: [
    { role: 'user', content: 'Hello' }, { role: 'assistant', content: response.response }
  ] });
  const composer = page.getByRole('textbox', { name: 'Message Chris' });
  await composer.fill('Unsent first-chat draft');
  await page.getByRole('button', { name: 'New Chat', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveCount(0);
  await expect(composer).toHaveValue('');
  await send(page, 'Fresh');
  await expect(page.getByTestId('message')).toHaveCount(2);
  expect(requests[2]).toMatchObject({ history: [] });

  await page.getByRole('button', { name: 'Pin Hello', exact: true }).click();
  const pinned = page.getByRole('region', { name: 'Pinned' });
  await pinned.getByRole('button', { name: 'Hello', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveText(['Hello', response.response, 'Remember that?', response.response]);
  await expect(composer).toHaveValue('Unsent first-chat draft');
  await page.getByRole('button', { name: 'Fresh', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveText(['Fresh', response.response]);
  await pinned.getByRole('button', { name: 'Unpin Hello' }).press('Enter');
  await expect(page.getByRole('region', { name: 'Recent' }).getByRole('button', { name: 'Hello', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('message')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Hello', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Fresh', exact: true })).toHaveCount(0);
});

test('follows the newest reply and lets mobile readers scroll back to the first turn', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 460 });
  await page.goto('/');
  for (let turn = 1; turn <= 6; turn++) {
    await send(page, `Question ${turn}`);
    await expect(page.getByTestId('message')).toHaveCount(turn * 2);
  }
  await expect(page.getByTestId('message').last()).toBeInViewport();
  await page.locator('.chat-scroll').evaluate((element) => { element.scrollTop = 0; });
  await expect(page.getByTestId('message').first()).toBeInViewport();
});

test('restores failed input and recovers without adding failed turns', async ({ page }) => {
  await page.route('**/chat/message', (route) => route.fulfill({ status: 503, json: { detail: 'Unavailable' } }));
  await page.goto('/'); await send(page, 'Keep this input');
  await expect(page.getByRole('alert')).toContainText('temporarily unavailable');
  await expect(page.getByLabel('Message Chris', { exact: true })).toHaveValue('Keep this input');
  await expect(page.getByTestId('message')).toHaveCount(0);
  await page.route('**/chat/message', async (route) => {
    expect(route.request().postDataJSON().history).toEqual([]);
    await route.fulfill({ json: response });
  });
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByTestId('message')).toHaveCount(2);
});

test('shows the composer character count and blocks oversized sends', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const input = page.getByRole('textbox', { name: 'Message Chris' });
  const sendButton = page.getByRole('button', { name: 'Send message' });
  const count = page.locator('#chat-character-count');
  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/chat/message')) requests.push(request.postDataJSON().message);
  });

  await expect(count).toBeInViewport();
  await expect(count).toContainText('0 / 1,000');
  await input.pressSequentially('Hi');
  await expect(count).toContainText('2 / 1,000');

  const message = 'x'.repeat(999) + '🙂';
  await input.fill(message + '!');
  await expect(input).toHaveAccessibleDescription('Characters used 1,001 / 1,000');
  await expect(sendButton).toBeDisabled();
  await input.press('Enter');
  await expect(input).toHaveValue(message + '!');
  expect(requests).toEqual([]);

  await input.press('Backspace');
  await expect(count).toContainText('1,000 / 1,000');
  await expect(sendButton).toBeEnabled();
  await input.press('Enter');
  await expect(page.getByTestId('message')).toHaveText([message, response.response]);
  expect(requests).toEqual([message]);
  await expect(count).toContainText('0 / 1,000');
});

test('supports keyboard input and safely renders Markdown in Chris replies', async ({ page }) => {
  const html = '<img src=x onerror=alert(1)><script>alert(1)</script>';
  const markdown = [
    '**Bold reply** and *emphasis*.',
    '[Safe link](https://example.com) and [Unsafe link](javascript:void(0)).',
    '![Image alt text](https://example.com/image.png)',
    html
  ].join('\n\n');
  await page.route('**/chat/message', (route) => route.fulfill({ json: { ...response, response: markdown } }));
  await page.goto('/');
  const input = page.getByLabel('Message Chris', { exact: true });
  await input.fill('**First line**'); await input.press('Shift+Enter'); await input.press('a');
  await expect(input).toHaveValue('**First line**\na');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(page.getByTestId('message')).toHaveCount(0);
  await input.press('Enter');
  const guest = page.getByTestId('message').first();
  const reply = page.getByTestId('message').last();
  await expect(guest).toContainText('**First line**');
  await expect(guest.locator('strong')).toHaveCount(0);
  await expect(reply.locator('strong')).toHaveText('Bold reply');
  await expect(reply.locator('em')).toHaveText('emphasis');
  await expect(reply.getByRole('link', { name: 'Safe link', exact: true })).toHaveAttribute('href', /^https:\/\/example\.com\/?$/);
  await expect(reply.getByRole('link')).toHaveCount(1);
  await expect(reply).toContainText('Image alt text');
  await expect(reply).toContainText(html);
  await expect(reply.locator('img, script')).toHaveCount(0);
});

test('opens, traps focus, and closes the mobile sidebar with Escape', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/');
  await page.getByRole('button', { name: 'Toggle sidebar' }).click();
  await expect(page.getByRole('dialog', { name: 'Sidebar' })).toBeVisible();
  const account = page.getByRole('button', { name: 'Account menu for Guest' });
  await account.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeFocused();
  await account.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: /Use .* theme/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(account).toBeFocused();
  await expect(page.getByRole('region', { name: 'Account settings' })).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Sidebar' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Toggle sidebar' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Toggle sidebar' })).toHaveAttribute('aria-expanded', 'false');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('uses the full chat area with the sidebar open and keeps the desktop sidebar accessible', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 600 });
  await page.goto('/');
  const collapse = page.getByRole('button', { name: 'Collapse sidebar' });
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await expect(collapse).toBeVisible();
  await expect(toggle).toBeHidden();
  await expect(page.getByRole('banner')).toHaveCount(0);
  await expect(page.getByText('OpenBeavs AI Hub', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Chris', exact: true })).toHaveCount(0);
  expect((await page.getByRole('main').boundingBox())?.y).toBe(0);
  await collapse.click();
  await expect(toggle).toBeFocused();
  await toggle.press('Enter');
  await expect(collapse).toBeFocused();
});

test('opens the account popover above the profile and saves the selected theme', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 600 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const account = page.getByRole('button', { name: 'Account menu for Guest' });
  const settings = page.getByRole('region', { name: 'Account settings' });
  await expect(settings).toBeHidden();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
  await account.click();
  await expect(account).toHaveAttribute('aria-expanded', 'true');
  const trigger = await account.boundingBox();
  const popover = await settings.boundingBox();
  expect(trigger && popover && popover.y + popover.height <= trigger.y).toBe(true);
  await settings.getByRole('button', { name: 'Use dark theme' }).click();
  await expect(page.locator('html')).toHaveClass('dark');
  await expect(settings.getByRole('button', { name: 'Use light theme' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Message Chris' }).click();
  await expect(account).toHaveAttribute('aria-expanded', 'false');
  await expect(settings).toBeHidden();
  await page.reload();
  await expect(page.locator('html')).toHaveClass('dark');
});

test('shows the guest reply in a normal bubble without routing debug output', async ({ page }) => {
  await page.route('**/chat/message', (route) => route.fulfill({ json: { ...response, routed_to: 'library', agent_name: 'Library' } }));
  await page.goto('/'); await send(page, 'Find research');
  await expect(page.getByText('Answered by Library', { exact: true })).toBeVisible();
  await expect(page.getByText('Routing preview · Library')).toHaveCount(0);
  await expect(page.getByTestId('message')).toHaveText(['Find research', response.response]);
});

test('shows an expert reply without attribution when the expert has a blank name', async ({ page }) => {
  await page.route('**/chat/message', (route) => route.fulfill({ json: { ...response, routed_to: 'library', agent_name: '   ' } }));
  await page.goto('/'); await send(page, 'Find research');
  await expect(page.getByTestId('message')).toHaveText(['Find research', response.response]);
  await expect(page.getByText('Answered by', { exact: false })).toHaveCount(0);
});

test('calls only supported backend endpoints and never sends bearer headers', async ({ page }) => {
  const apiPaths: string[] = [];
  page.on('request', (request) => {
    if (['fetch', 'xhr', 'websocket'].includes(request.resourceType())) {
      const path = new URL(request.url()).pathname;
      if (!path.includes('__data.json')) apiPaths.push(path);
      expect(request.headers()).not.toHaveProperty('authorization');
    }
  });
  await page.goto('/'); await send(page, 'Hello');
  await expect(page.getByTestId('message')).toHaveCount(2);
  expect(apiPaths.sort()).toEqual(['/auth/me', '/chat/message']);
});

test('resumes the same-tab OAuth flow and retries a lost import response with the same payload', async ({ page }) => {
  let signedIn = false;
  let challenge: string | undefined;
  const user = { id: 'test-user', email: 'beav@example.test', display_name: 'Test Beav', role: 'student', trust_tier: 'authenticated', elevated_until: null };
  const summary = { id: 'imported-id', title: 'Renamed guest transcript', agent_id: null, source_domain: null, is_pinned: false, created_at: 1, updated_at: 1 };
  const uploads: string[] = [];
  await page.route('**/auth/me', (route) => signedIn
    ? route.fulfill({ json: { ...user, guest_transfer_challenge: challenge } })
    : route.fulfill({ status: 401, json: {} }));
  await page.route('**/auth/authorize', (route) => {
    expect(route.request().method()).toBe('POST');
    challenge = route.request().headers()['x-guest-transfer-challenge'];
    expect(challenge).toMatch(/^[a-f0-9]{64}$/);
    return route.fulfill({ json: { authorize_url: 'https://login.microsoftonline.com/mock-authorize', state: 'mock-state', dev_bypass: false } });
  });
  await page.route('https://login.microsoftonline.com/mock-authorize', (route) => {
    signedIn = true;
    return route.fulfill({ status: 302, headers: { location: 'http://127.0.0.1:4173/' } });
  });
  await page.route('**/chat/chats/import', async (route) => {
    expect(route.request().headers()['x-guest-transfer-proof']).toMatch(/^[a-f0-9]{64}$/);
    uploads.push(route.request().postData() ?? '');
    await route.fulfill(uploads.length === 1 ? { status: 503, json: {} } : { json: { chat_ids: { 'guest-1': summary.id } } });
  });
  await page.route('**/chat/chats', (route) => route.fulfill({ json: uploads.length === 2 ? [summary] : [] }));
  await page.route('**/chat/chats/imported-id', (route) => route.fulfill({ json: { ...summary, messages: [
    { id: 'after-import', role: 'assistant', content: response.response, routed_to: null, agent_name: null, routing: null, created_at: 1, imported_from_guest: true }
  ] } }));
  await page.goto('/');
  await send(page, 'Guest transcript');
  await expect(page.getByTestId('message')).toHaveCount(2);
  await chooseChatAction(page, 'Guest transcript', 'Rename');
  await page.getByRole('textbox', { name: 'Chat title' }).fill(summary.title);
  await page.getByRole('textbox', { name: 'Chat title' }).press('Enter');
  await page.getByRole('button', { name: 'Account menu for Guest' }).click();
  await page.getByRole('button', { name: 'Sign in and save 1 chat' }).click();
  await expect(page.getByRole('alert')).toContainText('You can retry');
  await page.getByRole('button', { name: 'Account menu for Test Beav' }).click();
  await page.getByRole('button', { name: 'Retry saving guest chats' }).click();
  await expect(page.getByTestId('message')).toHaveText([response.response]);
  await expect(page.locator('.message-attribution')).toHaveCount(0);
  expect(uploads).toHaveLength(2);
  expect(uploads[0]).toBe(uploads[1]);
  expect(JSON.parse(uploads[0]).chats[0].title).toBe(summary.title);
  expect(await page.evaluate(() => sessionStorage.getItem('openbeavs-guest-transfer'))).toBeNull();
});

test('restores the guest chat when OAuth is canceled', async ({ page }) => {
  await page.route('**/chat/message', (route) => route.fulfill({ json: {
    ...response, routed_to: 'library', agent_name: 'Library', guest_attribution: 'mock-receipt'
  } }));
  await page.route('**/auth/authorize', (route) => route.fulfill({ json: {
    authorize_url: 'https://login.microsoftonline.com/mock-canceled', state: 'mock-state', dev_bypass: false
  } }));
  await page.route('https://login.microsoftonline.com/mock-canceled', (route) =>
    route.fulfill({ status: 302, headers: { location: 'http://127.0.0.1:4173/' } }));
  await page.goto('/');
  await send(page, 'Restore this guest chat');
  await expect(page.getByTestId('message')).toHaveCount(2);
  await chooseChatAction(page, 'Restore this guest chat', 'Rename');
  await page.getByRole('textbox', { name: 'Chat title' }).fill('Custom guest title');
  await page.getByRole('textbox', { name: 'Chat title' }).press('Enter');
  await page.getByRole('button', { name: 'Account menu for Guest' }).click();
  const returned = page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame() && frame.url().endsWith('4173/'));
  await page.getByRole('button', { name: 'Sign in and save 1 chat' }).click();
  await returned;
  await expect(page.getByTestId('message')).toHaveText(['Restore this guest chat', response.response]);
  await expect(page.getByRole('button', { name: 'Custom guest title', exact: true })).toBeVisible();
  await expect(page.locator('.message-attribution')).toHaveText(['Answered by Library']);
  expect(await page.evaluate(() => sessionStorage.getItem('openbeavs-guest-transfer'))).toBeNull();
});

test('does not upload a staged transcript when a different sign-in replaces the cookie', async ({ page }) => {
  let changed = false;
  const other = { id: 'other-account', email: 'other@example.test', display_name: 'Other Beav', role: 'student', trust_tier: 'authenticated', elevated_until: null };
  await page.route('**/auth/me', (route) => changed
    ? route.fulfill({ json: other })
    : route.fulfill({ status: 401, json: {} }));
  await page.route('**/auth/authorize', (route) => route.fulfill({ json: {
    authorize_url: 'https://login.microsoftonline.com/mock-other', state: 'mock-state', dev_bypass: false
  } }));
  await page.route('https://login.microsoftonline.com/mock-other', (route) => {
    changed = true;
    return route.fulfill({ status: 302, headers: { location: 'http://127.0.0.1:4173/' } });
  });
  await page.route('**/chat/chats', (route) => route.fulfill({ json: [] }));
  let uploads = 0;
  await page.route('**/chat/chats/import', (route) => { uploads += 1; return route.abort(); });
  await page.goto('/');
  await send(page, 'This must stay private');
  await expect(page.getByTestId('message')).toHaveCount(2);
  await page.getByRole('button', { name: 'Account menu for Guest' }).click();
  await page.getByRole('button', { name: 'Sign in and save 1 chat' }).click();
  await expect(page.getByRole('alert')).toContainText('sign-in changed or expired');
  await expect(page.getByTestId('message')).toHaveCount(0);
  expect(uploads).toBe(0);
  expect(await page.evaluate(() => sessionStorage.getItem('openbeavs-guest-transfer'))).toBeNull();
});

test('offers sign-in without saving when browser storage is blocked', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'sessionStorage', { get: () => { throw new Error('Blocked'); } }));
  await page.goto('/');
  await send(page, 'Keep this visible on failure');
  await expect(page.getByTestId('message')).toHaveCount(2);
  await page.getByRole('button', { name: 'Account menu for Guest' }).click();
  await page.getByRole('button', { name: 'Sign in and save 1 chat' }).click();
  await expect(page.getByRole('alert')).toContainText('could not keep your guest chats');
  await expect(page.getByRole('button', { name: 'Sign in without saving' })).toBeEnabled();
  await expect(page.getByTestId('message')).toHaveCount(2);
});

test('signs in with dev bypass, displays and reloads saved chats, pins, and signs out', async ({ page }) => {
  const benny = {
    id: 'benny.beaver',
    email: 'benny.beaver@oregonstate.edu',
    display_name: 'Benny Beaver',
    role: 'student',
    trust_tier: 'authenticated',
    elevated_until: null
  };
  let signedIn = false;
  const chats = new Map<string, {
    id: string;
    title: string;
    agent_id: string | null;
    source_domain: string | null;
    is_pinned: boolean;
    created_at: number;
    updated_at: number;
    messages: Array<{
      id: string;
      role: 'user' | 'assistant';
      content: string;
      routed_to: string | null;
      agent_name: string | null;
      routing: unknown;
      created_at: number;
    }>;
  }>();

  await page.route('**/auth/me', (route) =>
    signedIn
      ? route.fulfill({ json: benny })
      : route.fulfill({ status: 401, json: { detail: 'Authentication required.' } })
  );
  await page.route('**/auth/authorize', (route) =>
    route.fulfill({ json: { authorize_url: null, state: 'dev-state', dev_bypass: true } })
  );
  await page.route('**/auth/dev/login', (route) => {
    signedIn = true;
    return route.fulfill({
      json: { access_token: 'cookie-only', token_type: 'bearer', expires_in: 3600, user: benny }
    });
  });
  await page.route('**/auth/logout', (route) => {
    signedIn = false;
    return route.fulfill({ json: { status: 'ok' } });
  });
  const toSummary = ({
    id, title, agent_id, source_domain, is_pinned, created_at, updated_at
  }: {
    id: string;
    title: string;
    agent_id: string | null;
    source_domain: string | null;
    is_pinned: boolean;
    created_at: number;
    updated_at: number;
  }) => ({ id, title, agent_id, source_domain, is_pinned, created_at, updated_at });

  await page.route('**/chat/chats', (route) => {
    if (!signedIn) return route.fulfill({ status: 401, json: { detail: 'Authentication required.' } });
    const list = [...chats.values()].sort((a, b) => Number(b.is_pinned) - Number(a.is_pinned) || b.updated_at - a.updated_at)
      .map(toSummary);
    return route.fulfill({ json: list });
  });
  await page.route('**/chat/chats/*', (route) => {
    if (!signedIn) return route.fulfill({ status: 401, json: { detail: 'Authentication required.' } });
    const id = new URL(route.request().url()).pathname.split('/').pop()!;
    const chat = chats.get(id);
    if (!chat) return route.fulfill({ status: 404, json: { detail: 'Chat not found.' } });
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as { is_pinned?: boolean };
      if (typeof body.is_pinned === 'boolean') chat.is_pinned = body.is_pinned;
      return route.fulfill({ json: toSummary(chat) });
    }
    return route.fulfill({ json: chat });
  });
  await page.route('**/chat/message', (route) => {
    const body = route.request().postDataJSON() as { message: string; chat_id?: string | null; history: unknown[] };
    if (!signedIn) return route.fulfill({ json: response });
    const id = body.chat_id ?? `chat-${chats.size + 1}`;
    const existing = chats.get(id);
    const now = 1_700_000_000 + chats.size;
    const routing = {
      status: 'selected',
      agent: { id: 'osu-expert', name: 'OSU Expert', description: 'OSU info' },
      confidence: 0.9,
      reason: null
    };
    const replyText = body.chat_id ? 'Saved follow-up from Chris' : 'Saved reply from Chris';
    const chat = existing ?? {
      id,
      title: body.message,
      agent_id: 'osu-expert',
      source_domain: 'localhost',
      is_pinned: false,
      created_at: now,
      updated_at: now,
      messages: []
    };
    chat.updated_at += 1;
    chat.messages.push(
      { id: `u-${chat.messages.length + 1}`, role: 'user', content: body.message, routed_to: null, agent_name: null, routing: null, created_at: Date.now() },
      { id: `a-${chat.messages.length + 2}`, role: 'assistant', content: replyText, routed_to: 'osu-expert', agent_name: 'OSU Expert', routing, created_at: Date.now() + 1 }
    );
    chats.set(id, chat);
    return route.fulfill({
      json: {
        response: replyText,
        chat_id: id,
        routed_to: 'osu-expert',
        agent_name: 'OSU Expert',
        routing_confidence: 0.9,
        routing_reason: null,
        routing
      }
    });
  });

  await page.goto('/');
  const guestAccount = page.getByRole('button', { name: 'Account menu for Guest' });
  const signedInAccount = page.getByRole('button', { name: 'Account menu for Benny Beaver' });
  const settings = page.getByRole('region', { name: 'Account settings' });
  await guestAccount.click();
  await settings.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await expect(settings.getByText(benny.email, { exact: true })).toBeVisible();
  await expect(signedInAccount).toBeVisible();
  await expect(page.getByText(/^Saved ·/)).toHaveCount(0);

  await send(page, 'OSU dining hours');
  await expect(page.getByTestId('message')).toHaveText(['OSU dining hours', 'Saved reply from Chris']);
  await expect(page.getByText('Answered by OSU Expert')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Recent' }).getByRole('button', { name: 'OSU dining hours', exact: true })).toBeVisible();

  await page.reload();
  await expect(signedInAccount).toBeVisible();
  await page.getByRole('region', { name: 'Recent' }).getByRole('button', { name: 'OSU dining hours', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveText(['OSU dining hours', 'Saved reply from Chris']);
  await expect(page.getByText('Answered by OSU Expert')).toBeVisible();

  const followupReq = page.waitForRequest((req) => req.url().endsWith('/chat/message') && req.method() === 'POST');
  await send(page, 'What about weekends?');
  expect((await followupReq).postDataJSON()).toMatchObject({ chat_id: 'chat-1', history: [] });
  await expect(page.getByTestId('message')).toHaveCount(4);

  await page.getByRole('button', { name: 'Pin OSU dining hours', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Pinned' }).getByRole('button', { name: 'OSU dining hours', exact: true })).toBeVisible();

  await page.evaluate(() => localStorage.setItem('openbeavs_token', 'legacy-bearer-token'));
  await signedInAccount.click();
  await settings.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(guestAccount).toBeVisible();
  await expect(page.getByTestId('message')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'OSU dining hours', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('openbeavs_token'))).toBeNull();
});

test('omits session cookie on guest turns when /auth/me fails', async ({ page }) => {
  await page.context().addCookies([
    { name: 'openbeavs_token', value: 'valid-cookie-value', url: 'http://127.0.0.1:4173' }
  ]);
  await page.route('**/auth/me', (route) => route.fulfill({ status: 503, json: { detail: 'Unavailable' } }));

  const sentCookies: Array<string | undefined> = [];
  await page.route('**/chat/message', async (route) => {
    sentCookies.push(await route.request().headerValue('cookie') ?? undefined);
    await route.fulfill({ json: response });
  });

  await page.goto('/');
  await expect(page.getByText('Guest', { exact: true }).first()).toBeVisible();
  await send(page, 'Guest question while /auth/me failed');
  await expect(page.getByTestId('message')).toHaveCount(2);
  expect(sentCookies).toEqual([undefined]);
});

test('reloads saved chat and keeps draft for retry on 409 conflict', async ({ page }) => {
  const benny = {
    id: 'benny.beaver',
    email: 'benny.beaver@oregonstate.edu',
    display_name: 'Benny Beaver',
    role: 'student',
    trust_tier: 'authenticated',
    elevated_until: null
  };
  let detailCalls = 0;
  const initialMessages = [
    { id: 'u1', role: 'user', content: 'Initial', routed_to: null, agent_name: null, routing: null, created_at: 1000 },
    { id: 'a1', role: 'assistant', content: 'Initial reply', routed_to: null, agent_name: null, routing: null, created_at: 1001 }
  ];
  const updatedMessages = [
    ...initialMessages,
    { id: 'u2', role: 'user', content: 'Turn from other tab', routed_to: null, agent_name: null, routing: null, created_at: 1002 },
    { id: 'a2', role: 'assistant', content: 'Other tab reply', routed_to: null, agent_name: null, routing: null, created_at: 1003 }
  ];
  const summary = {
    id: 'chat-1',
    title: 'Initial',
    agent_id: null,
    source_domain: 'localhost',
    is_pinned: false,
    created_at: 100,
    updated_at: 200
  };

  await page.route('**/auth/me', (route) => route.fulfill({ json: benny }));
  await page.route('**/chat/chats', (route) => route.fulfill({ json: [summary] }));
  await page.route('**/chat/chats/chat-1', (route) => {
    detailCalls += 1;
    return route.fulfill({ json: { ...summary, messages: detailCalls === 1 ? initialMessages : updatedMessages } });
  });
  let postAttempts = 0;
  await page.route('**/chat/message', (route) => {
    postAttempts += 1;
    if (postAttempts === 1) {
      return route.fulfill({ status: 409, json: { detail: 'Conflict' } });
    }
    return route.fulfill({ json: { ...response, response: 'Retried reply', chat_id: 'chat-1' } });
  });

  await page.goto('/');
  await page.getByRole('region', { name: 'Recent' }).getByRole('button', { name: 'Initial', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveText(['Initial', 'Initial reply']);

  await send(page, 'Overlapping message');
  await expect(page.getByRole('alert')).toContainText('updated elsewhere');
  await expect(page.getByLabel('Message Chris', { exact: true })).toHaveValue('Overlapping message');
  await expect(page.getByTestId('message')).toHaveText(['Initial', 'Initial reply', 'Turn from other tab', 'Other tab reply']);

  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByTestId('message')).toHaveText([
    'Initial', 'Initial reply', 'Turn from other tab', 'Other tab reply', 'Overlapping message', 'Retried reply'
  ]);
});
