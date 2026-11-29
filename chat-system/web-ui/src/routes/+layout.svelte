<script lang="ts">
  import { onMount, setContext, tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { createChatSession } from '$lib/chat-session';
  import { chatSessionKey } from '$lib/context';
  import { checkHealth } from '$lib/api';
  import Sidebar from '$lib/components/Sidebar.svelte';
  import Icon from '$lib/components/Icon.svelte';
  import '../app.css';

  const session = createChatSession();
  const { auth, summaries, selected } = session;
  setContext(chatSessionKey, session);
  let sidebarOpen = false;
  let dark = false;
  let status: 'checking' | 'connected' | 'offline' = 'checking';
  let healthError = '';

  async function refreshHealth() {
    status = 'checking';
    try { await checkHealth(); status = 'connected'; healthError = ''; }
    catch (error) { status = 'offline'; healthError = error instanceof Error ? error.message : 'Backend unavailable.'; }
  }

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
    void refreshHealth();
    void session.init();
    return () => { system.removeEventListener('change', followSystem); session.dispose(); };
  });

  async function showChat() {
    if (window.location.pathname !== '/') await goto('/');
    await tick();
    document.getElementById('chat-input')?.focus();
  }
</script>

<svelte:head><title>OpenBeavs · Chris</title><meta name="description" content="Talk to Chris, the OpenBeavs AI hub." /></svelte:head>

<a class="skip-link" href="#main">Skip to content</a>
<div class="app-shell">
  <Sidebar bind:open={sidebarOpen} {dark} chats={$summaries} selected={$selected} user={$auth.user}
    onNewChat={() => { session.newChat(); void showChat(); }}
    onSelectChat={(id) => { session.select(id); void showChat(); }}
    onTogglePin={session.togglePin} onToggleTheme={toggleTheme} />
  <div class="main-shell" class:sidebar-open={sidebarOpen}>
    <header class="topbar">
      <div class="topbar-brand">
        <button id="sidebar-toggle" class="icon-button" aria-label="Toggle sidebar" aria-controls="sidebar" aria-expanded={sidebarOpen} on:click={() => sidebarOpen = !sidebarOpen}><Icon name="menu" /></button>
        <a href="/" class="brand">OpenBeavs</a><span class="version-label">AI Hub</span>
      </div>
      <div class="topbar-actions">
        <button class="connection" class:offline={status === 'offline'} on:click={refreshHealth} disabled={status === 'checking'} title={healthError || 'Check backend connection. This does not check the model or database.'} aria-label="Check backend connection"><span class="status-dot"></span>{status === 'checking' ? 'Connecting…' : status === 'connected' ? 'Backend connected' : 'Backend offline · Retry'}</button>
        {#if $auth.status === 'authenticated'}
          <button class="auth-button" type="button" on:click={() => void session.signOut()} disabled={$auth.busy}>
            {$auth.busy ? 'Signing out…' : 'Sign out'}
          </button>
        {:else}
          <button class="auth-button" type="button" on:click={() => void session.signIn()} disabled={$auth.busy || $auth.status === 'loading'}>
            {$auth.busy ? 'Signing in…' : 'Sign in'}
          </button>
        {/if}
      </div>
    </header>
    {#if $auth.error}
      <div class="notice error auth-notice" role="alert">{$auth.error}</div>
    {/if}
    <main id="main" tabindex="-1"><slot /></main>
  </div>
</div>
