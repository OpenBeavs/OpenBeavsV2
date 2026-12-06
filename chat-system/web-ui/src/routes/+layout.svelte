<script lang="ts">
  import { onMount, setContext, tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { createChatSession } from '$lib/chat-session';
  import { chatSessionKey } from '$lib/context';
  import Sidebar from '$lib/components/Sidebar.svelte';
  import Icon from '$lib/components/Icon.svelte';
  import '../app.css';

  const session = createChatSession();
  const { auth, summaries, selected, guestTransfer } = session;
  setContext(chatSessionKey, session);
  let sidebarOpen = false;
  let accountOpen = false;
  let dark = false;

  function applyTheme(value: boolean) {
    dark = value;
    document.documentElement.classList.toggle('dark', dark);
  }

  function toggleTheme() {
    applyTheme(!dark);
    try { localStorage.setItem('openbeavs-theme', dark ? 'dark' : 'light'); } catch { /* Optional preference storage. */ }
  }

  onMount(() => {
    const system = window.matchMedia('(prefers-color-scheme: dark)');
    let preference: string | null = null;
    try { preference = localStorage.getItem('openbeavs-theme'); } catch { /* Use the system theme. */ }
    applyTheme(preference === 'dark' || (preference !== 'light' && system.matches));
    const followSystem = () => {
      try { if (localStorage.getItem('openbeavs-theme')) return; } catch { /* Follow system. */ }
      applyTheme(system.matches);
    };
    system.addEventListener('change', followSystem);
    const resume = (event: PageTransitionEvent) => { if (event.persisted) session.resumeAfterRedirect(); };
    window.addEventListener('pageshow', resume);
    void session.init();
    return () => {
      system.removeEventListener('change', followSystem);
      window.removeEventListener('pageshow', resume);
      session.dispose();
    };
  });

  async function openSidebar() {
    sidebarOpen = true;
    await tick();
    document.getElementById('sidebar-collapse')?.focus();
  }

  async function showChat() {
    if (window.location.pathname !== '/') await goto('/');
    await tick();
    document.getElementById('chat-input')?.focus();
  }
</script>

<svelte:head><title>OpenBeavs · Chris</title><meta name="description" content="Talk to Chris, the OpenBeavs AI hub." /></svelte:head>

<a class="skip-link" href="#main">Skip to content</a>
<div class="app-shell">
  <Sidebar bind:open={sidebarOpen} bind:accountOpen {dark} chats={$summaries} selected={$selected} auth={$auth} transfer={$guestTransfer}
    onNewChat={() => { session.newChat(); void showChat(); }}
    onSelectChat={(id) => { session.select(id); void showChat(); }}
    onTogglePin={session.togglePin} onRenameChat={session.renameChat} onDeleteChat={session.deleteChat} onToggleTheme={toggleTheme}
    onSignIn={session.signIn} onSignOut={session.signOut} onRetryImport={session.retryGuestImport} />
  <div class="main-shell">
    {#if !sidebarOpen}
      <button id="sidebar-toggle" class="icon-button sidebar-toggle" type="button" aria-label="Toggle sidebar" aria-controls="sidebar" aria-expanded={sidebarOpen} on:click={openSidebar}><Icon name="menu" /></button>
    {/if}
    {#if $auth.error && !accountOpen}
      <div class="notice error auth-notice" role="alert">{$auth.error}</div>
    {/if}
    <main id="main" tabindex="-1"><slot /></main>
  </div>
</div>
