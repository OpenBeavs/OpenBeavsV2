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
  export let onToggleTheme: () => void;
  export let onSignIn: (skipSaving?: boolean) => Promise<void>;
  export let onSignOut: () => Promise<void>;
  export let onRetryImport: () => Promise<void>;
  let mobile = true;
  let drawer: HTMLElement;
  let account: HTMLElement;
  let accountButton: HTMLButtonElement;
  $: if (!open) accountOpen = false;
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

  function dismissAccountOutside(event: Event) {
    if (accountOpen && event.target instanceof Node && !account.contains(event.target)) {
      accountOpen = false;
    }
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
    if (hadFocus) void tick().then(() => drawer.querySelector<HTMLButtonElement>(`[data-chat-pin="${id}"]`)?.focus());
  }

  function handleKey(event: KeyboardEvent) {
    if (accountOpen && event.key === 'Escape') {
      event.preventDefault();
      accountOpen = false;
      accountButton.focus();
      return;
    }
    if (!open || !mobile) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    if (event.key !== 'Tab') return;
    const elements = Array.from(drawer.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]'))
      .filter((element) => !element.closest('[hidden]'));
    const first = elements[0];
    const last = elements[elements.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
</script>

<svelte:window on:keydown={handleKey} on:pointerdown={dismissAccountOutside} on:focusin={dismissAccountOutside} />

{#if open && mobile}
  <button class="drawer-backdrop" aria-label="Close sidebar" tabindex="-1" on:click={close}></button>
{/if}
<aside bind:this={drawer} id="sidebar" class:open role={mobile ? 'dialog' : undefined} aria-modal={mobile && open ? 'true' : undefined} aria-label="Sidebar" aria-hidden={!open} inert={!open}>
  <div class="sidebar-top">
    <button id="sidebar-collapse" class="icon-button" aria-label="Collapse sidebar" on:click={close}><Icon name="menu" /></button>
    <button class="new-chat" on:click={() => { if (mobile) open = false; onNewChat(); }}>
      <img src="/favicon.png" alt="" width="23" height="23" />
      <span>New Chat</span><Icon name="new" size={18} />
    </button>
  </div>
  <nav aria-label="Main navigation">
    <a href="/" class:active={$page.url.pathname === '/'} aria-current={$page.url.pathname === '/' ? 'page' : undefined} on:click={() => { if (mobile) close(); }}><Icon name="sparkles" size={19} />Chris</a>
  </nav>
  <div class="sidebar-chats">
    {#each groups as group (group.name)}
      {#if group.chats.length}
        <section aria-label={group.name}>
          <h2>{group.name}</h2>
          <ul>
            {#each group.chats as chat (chat.id)}
              {@const active = chat.id === selected && $page.url.pathname === '/'}
              <li class:active>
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
                  <button class="icon-button chat-pin" class:pinned={chat.pinned} data-chat-pin={chat.id}
                    aria-label={`${chat.pinned ? 'Unpin' : 'Pin'} ${chat.title}`}
                    title={chat.pinned ? 'Unpin chat' : 'Pin chat'}
                    on:click={(event) => togglePin(chat.id, event.currentTarget)}><Icon name="pin" size={16} /></button>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    {/each}
  </div>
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
