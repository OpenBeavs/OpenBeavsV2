<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { page } from '$app/stores';
  import type { AuthState, ChatListItem } from '../chat-session';
  import Icon from './Icon.svelte';
  import Spinner from './Spinner.svelte';

  export let open = false;
  export let accountOpen = false;
  export let dark = false;
  export let chats: ChatListItem[];
  export let selected: string | null;
  export let auth: AuthState;
  export let transfer: { count: number; pendingReply: boolean; canSkip: boolean; canRetry: boolean };
  export let onNewChat: () => void;
  export let onSelectChat: (id: string) => void;
  export let onTogglePin: (id: string) => Promise<void> | void;
  export let onRenameChat: (id: string, title: string) => Promise<void>;
  export let onDeleteChat: (id: string) => Promise<boolean>;
  export let onToggleTheme: () => void;
  export let onSignIn: (skipSaving?: boolean) => Promise<void>;
  export let onSignOut: () => Promise<void>;
  export let onRetryImport: () => Promise<void>;
  let mobile = true;
  let drawer: HTMLElement;
  let account: HTMLElement;
  let accountButton: HTMLButtonElement;
  let newChatButton: HTMLButtonElement;
  let menu: { chat: ChatListItem; trigger: HTMLButtonElement } | null = null;
  let menuElement: HTMLElement;
  let edit: { id: string; title: string; error: string; saving: boolean } | null = null;
  let renameInput: HTMLInputElement;
  let confirmation: { id: string; error: string; deleting: boolean } | null = null;
  let cancelDeleteButton: HTMLButtonElement;
  let confirmDeleteButton: HTMLButtonElement;
  $: if (!open) accountOpen = false;
  $: if (edit && !chats.some(({ id }) => id === edit?.id)) edit = null;
  $: if (confirmation && !chats.some(({ id }) => id === confirmation?.id)) confirmation = null;
  $: if (menu) {
    if (!open || accountOpen || auth.busy ||
      !chats.some(({ id, pinned }) => id === menu?.chat.id && pinned === menu.chat.pinned)) menu = null;
    else void tick().then(positionMenu);
  }
  $: user = auth.user;
  $: accountName = user ? (user.display_name || user.email) : 'Guest';
  $: signedIn = auth.status === 'authenticated';
  $: authUnavailable = auth.busy || auth.status === 'loading' || (!signedIn && transfer.pendingReply);
  $: signInLabel = transfer.count > 0
    ? `Sign in and save ${transfer.count} ${transfer.count === 1 ? 'chat' : 'chats'}` : 'Sign in';
  $: groups = [
    { name: 'Pinned', chats: chats.filter((chat) => chat.pinned) },
    { name: 'Recent', chats: chats.filter((chat) => !chat.pinned) }
  ];

  onMount(() => {
    const media = window.matchMedia('(min-width: 768px)');
    const update = () => { mobile = !media.matches; open = media.matches; };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  });

  function close() {
    open = false;
    void tick().then(() => document.getElementById('sidebar-toggle')?.focus());
  }

  function dismissOutside(event: Event) {
    if (!(event.target instanceof Node)) return;
    if (accountOpen && !account.contains(event.target)) accountOpen = false;
    if (menu && !menu.trigger.contains(event.target) && !menuElement?.contains(event.target)) closeMenu();
  }

  function closeMenu(restoreFocus = false) {
    const trigger = menu?.trigger;
    menu = null;
    if (restoreFocus) trigger?.focus({ preventScroll: true });
  }

  function closeMenuOnLayoutChange() {
    if (menu) closeMenu(menuElement?.contains(document.activeElement));
  }

  function positionMenu() {
    if (!menu?.trigger.isConnected || !menuElement?.isConnected) return;
    // Render outside the scrollable chat list and keep both actions in the drawer.
    const bounds = drawer.getBoundingClientRect();
    const anchor = menu.trigger.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = menuElement;
    const gap = 4;
    const below = anchor.bottom - bounds.top + gap;
    const above = anchor.top - bounds.top - height - gap;
    menuElement.style.top = `${below + height <= bounds.height - gap ? below : Math.max(above, gap)}px`;
    menuElement.style.left = `${Math.max(anchor.right - bounds.left - width, gap)}px`;
  }

  async function openMenu(chat: ChatListItem, trigger: HTMLButtonElement, last = false) {
    accountOpen = false;
    const current = { chat, trigger };
    menu = current;
    await tick();
    if (menu !== current || !trigger.isConnected) return;
    const items = menuElement.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    items[last ? items.length - 1 : 0]?.focus({ preventScroll: true });
  }

  function toggleMenu(chat: ChatListItem, trigger: HTMLButtonElement) {
    if (menu?.chat.id === chat.id) closeMenu(true);
    else void openMenu(chat, trigger);
  }

  function handleMenuTriggerKey(event: KeyboardEvent & { currentTarget: HTMLButtonElement }, chat: ChatListItem) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      void openMenu(chat, event.currentTarget, event.key === 'ArrowUp');
    }
  }

  function focusChatActions(id: string) {
    void tick().then(() => {
      if (open) document.getElementById(`chat-actions-${id}`)?.focus();
    });
  }

  function changeSignIn() {
    if (authUnavailable) return;
    if (signedIn) void onSignOut();
    else void onSignIn();
  }

  async function togglePin(id: string, button: HTMLButtonElement) {
    const hadFocus = document.activeElement === button;
    await onTogglePin(id);
    // Moving between groups replaces the row, so restore keyboard focus there.
    if (hadFocus) void tick().then(() => {
      if (document.activeElement === document.body) {
        drawer.querySelector<HTMLButtonElement>(`[data-chat-pin="${CSS.escape(id)}"]`)?.focus();
      }
    });
  }

  function focusTitleInput(node: HTMLInputElement) {
    void tick().then(() => {
      if (node.isConnected) {
        node.focus();
        node.select();
      }
    });
  }

  function finishRename(id: string) {
    edit = null;
    focusChatActions(id);
  }

  function startRename(id: string) {
    closeMenu();
    const chat = chats.find((item) => item.id === id);
    if (chat) edit = { id, title: chat.title, error: '', saving: false };
  }

  async function saveRename() {
    const current = edit;
    if (!current || current.saving || auth.busy) return;
    const pending = { ...current, saving: true, error: '' };
    edit = pending;
    try {
      await onRenameChat(current.id, current.title);
      if (edit === pending) finishRename(current.id);
    } catch (error) {
      if (edit !== pending) return;
      edit = { ...current, saving: false, error: error instanceof Error ? error.message : 'Could not save the chat title.' };
      await tick();
      if (open) renameInput?.focus();
    }
  }

  async function startDelete(id: string) {
    closeMenu();
    confirmation = { id, deleting: false, error: '' };
    await tick();
    cancelDeleteButton?.focus();
  }

  function cancelDelete(id: string) {
    confirmation = null;
    focusChatActions(id);
  }

  async function confirmDelete() {
    const current = confirmation;
    if (!current || current.deleting || auth.busy) return;
    const pending = { ...current, deleting: true, error: '' };
    confirmation = pending;
    try {
      if (await onDeleteChat(current.id)) {
        if (confirmation === pending) confirmation = null;
        await tick();
        if (open) newChatButton.focus();
      }
    } catch (error) {
      if (confirmation !== pending) return;
      confirmation = { ...current, error: error instanceof Error ? error.message : 'Could not delete the chat.' };
      await tick();
      if (open) confirmDeleteButton?.focus();
    } finally {
      if (confirmation === pending) confirmation = current;
    }
  }

  function handleKey(event: KeyboardEvent) {
    if (menu) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu(true);
        return;
      }
      if (event.key === 'Tab') closeMenu(true);
      if (event.target instanceof Node && menuElement?.contains(event.target) &&
        (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        const items = Array.from(menuElement.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
        const index = items.findIndex((item) => item === event.target);
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        items[(index + direction + items.length) % items.length]?.focus({ preventScroll: true });
        return;
      }
    }
    if (accountOpen && event.key === 'Escape') {
      event.preventDefault();
      accountOpen = false;
      accountButton.focus();
      return;
    }
    if (edit && event.key === 'Escape' && event.target instanceof HTMLElement && event.target.closest('.chat-rename-form')) {
      event.preventDefault();
      if (!edit.saving) finishRename(edit.id);
      return;
    }
    if (confirmation && event.key === 'Escape' && event.target instanceof HTMLElement && event.target.closest('.chat-delete-form')) {
      event.preventDefault();
      if (!confirmation.deleting) cancelDelete(confirmation.id);
      return;
    }
    if (!open || !mobile) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    if (event.key !== 'Tab') return;
    const elements = Array.from(drawer.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]'))
      .filter((element) => !element.closest('[hidden]'));
    const first = elements[0];
    const last = elements[elements.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
</script>

<svelte:window on:keydown={handleKey} on:pointerdown={dismissOutside} on:focusin={dismissOutside} on:resize={closeMenuOnLayoutChange} />

{#if open && mobile}
  <button class="drawer-backdrop" aria-label="Close sidebar" tabindex="-1" on:click={close}></button>
{/if}
<aside bind:this={drawer} id="sidebar" class:open role={mobile ? 'dialog' : undefined} aria-modal={mobile && open ? 'true' : undefined} aria-label="Sidebar" aria-hidden={!open} inert={!open}>
  <div class="sidebar-top">
    <button id="sidebar-collapse" class="icon-button" aria-label="Collapse sidebar" on:click={close}><Icon name="menu" /></button>
    <button class="new-chat" bind:this={newChatButton} on:click={() => { if (mobile) open = false; onNewChat(); }}>
      <img src="/favicon.png" alt="" width="23" height="23" />
      <span>New Chat</span><Icon name="new" size={18} />
    </button>
  </div>
  <nav aria-label="Main navigation">
    <a href="/" class:active={$page.url.pathname === '/'} aria-current={$page.url.pathname === '/' ? 'page' : undefined} on:click={() => { if (mobile) close(); }}><Icon name="sparkles" size={19} />Chris</a>
  </nav>
  <div class="sidebar-chats" on:scroll={closeMenuOnLayoutChange}>
    {#each groups as group (group.name)}
      {#if group.chats.length}
        <section aria-label={group.name}>
          <h2>{group.name}</h2>
          <ul>
            {#each group.chats as chat (chat.id)}
              {@const active = chat.id === selected && $page.url.pathname === '/'}
              <li class:active>
                {#if edit && edit.id === chat.id}
                  <form class="chat-rename-form" on:submit|preventDefault={saveRename}>
                    <input type="text" aria-label="Chat title" bind:this={renameInput} bind:value={edit.title}
                      use:focusTitleInput readonly={edit.saving}
                      aria-describedby={edit.error ? 'chat-rename-error' : undefined} />
                    {#if edit.error}<p id="chat-rename-error" role="alert">{edit.error}</p>{/if}
                    <div class="chat-form-actions">
                      <button type="button" disabled={edit.saving} on:click={() => finishRename(chat.id)}>Cancel</button>
                      <button type="submit" disabled={edit.saving || auth.busy}>{edit.saving ? 'Saving…' : 'Save'}</button>
                    </div>
                  </form>
                {:else if confirmation && confirmation.id === chat.id}
                  <form class="chat-delete-form" aria-label={`Delete ${chat.title}`} on:submit|preventDefault={confirmDelete}>
                    <p>Delete <strong>{chat.title}</strong>?</p>
                    <p>{chat.saved ? 'This permanently deletes the chat and its messages from your account.' : 'This removes the chat and its messages from this tab.'}</p>
                    {#if confirmation.error}<p class="chat-delete-error" role="alert">{confirmation.error}</p>{/if}
                    <div class="chat-form-actions">
                      <button type="button" bind:this={cancelDeleteButton} aria-disabled={confirmation.deleting}
                        on:click={() => { if (!confirmation?.deleting) cancelDelete(chat.id); }}>Cancel</button>
                      <button type="submit" class="confirm-delete" bind:this={confirmDeleteButton} disabled={confirmation.deleting || auth.busy}>
                        {confirmation.deleting ? 'Deleting…' : 'Delete chat'}
                      </button>
                    </div>
                  </form>
                {:else}
                  <button class="chat-select" aria-current={active ? 'true' : undefined} title={chat.title}
                    aria-describedby={chat.status === 'idle' ? undefined : `chat-status-${chat.id}`}
                    on:click={() => { if (mobile) open = false; onSelectChat(chat.id); }}>{chat.title}</button>
                  {#if chat.status !== 'idle'}
                    <span id={`chat-status-${chat.id}`} class="chat-status" role="status">
                      {#if chat.status === 'thinking'}
                        <Spinner size={16} /><span class="sr-only">Reply in progress</span>
                      {:else}
                        <span class="chat-unread-dot" aria-hidden="true"></span><span class="sr-only">Unread reply</span>
                      {/if}
                    </span>
                  {/if}
                  {#if !signedIn || chat.saved}
                    <button type="button" class="icon-button chat-actions" id={`chat-actions-${chat.id}`}
                      aria-label={`Chat actions for ${chat.title}`} title="Chat actions"
                      aria-haspopup="menu" aria-expanded={menu?.chat.id === chat.id}
                      aria-controls={menu?.chat.id === chat.id ? 'chat-actions-menu' : undefined}
                      disabled={!!edit || !!confirmation || auth.busy || auth.status === 'loading'}
                      on:click={(event) => toggleMenu(chat, event.currentTarget)}
                      on:keydown={(event) => handleMenuTriggerKey(event, chat)}>
                      <Icon name="more" size={16} />
                    </button>
                    <button class="icon-button chat-pin" class:pinned={chat.pinned} data-chat-pin={chat.id}
                      aria-label={`${chat.pinned ? 'Unpin' : 'Pin'} ${chat.title}`}
                      title={chat.pinned ? 'Unpin chat' : 'Pin chat'}
                      on:click={(event) => togglePin(chat.id, event.currentTarget)}><Icon name="pin" size={16} /></button>
                  {/if}
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    {/each}
  </div>
  {#if menu}
    <div id="chat-actions-menu" class="chat-actions-menu" role="menu"
      aria-labelledby={`chat-actions-${menu.chat.id}`} bind:this={menuElement}>
      <button type="button" role="menuitem" tabindex="-1" on:click={() => { if (menu) startRename(menu.chat.id); }}>Rename</button>
      <button type="button" role="menuitem" tabindex="-1" on:click={() => { if (menu) void startDelete(menu.chat.id); }}>Delete chat</button>
    </div>
  {/if}
  <p class="sidebar-note">
    {#if user}
      Chats and pins are saved to your account.
    {:else}
      Chats and pins last until you refresh or close this tab.
    {/if}
  </p>
  <div class="sidebar-footer" bind:this={account}>
    <button type="button" class="account-trigger" bind:this={accountButton}
      aria-label={`Account menu for ${accountName}`} aria-expanded={accountOpen} aria-controls="account-settings"
      on:click={() => accountOpen = !accountOpen}>
      <span class="account-avatar" class:signed-in={signedIn} aria-hidden="true">{accountName.trim().charAt(0).toUpperCase()}</span>
      <strong>{accountName}</strong>
      <Icon name="chevron-up" size={16} />
    </button>
    <section id="account-settings" class="account-popover" aria-label="Account settings" hidden={!accountOpen}>
      <div class="account-details">
        <strong>{accountName}</strong>
        {#if user && user.display_name}<span>{user.email}</span>{/if}
      </div>
      <button type="button" class="account-action" on:click={onToggleTheme}>
        <Icon name={dark ? 'sun' : 'moon'} size={17} />{dark ? 'Use light theme' : 'Use dark theme'}
      </button>
      <button type="button" class="account-action" aria-disabled={authUnavailable} on:click={changeSignIn}>
        <Icon name={signedIn ? 'log-out' : 'log-in'} size={17} />
        {#if signedIn}{auth.busy ? 'Signing out…' : 'Sign out'}
        {:else}{auth.busy ? 'Signing in…' : signInLabel}{/if}
      </button>
      {#if !signedIn && transfer.pendingReply}<p class="account-transfer-note">Wait for Chris to finish replying before signing in.</p>{/if}
      {#if !signedIn && transfer.canSkip}
        <button type="button" class="account-action" disabled={authUnavailable} on:click={() => void onSignIn(true)}>Sign in without saving</button>
      {/if}
      {#if signedIn && transfer.canRetry}
        <button type="button" class="account-action" disabled={auth.busy} on:click={() => void onRetryImport()}>Retry saving guest chats</button>
      {/if}
      {#if accountOpen && auth.error}<p class="notice error account-error" role="alert">{auth.error}</p>{/if}
    </section>
  </div>
</aside>
