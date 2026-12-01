import { derived, get, writable } from 'svelte/store';
import {
  ApiError,
  devLogin,
  getAuthorizeInfo,
  getChat,
  getCurrentUser,
  importGuestChats,
  listChats,
  logout,
  sendMessage,
  updateChat,
  type AuthorizeResponse,
  type ChrisRequest,
  type ChrisResponse,
  type SavedChatDetail,
  type SavedChatMessage,
  type SavedChatSummary,
  type UserProfile
} from './api';
import { createConversation, type ChatMessage, type Conversation } from './conversation';
import { forgetGuestTransfer, guestImportBody, readGuestTransfer, stageGuestTransfer, type GuestTransfer } from './guest-transfer';

export type ChatListItem = {
  id: string;
  title: string;
  pinned: boolean;
  saved: boolean;
};

export type AuthState = {
  status: 'loading' | 'guest' | 'authenticated';
  user: UserProfile | null;
  busy: boolean;
  error: string | null;
};

export type ChatSessionDeps = {
  getCurrentUser: () => Promise<UserProfile | null>;
  getAuthorizeInfo: (signal?: AbortSignal, challenge?: string) => Promise<AuthorizeResponse>;
  devLogin: (signal?: AbortSignal, challenge?: string) => Promise<UserProfile>;
  importGuestChats: (body: string, proof: string) => Promise<Record<string, string>>;
  logout: () => Promise<void>;
  listChats: () => Promise<SavedChatSummary[]>;
  getChat: (chatId: string) => Promise<SavedChatDetail>;
  updateChat: (chatId: string, patch: { title?: string; is_pinned?: boolean }) => Promise<SavedChatSummary>;
  sendMessage: (
    request: ChrisRequest,
    signal: AbortSignal,
    credentials?: RequestCredentials
  ) => Promise<ChrisResponse>;
  redirectTo: (url: string) => void;
  clearLegacyToken: () => void;
};

type ConversationStore = ReturnType<typeof createConversation>;

type GuestEntry = {
  id: string;
  title: string | null;
  pinned: boolean;
  activity: number;
  store: ConversationStore;
};

type SavedEntry = {
  store: ConversationStore;
  loaded: boolean;
  loadingPromise?: Promise<void>;
};

type ActiveEntry =
  | { kind: 'guest'; id: string; store: ConversationStore }
  | { kind: 'draft'; key: string; store: ConversationStore }
  | { kind: 'saved'; id: string; store: ConversationStore };

const defaultDeps: ChatSessionDeps = {
  getCurrentUser,
  getAuthorizeInfo,
  devLogin,
  importGuestChats,
  logout,
  listChats,
  getChat,
  updateChat,
  sendMessage,
  redirectTo: (url: string) => { window.location.assign(url); },
  clearLegacyToken: () => {
    try {
      globalThis.localStorage?.removeItem('openbeavs_token');
    } catch {
      /* Storage may be unavailable in restricted contexts. */
    }
  }
};

function deriveTitle(message: string): string {
  const collapsed = message.trim().replace(/\s+/g, ' ');
  if (!collapsed) return 'New Conversation';
  return collapsed.length > 48 ? `${collapsed.slice(0, 47)}…` : collapsed;
}

function isAllowedAuthUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
}

function sortSavedChats(items: SavedChatSummary[]): SavedChatSummary[] {
  return [...items].sort((a, b) => {
    if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
    if (a.updated_at !== b.updated_at) return b.updated_at - a.updated_at;
    if (a.created_at !== b.created_at) return b.created_at - a.created_at;
    return b.id.localeCompare(a.id);
  });
}

function toChatMessage(chatId: string, msg: SavedChatMessage): ChatMessage {
  const agentName = msg.agent_name ?? msg.routing?.agent?.name ?? null;
  const hasRouting = msg.role === 'assistant' &&
    (msg.routed_to !== null || agentName !== null || msg.routing !== null);
  return {
    id: msg.id,
    role: msg.role,
    content: msg.content,
    routing: hasRouting
      ? {
          response: msg.content,
          chat_id: chatId,
          routed_to: msg.routed_to,
          agent_name: agentName,
          routing_confidence: msg.routing?.confidence ?? null,
          routing_reason: msg.routing?.reason ?? null,
          routing: msg.routing
        }
      : undefined
  };
}

/** Coordinates stateless guest chats and database-backed signed-in chats. */
export function createChatSession(overrides: Partial<ChatSessionDeps> = {}) {
  const deps: ChatSessionDeps = { ...defaultDeps, ...overrides };

  const auth = writable<AuthState>({
    status: 'loading',
    user: null,
    busy: false,
    error: null
  });
  const summaries = writable<ChatListItem[]>([]);
  const guestTransfer = writable({ count: 0, pendingReply: false, canSkip: false, canRetry: false });

  let sessionGeneration = 0;
  let nextGuestId = 0;
  let guestActivity = 0;
  let nextDraftId = 0;
  let transferExpiry: ReturnType<typeof setTimeout> | undefined;

  const guestChats = new Map<string, GuestEntry>();
  const savedStores = new Map<string, SavedEntry>();
  const pendingDrafts = new Map<string, ConversationStore>();
  let savedSummaries: SavedChatSummary[] = [];

  function makeGuestEntry(messages: ChatMessage[] = []): GuestEntry {
    const entry: GuestEntry = {
      id: `guest-${++nextGuestId}`,
      title: null,
      pinned: false,
      activity: ++guestActivity,
      store: createConversation(deps.sendMessage, undefined, { persist: false, messages })
    };
    guestChats.set(entry.id, entry);
    return entry;
  }

  function makeDraftActive(initialDraft = ''): ActiveEntry {
    const store = createConversation(deps.sendMessage, undefined, { persist: true });
    if (initialDraft) store.setDraft(initialDraft);
    return { kind: 'draft', key: `draft-${++nextDraftId}`, store };
  }

  const initialGuest = makeGuestEntry();
  const active = writable<ActiveEntry>({ kind: 'guest', id: initialGuest.id, store: initialGuest.store });

  const selected = derived(active, (entry): string | null => {
    if (entry.kind === 'guest') return entry.id;
    if (entry.kind === 'saved') return entry.id;
    return null;
  });

  const conversation = derived<typeof active, Conversation>(active, (entry, set) => entry.store.subscribe(set));

  function publishGuestSummaries() {
    const states = [...guestChats.values()].map(({ store }) => get(store));
    guestTransfer.update((current) => ({ ...current,
      count: states.filter((state) => state.messages.length > 0).length,
      pendingReply: states.some((state) => state.pending !== null)
    }));
    summaries.set(
      [...guestChats.values()]
        .sort((a, b) => b.activity - a.activity)
        .map(({ id, title, pinned }) => ({
          id,
          title: title ?? 'Untitled chat',
          pinned,
          saved: false
        }))
    );
  }

  function publishSavedSummaries() {
    savedSummaries = sortSavedChats(savedSummaries);
    summaries.set(
      savedSummaries.map((chat) => ({
        id: chat.id,
        title: chat.title,
        pinned: chat.is_pinned,
        saved: true
      }))
    );
  }

  publishGuestSummaries();

  function resetAllStores() {
    for (const entry of guestChats.values()) entry.store.reset();
    guestChats.clear();
    for (const entry of savedStores.values()) entry.store.reset();
    savedStores.clear();
    for (const store of pendingDrafts.values()) store.reset();
    pendingDrafts.clear();
    savedSummaries = [];
    const current = get(active);
    current.store.reset();
  }

  function switchToGuestMode(error: string | null = null) {
    sessionGeneration += 1;
    resetAllStores();
    clearTransfer();
    guestTransfer.set({ count: 0, pendingReply: false, canSkip: false, canRetry: false });
    const guest = makeGuestEntry();
    active.set({ kind: 'guest', id: guest.id, store: guest.store });
    publishGuestSummaries();
    auth.set({ status: 'guest', user: null, busy: false, error });
  }

  function clearTransfer() {
    clearTimeout(transferExpiry);
    forgetGuestTransfer();
    guestTransfer.update((current) => ({ ...current, canRetry: false }));
  }

  function watchTransferExpiry(transfer: GuestTransfer) {
    clearTimeout(transferExpiry);
    transferExpiry = setTimeout(clearTransfer, Math.max(0, transfer.expiresAt - Date.now()));
  }

  function restoreGuestTransfer(transfer: GuestTransfer) {
    // A browser back navigation can restore the original in-memory stores too.
    if (![...guestChats.values()].some(({ store }) => {
      const state = get(store);
      return state.messages.length || state.draft || state.pending;
    })) {
      resetAllStores();
      for (const chat of [...transfer.chats].reverse()) {
        const entry = makeGuestEntry(chat.messages.map(({ role, content, guest_attribution, guestAgentName }, index) => ({
          id: `${chat.ref}-${index}`, role, content, guestAttribution: guest_attribution, guestAgentName
        })));
        entry.title = deriveTitle(chat.messages[0].content);
        entry.pinned = chat.pinned;
        if (chat.ref === transfer.activeRef || guestChats.size === 1) {
          active.set({ kind: 'guest', id: entry.id, store: entry.store });
        }
      }
      publishGuestSummaries();
    }
    clearTransfer();
  }

  async function saveGuestTransfer(transfer: GuestTransfer, user: UserProfile, generation: number): Promise<string | null> {
    if (user.guest_transfer_challenge !== transfer.challenge || transfer.expiresAt <= Date.now()) {
      clearTransfer();
      auth.update((current) => ({ ...current, error: 'Guest chats were not saved because the sign-in changed or expired.' }));
      return null;
    }
    try {
      const ids = await deps.importGuestChats(guestImportBody(transfer.chats), transfer.proof);
      if (generation !== sessionGeneration) return null;
      if (transfer.chats.some(({ ref }) => !Object.hasOwn(ids, ref) || !ids[ref])) {
        throw new ApiError('The backend did not confirm all guest chats.');
      }
      clearTransfer();
      return transfer.activeRef ? ids[transfer.activeRef] ?? null : null;
    } catch (error) {
      if (generation !== sessionGeneration) return null;
      const status = error instanceof ApiError ? error.status : null;
      if (!status || status >= 500 || status === 429) {
        if (transfer.expiresAt > Date.now()) guestTransfer.update((current) => ({ ...current, canRetry: true }));
      } else {
        clearTransfer();
      }
      auth.update((current) => ({ ...current, error: get(guestTransfer).canRetry
        ? 'Guest chats could not be saved. You can retry from the account menu.'
        : 'Guest chats were not saved. This transfer is no longer available.' }));
      return null;
    }
  }

  function upsertSavedSummary(summary: SavedChatSummary) {
    const index = savedSummaries.findIndex((item) => item.id === summary.id);
    if (index >= 0) {
      savedSummaries[index] = summary;
    } else {
      savedSummaries = [summary, ...savedSummaries];
    }
    publishSavedSummaries();
  }

  async function syncSavedChats(generation: number): Promise<void> {
    const items = await deps.listChats();
    if (generation !== sessionGeneration) return;
    savedSummaries = items;
    publishSavedSummaries();
  }

  async function enterAuthenticatedMode(user: UserProfile, preserveDraft = '', transfer: GuestTransfer | null = null): Promise<void> {
    sessionGeneration += 1;
    const generation = sessionGeneration;
    resetAllStores();
    guestTransfer.set({ count: 0, pendingReply: false, canSkip: false, canRetry: false });
    active.set(makeDraftActive(preserveDraft));
    summaries.set([]);
    auth.set({ status: 'authenticated', user, busy: !!transfer, error: null });
    try {
      const importedId = transfer ? await saveGuestTransfer(transfer, user, generation) : null;
      if (generation !== sessionGeneration) return;
      await syncSavedChats(generation);
      if (generation === sessionGeneration && importedId && savedSummaries.some(({ id }) => id === importedId)) {
        selectSavedChat(importedId);
      }
    } catch (error) {
      if (generation !== sessionGeneration) return;
      if (error instanceof ApiError && error.status === 401) {
        switchToGuestMode();
        return;
      }
      auth.update((current) => ({
        ...current,
        error: error instanceof Error ? error.message : 'Could not load saved chats.'
      }));
    } finally {
      if (generation === sessionGeneration) auth.update((current) => ({ ...current, busy: false }));
    }
  }

  async function handleExpiredSession() {
    deps.clearLegacyToken();
    switchToGuestMode('Your session expired. Sign in again to save conversations.');
  }

  async function reloadSavedChat(
    id: string,
    store: ConversationStore,
    generation: number
  ): Promise<void> {
    try {
      const detail = await deps.getChat(id);
      if (generation !== sessionGeneration) return;
      const record = savedStores.get(id);
      if (record) record.loaded = true;
      store.hydrate(
        detail.id,
        detail.messages.map((msg) => toChatMessage(detail.id, msg)),
        true
      );
      upsertSavedSummary(detail);
    } catch (error) {
      if (generation !== sessionGeneration) return;
      if (error instanceof ApiError && error.status === 401) {
        await handleExpiredSession();
        return;
      }
      store.setError(
        error instanceof Error ? error.message : 'Could not reload this conversation.',
        error instanceof ApiError ? (error.status ?? null) : null
      );
      if (error instanceof ApiError && error.status === 404) {
        savedSummaries = savedSummaries.filter((item) => item.id !== id);
        publishSavedSummaries();
      }
    }
  }

  async function loadSavedChat(id: string, record: SavedEntry, generation: number): Promise<void> {
    if (record.loaded || record.loadingPromise) return record.loadingPromise;
    record.store.setLoading(true);
    record.loadingPromise = (async () => {
      try {
        const detail = await deps.getChat(id);
        if (generation !== sessionGeneration) return;
        record.loaded = true;
        record.store.hydrate(
          detail.id,
          detail.messages.map((msg) => toChatMessage(detail.id, msg))
        );
        upsertSavedSummary(detail);
      } catch (error) {
        if (generation !== sessionGeneration) return;
        if (error instanceof ApiError && error.status === 401) {
          await handleExpiredSession();
          return;
        }
        record.store.setError(
          error instanceof Error ? error.message : 'Could not load this conversation.'
        );
        if (error instanceof ApiError && error.status === 404) {
          savedSummaries = savedSummaries.filter((item) => item.id !== id);
          publishSavedSummaries();
        }
      } finally {
        record.loadingPromise = undefined;
      }
    })();
    return record.loadingPromise;
  }

  async function init(): Promise<void> {
    const generation = sessionGeneration;
    const transfer = readGuestTransfer();
    if (transfer) watchTransferExpiry(transfer);
    try {
      const user = await deps.getCurrentUser();
      if (generation !== sessionGeneration) return;
      if (!user) {
        if (transfer) restoreGuestTransfer(transfer);
        auth.set({ status: 'guest', user: null, busy: false, error: null });
        return;
      }
      const current = get(active);
      const currentState = get(current.store);
      const hasGuestTranscript = currentState.messages.length > 0 || currentState.pending !== null;
      if (hasGuestTranscript) {
        await enterAuthenticatedMode(user, '', transfer);
      } else {
        await enterAuthenticatedMode(user, currentState.draft, transfer);
      }
    } catch {
      if (generation !== sessionGeneration) return;
      auth.set({ status: 'guest', user: null, busy: false,
        error: transfer ? 'Could not verify sign-in. Reload this tab to resume saving guest chats.' : null });
    }
  }

  function selectSavedChat(id: string) {
    let record = savedStores.get(id);
    if (!record) {
      record = {
        store: createConversation(deps.sendMessage, undefined, { chatId: id, persist: true }),
        loaded: false
      };
      savedStores.set(id, record);
    }
    const current = get(active);
    if (current.kind !== 'saved' || current.id !== id) active.set({ kind: 'saved', id, store: record.store });
    if (!record.loaded) void loadSavedChat(id, record, sessionGeneration);
  }

  return {
    auth: { subscribe: auth.subscribe },
    summaries: { subscribe: summaries.subscribe },
    guestTransfer: { subscribe: guestTransfer.subscribe },
    selected,
    conversation: {
      subscribe: conversation.subscribe,
      setDraft(draft: string) { get(active).store.setDraft(draft); },
      async send(sourceDomain: string) {
        if (get(auth).busy) return;
        const entry = get(active);
        const before = get(entry.store);
        if (before.pending !== null || before.loading || !before.draft.trim()) return;

        if (entry.kind === 'guest') {
          const guest = guestChats.get(entry.id);
          if (!guest) return;
          const sending = entry.store.send(sourceDomain);
          if (get(entry.store).pending === null) return sending;
          guest.title ??= deriveTitle(before.draft);
          guest.activity = ++guestActivity;
          publishGuestSummaries();
          await sending;
          if (guestChats.has(guest.id)) {
            if (get(entry.store).messages.length > before.messages.length) guest.activity = ++guestActivity;
            publishGuestSummaries();
          }
          return;
        }

        const generation = sessionGeneration;
        const sendingText = before.draft;
        if (entry.kind === 'draft') {
          pendingDrafts.set(entry.key, entry.store);
        }
        const reply = await entry.store.send(sourceDomain);
        if (entry.kind === 'draft') {
          pendingDrafts.delete(entry.key);
        }
        if (generation !== sessionGeneration) return;
        if (!reply) {
          if (entry.kind === 'saved' && get(entry.store).errorStatus === 409) {
            await reloadSavedChat(entry.id, entry.store, generation);
          }
          return;
        }

        if (!reply.chat_id) {
          const user = await deps.getCurrentUser().catch(() => null);
          if (generation !== sessionGeneration) return;
          if (!user) {
            await handleExpiredSession();
          }
          return;
        }

        const savedId = reply.chat_id;
        if (entry.kind === 'draft') {
          savedStores.set(savedId, { store: entry.store, loaded: true });
          if (get(active) === entry) {
            active.set({ kind: 'saved', id: savedId, store: entry.store });
          }
        }

        const existing = savedSummaries.find((item) => item.id === savedId);
        const now = Math.floor(Date.now() / 1000);
        upsertSavedSummary({
          id: savedId,
          title: existing?.title ?? deriveTitle(sendingText),
          agent_id: reply.routed_to ?? existing?.agent_id ?? null,
          source_domain: existing?.source_domain ?? sourceDomain,
          is_pinned: existing?.is_pinned ?? false,
          created_at: existing?.created_at ?? now,
          updated_at: now
        });

        try {
          await syncSavedChats(generation);
        } catch (error) {
          if (generation === sessionGeneration && error instanceof ApiError && error.status === 401) {
            await handleExpiredSession();
          }
        }
      }
    },
    init,
    resumeAfterRedirect() {
      if (readGuestTransfer()) void init();
    },
    async signIn(skipSaving = false) {
      const currentAuth = get(auth);
      if (currentAuth.busy || currentAuth.status !== 'guest' || get(guestTransfer).pendingReply) return;
      auth.update((state) => ({ ...state, busy: true, error: null }));
      const generation = sessionGeneration;
      let transfer: GuestTransfer | null = null;
      try {
        if (!skipSaving && get(guestTransfer).count > 0) {
          const chats = [...guestChats.values()].sort((a, b) => b.activity - a.activity)
            .map(({ id, pinned, store }) => ({
              ref: id, pinned, messages: get(store).messages.map(({ role, content, routing, guestAttribution, guestAgentName }) => ({
                role, content, guest_attribution: routing?.guest_attribution ?? guestAttribution,
                guestAgentName: routing?.agent_name ?? guestAgentName
              }))
            }))
            .filter(({ messages }) => messages.length > 0);
          try {
            transfer = await stageGuestTransfer(chats, get(selected));
            watchTransferExpiry(transfer);
          } catch (error) {
            guestTransfer.update((current) => ({ ...current, canSkip: true }));
            throw error;
          }
        } else {
          clearTransfer();
        }
        if (generation !== sessionGeneration) return;
        const info = await deps.getAuthorizeInfo(undefined, transfer?.challenge);
        if (generation !== sessionGeneration) return;
        if (info.authorize_url) {
          if (!isAllowedAuthUrl(info.authorize_url)) {
            throw new ApiError('The backend returned an invalid sign-in URL.');
          }
          deps.redirectTo(info.authorize_url);
          return;
        }
        if (info.dev_bypass) {
          const user = await deps.devLogin(undefined, transfer?.challenge);
          if (generation !== sessionGeneration) return;
          if (transfer) await init();
          else await enterAuthenticatedMode(user);
          return;
        }
        throw new ApiError('Sign-in is not configured on this server.');
      } catch (error) {
        if (generation !== sessionGeneration) return;
        if (transfer) clearTransfer();
        auth.update((state) => ({
          ...state,
          busy: false,
          error: error instanceof Error ? error.message : 'Sign-in failed. Please try again.'
        }));
      }
    },
    async retryGuestImport() {
      const current = get(auth);
      const transfer = readGuestTransfer();
      if (current.busy || current.status !== 'authenticated' || !transfer || !get(guestTransfer).canRetry) return;
      const generation = sessionGeneration;
      auth.update((state) => ({ ...state, busy: true, error: null }));
      try {
        const user = await deps.getCurrentUser();
        if (generation !== sessionGeneration) return;
        if (!user || user.id !== current.user?.id) {
          switchToGuestMode('Guest chats were not saved because the sign-in changed or expired.');
          return;
        }
        const id = await saveGuestTransfer(transfer, user, generation);
        if (generation !== sessionGeneration) return;
        await syncSavedChats(generation);
        if (generation === sessionGeneration && id && savedSummaries.some((item) => item.id === id)) selectSavedChat(id);
      } catch {
        if (generation === sessionGeneration) auth.update((state) => ({ ...state, error: 'Could not refresh saved chats. Please try again.' }));
      } finally {
        if (generation === sessionGeneration) auth.update((state) => ({ ...state, busy: false }));
      }
    },
    async signOut() {
      const currentAuth = get(auth);
      if (currentAuth.busy || currentAuth.status !== 'authenticated') return;
      auth.update((state) => ({ ...state, busy: true, error: null }));
      try {
        await deps.logout();
        deps.clearLegacyToken();
        switchToGuestMode(null);
      } catch (error) {
        auth.update((state) => ({
          ...state,
          busy: false,
          error: error instanceof Error ? error.message : 'Sign-out failed. Please try again.'
        }));
      }
    },
    newChat() {
      if (get(auth).busy) return;
      const current = get(active);
      const currentAuth = get(auth);
      if (currentAuth.status !== 'authenticated') {
        const currentGuest = current.kind === 'guest' ? guestChats.get(current.id) : undefined;
        if (currentGuest && !currentGuest.pinned && currentGuest.title === null && get(currentGuest.store).draft === '') {
          currentGuest.store.reset();
          return;
        }
        const guest = makeGuestEntry();
        active.set({ kind: 'guest', id: guest.id, store: guest.store });
        publishGuestSummaries();
        return;
      }

      const currentState = get(current.store);
      if (current.kind === 'draft' && currentState.messages.length === 0 &&
          currentState.pending === null && currentState.draft === '') {
        current.store.reset();
        return;
      }
      active.set(makeDraftActive());
    },
    select(id: string) {
      const currentAuth = get(auth);
      if (currentAuth.busy) return;
      if (currentAuth.status !== 'authenticated') {
        const guest = guestChats.get(id);
        if (guest && (get(active).kind !== 'guest' || get(active).store !== guest.store)) {
          active.set({ kind: 'guest', id: guest.id, store: guest.store });
        }
        return;
      }

      selectSavedChat(id);
    },
    async togglePin(id: string) {
      const currentAuth = get(auth);
      if (currentAuth.busy) return;
      if (currentAuth.status !== 'authenticated') {
        const guest = guestChats.get(id);
        if (!guest) return;
        guest.pinned = !guest.pinned;
        publishGuestSummaries();
        return;
      }

      const summary = savedSummaries.find((item) => item.id === id);
      if (!summary) return;
      const generation = sessionGeneration;
      try {
        const updated = await deps.updateChat(id, { is_pinned: !summary.is_pinned });
        if (generation !== sessionGeneration) return;
        upsertSavedSummary(updated);
      } catch (error) {
        if (generation !== sessionGeneration) return;
        if (error instanceof ApiError && error.status === 401) {
          await handleExpiredSession();
          return;
        }
        auth.update((state) => ({
          ...state,
          error: error instanceof Error ? error.message : 'Could not update chat pin.'
        }));
      }
    },
    dispose() {
      sessionGeneration += 1;
      clearTimeout(transferExpiry);
      resetAllStores();
    }
  };
}
