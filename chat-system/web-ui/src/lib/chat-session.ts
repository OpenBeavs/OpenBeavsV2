import { derived, get, writable } from 'svelte/store';
import {
  ApiError,
  deleteChat,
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
import { normalizeChatTitle } from './chat-title';
import { createConversation, type ChatMessage, type Conversation } from './conversation';
import { forgetGuestTransfer, guestImportBody, readGuestTransfer, stageGuestTransfer, type GuestTransfer } from './guest-transfer';

export type ChatListItem = {
  id: string;
  title: string;
  pinned: boolean;
  saved: boolean;
  status: 'idle' | 'thinking' | 'unread';
};

export type AuthState = {
  status: 'loading' | 'guest' | 'authenticated';
  user: UserProfile | null;
  busy: boolean;
  error: string | null;
};

type SavedChatPatch = { title?: string; is_pinned?: boolean };

export type ChatSessionDeps = {
  getCurrentUser: () => Promise<UserProfile | null>;
  getAuthorizeInfo: (signal?: AbortSignal, challenge?: string) => Promise<AuthorizeResponse>;
  devLogin: (signal?: AbortSignal, challenge?: string) => Promise<UserProfile>;
  importGuestChats: (body: string, proof: string) => Promise<Record<string, string>>;
  logout: () => Promise<void>;
  listChats: () => Promise<SavedChatSummary[]>;
  getChat: (chatId: string) => Promise<SavedChatDetail>;
  updateChat: (chatId: string, patch: SavedChatPatch) => Promise<SavedChatSummary>;
  deleteChat: (chatId: string) => Promise<void>;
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
  customTitle?: string;
  pinned: boolean;
  activity: number;
  store: ConversationStore;
};

type SavedEntry = {
  store: ConversationStore;
  loaded: boolean;
  loadingPromise?: Promise<void>;
};

type DraftEntry = {
  kind: 'draft';
  key: string;
  store: ConversationStore;
  title: string;
  submittedAt: number;
};

type ActiveEntry =
  | { kind: 'guest'; id: string; store: ConversationStore }
  | DraftEntry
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
  deleteChat,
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
  const characters = [...collapsed];
  return characters.length > 48 ? `${characters.slice(0, 47).join('')}…` : collapsed;
}

function isAllowedAuthUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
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
  const deletingChat = writable<string | null>(null);
  const guestTransfer = writable({ count: 0, pendingReply: false, canSkip: false, canRetry: false });

  let sessionGeneration = 0;
  let nextGuestId = 0;
  let guestActivity = 0;
  let nextDraftId = 0;
  let savedListVersion = 0;
  let transferExpiry: ReturnType<typeof setTimeout> | undefined;

  const guestChats = new Map<string, GuestEntry>();
  const savedStores = new Map<string, SavedEntry>();
  const savedMetadataVersions = new Map<string, number>();
  const submittedDrafts = new Map<string, DraftEntry>();
  let unread = new WeakSet<ConversationStore>();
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

  function makeDraftActive(initialDraft = ''): DraftEntry {
    const store = createConversation(deps.sendMessage, undefined, { persist: true });
    if (initialDraft) store.setDraft(initialDraft);
    return { kind: 'draft', key: `draft-${++nextDraftId}`, store, title: '', submittedAt: 0 };
  }

  const initialGuest = makeGuestEntry();
  const active = writable<ActiveEntry>({ kind: 'guest', id: initialGuest.id, store: initialGuest.store });

  const selected = derived(active, (entry) => entry.kind === 'draft' ? entry.key : entry.id);

  const conversation = derived<typeof active, Conversation>(active, (entry, set) => entry.store.subscribe(set));

  function replyStatus(store?: ConversationStore): ChatListItem['status'] {
    if (!store) return 'idle';
    if (get(store).pending !== null) return 'thinking';
    return unread.has(store) ? 'unread' : 'idle';
  }

  function publishGuestSummaries() {
    const states = [...guestChats.values()].map(({ store }) => get(store));
    guestTransfer.update((current) => ({ ...current,
      count: states.filter((state) => state.messages.length > 0).length,
      pendingReply: states.some((state) => state.pending !== null)
    }));
    summaries.set(
      [...guestChats.values()]
        .sort((a, b) => b.activity - a.activity)
        .flatMap(({ id, title, customTitle, pinned, store }) => title === null ? [] : [{
          id, title: customTitle ?? title, pinned, saved: false, status: replyStatus(store)
        }])
    );
  }

  function publishSavedSummaries() {
    const rows = [
      ...savedSummaries.map((chat) => ({
        item: {
          id: chat.id, title: chat.title, pinned: chat.is_pinned, saved: true,
          status: replyStatus(savedStores.get(chat.id)?.store)
        },
        updatedAt: chat.updated_at * 1000,
        createdAt: chat.created_at * 1000
      })),
      ...Array.from(submittedDrafts.values(), (draft) => ({
        item: { id: draft.key, title: draft.title, pinned: false, saved: false, status: replyStatus(draft.store) },
        updatedAt: draft.submittedAt,
        createdAt: draft.submittedAt
      }))
    ];
    rows.sort((a, b) => Number(b.item.pinned) - Number(a.item.pinned)
      || b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.item.id.localeCompare(a.item.id));
    summaries.set(rows.map(({ item }) => item));
  }

  publishGuestSummaries();

  function resetAllStores() {
    for (const entry of guestChats.values()) entry.store.reset();
    guestChats.clear();
    for (const entry of savedStores.values()) entry.store.reset();
    savedStores.clear();
    savedMetadataVersions.clear();
    deletingChat.set(null);
    for (const draft of submittedDrafts.values()) draft.store.reset();
    submittedDrafts.clear();
    unread = new WeakSet();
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
        entry.customTitle = chat.title;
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
    savedListVersion += 1;
    const index = savedSummaries.findIndex((item) => item.id === summary.id);
    if (index >= 0) {
      savedSummaries[index] = summary;
    } else {
      savedSummaries = [summary, ...savedSummaries];
    }
    publishSavedSummaries();
  }

  /** Merge confirmed fields so a pin and a rename can finish in either order. */
  async function patchSavedChat(id: string, patch: SavedChatPatch): Promise<void> {
    const generation = sessionGeneration;
    try {
      const updated = await deps.updateChat(id, patch);
      if (generation !== sessionGeneration) return;
      const current = savedSummaries.find((item) => item.id === id);
      if (!current) return;
      savedMetadataVersions.set(id, (savedMetadataVersions.get(id) ?? 0) + 1);
      upsertSavedSummary({
        ...current,
        ...(patch.title === undefined ? {} : { title: updated.title }),
        ...(patch.is_pinned === undefined ? {} : { is_pinned: updated.is_pinned }),
        updated_at: Math.max(current.updated_at, updated.updated_at)
      });
    } catch (error) {
      if (generation !== sessionGeneration || !savedSummaries.some((item) => item.id === id)) return;
      if (error instanceof ApiError && error.status === 401) {
        await handleExpiredSession();
        return;
      }
      throw error;
    }
  }

  async function syncSavedChats(generation: number): Promise<void> {
    const version = ++savedListVersion;
    const items = await deps.listChats();
    // A response started before a newer refresh or local update may omit a recently saved chat.
    if (generation !== sessionGeneration || version !== savedListVersion) return;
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
    const metadataVersion = savedMetadataVersions.get(id);
    try {
      const detail = await deps.getChat(id);
      if (generation !== sessionGeneration || savedStores.get(id)?.store !== store) return;
      const record = savedStores.get(id);
      if (record) record.loaded = true;
      store.hydrate(
        detail.id,
        detail.messages.map((msg) => toChatMessage(detail.id, msg)),
        true
      );
      if (metadataVersion === savedMetadataVersions.get(id)) upsertSavedSummary(detail);
    } catch (error) {
      if (generation !== sessionGeneration || savedStores.get(id)?.store !== store) return;
      if (error instanceof ApiError && error.status === 401) {
        await handleExpiredSession();
        return;
      }
      store.setError(
        error instanceof Error ? error.message : 'Could not reload this conversation.',
        error instanceof ApiError ? (error.status ?? null) : null
      );
      if (error instanceof ApiError && error.status === 404) {
        savedListVersion += 1;
        savedSummaries = savedSummaries.filter((item) => item.id !== id);
        publishSavedSummaries();
      }
    }
  }

  async function loadSavedChat(id: string, record: SavedEntry, generation: number): Promise<void> {
    if (record.loaded || record.loadingPromise) return record.loadingPromise;
    record.store.setLoading(true);
    const metadataVersion = savedMetadataVersions.get(id);
    record.loadingPromise = (async () => {
      try {
        const detail = await deps.getChat(id);
        if (generation !== sessionGeneration || savedStores.get(id) !== record) return;
        record.loaded = true;
        record.store.hydrate(
          detail.id,
          detail.messages.map((msg) => toChatMessage(detail.id, msg))
        );
        // Hydrate messages even when this read predates a successful rename or pin.
        if (metadataVersion === savedMetadataVersions.get(id)) upsertSavedSummary(detail);
      } catch (error) {
        if (generation !== sessionGeneration || savedStores.get(id) !== record) return;
        if (error instanceof ApiError && error.status === 401) {
          await handleExpiredSession();
          return;
        }
        record.store.setError(
          error instanceof Error ? error.message : 'Could not load this conversation.'
        );
        if (error instanceof ApiError && error.status === 404) {
          savedListVersion += 1;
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
    if (unread.delete(record.store)) publishSavedSummaries();
    if (!record.loaded) void loadSavedChat(id, record, sessionGeneration);
  }

  return {
    auth: { subscribe: auth.subscribe },
    summaries: { subscribe: summaries.subscribe },
    deletingChat: { subscribe: deletingChat.subscribe },
    guestTransfer: { subscribe: guestTransfer.subscribe },
    selected,
    conversation: {
      subscribe: conversation.subscribe,
      setDraft(draft: string) { get(active).store.setDraft(draft); },
      async send(sourceDomain: string) {
        if (get(auth).busy) return;
        const entry = get(active);
        if (entry.kind === 'saved' && get(deletingChat) === entry.id) return;
        const before = get(entry.store);
        if (before.pending !== null || before.loading || !before.draft.trim()) return;
        const generation = sessionGeneration;
        const sending = entry.store.send(sourceDomain);
        if (get(entry.store).pending === null) return;

        if (entry.kind === 'guest') {
          const guest = guestChats.get(entry.id);
          if (!guest) return;
          guest.title ??= deriveTitle(before.draft);
          guest.activity = ++guestActivity;
          publishGuestSummaries();
          const reply = await sending;
          if (generation !== sessionGeneration || guestChats.get(entry.id) !== guest) return;
          if (reply) {
            guest.activity = ++guestActivity;
            if (get(active).store !== entry.store) unread.add(entry.store);
          }
          publishGuestSummaries();
          return;
        }

        if (entry.kind === 'draft') {
          entry.title ||= deriveTitle(before.draft);
          entry.submittedAt = Date.now();
          submittedDrafts.set(entry.key, entry);
        }
        publishSavedSummaries();
        const reply = await sending;
        if (generation !== sessionGeneration) return;
        if (entry.kind === 'saved' && savedStores.get(entry.id)?.store !== entry.store) return;
        if (!reply) {
          publishSavedSummaries();
          if (entry.kind === 'saved' && get(entry.store).errorStatus === 409) {
            await reloadSavedChat(entry.id, entry.store, generation);
          }
          return;
        }

        if (!reply.chat_id) {
          publishSavedSummaries();
          const user = await deps.getCurrentUser().catch(() => null);
          if (generation !== sessionGeneration) return;
          if (!user) {
            await handleExpiredSession();
          }
          return;
        }

        const savedId = reply.chat_id;
        if (get(active).store !== entry.store) unread.add(entry.store);
        if (entry.kind === 'draft') {
          submittedDrafts.delete(entry.key);
          savedStores.set(savedId, { store: entry.store, loaded: true });
          if (get(active) === entry) {
            active.set({ kind: 'saved', id: savedId, store: entry.store });
          }
        }

        const existing = savedSummaries.find((item) => item.id === savedId);
        const now = Math.floor(Date.now() / 1000);
        upsertSavedSummary({
          id: savedId,
          title: existing?.title ?? deriveTitle(before.draft),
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
      if (readGuestTransfer() || get(auth).busy) void init();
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
            .map(({ id, pinned, customTitle, store }) => ({
              ref: id, pinned, title: customTitle, messages: get(store).messages.map(({ role, content, routing, guestAttribution, guestAgentName }) => ({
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
        if (currentGuest?.title === null) {
          currentGuest.store.reset();
          return;
        }
        const guest = makeGuestEntry();
        active.set({ kind: 'guest', id: guest.id, store: guest.store });
        publishGuestSummaries();
        return;
      }

      if (current.kind === 'draft' && !submittedDrafts.has(current.key)) {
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
        const current = get(active);
        if (guest && current.store !== guest.store) {
          if (current.kind === 'guest' && guestChats.get(current.id)?.title === null) guestChats.delete(current.id);
          active.set({ kind: 'guest', id: guest.id, store: guest.store });
          if (unread.delete(guest.store)) publishGuestSummaries();
        }
        return;
      }

      const draft = submittedDrafts.get(id);
      if (draft) {
        active.set(draft);
      } else if (savedSummaries.some((chat) => chat.id === id)) {
        selectSavedChat(id);
      }
    },
    /** Save a sidebar title and let the editor retain validation or request errors. */
    async renameChat(id: string, value: string): Promise<void> {
      const currentAuth = get(auth);
      if (currentAuth.busy || currentAuth.status === 'loading') {
        throw new Error('Wait for sign-in to finish, then try again.');
      }
      const title = normalizeChatTitle(value);
      if (currentAuth.status === 'guest') {
        const guest = guestChats.get(id);
        if (guest?.title == null) throw new Error('That chat could not be found.');
        if (title !== (guest.customTitle ?? guest.title)) {
          guest.customTitle = title === guest.title ? undefined : title;
          publishGuestSummaries();
        }
        return;
      }

      const summary = savedSummaries.find((item) => item.id === id);
      if (!summary) throw new Error('That chat could not be found.');
      if (summary.title === title) return;
      try {
        await patchSavedChat(id, { title });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) throw new Error('That chat could not be found.');
        throw new Error('Could not save the chat title. Please try again.');
      }
    },
    /** Remove the transcript only after local deletion or a confirmed server response. */
    async deleteChat(id: string): Promise<boolean> {
      const currentAuth = get(auth);
      if (currentAuth.busy || currentAuth.status === 'loading' || get(deletingChat) !== null) return false;

      if (currentAuth.status === 'guest') {
        const guest = guestChats.get(id);
        if (guest?.title == null) return false;
        guestChats.delete(id);
        if (get(active).store === guest.store) {
          const next = makeGuestEntry();
          active.set({ kind: 'guest', id: next.id, store: next.store });
        }
        unread.delete(guest.store);
        guest.store.reset();
        publishGuestSummaries();
        return true;
      }

      if (!savedSummaries.some((item) => item.id === id)) return false;
      const generation = sessionGeneration;
      deletingChat.set(id);
      try {
        try {
          await deps.deleteChat(id);
        } catch (error) {
          if (generation !== sessionGeneration) return false;
          if (error instanceof ApiError && error.status === 401) {
            await handleExpiredSession();
            return false;
          }
          if (!(error instanceof ApiError && error.status === 404)) {
            throw new Error('Could not delete the chat. Please try again.');
          }
        }
        if (generation !== sessionGeneration) return false;

        // Discard reads started before the deletion and detach any in-flight transcript.
        savedListVersion += 1;
        savedSummaries = savedSummaries.filter((chat) => chat.id !== id);
        savedMetadataVersions.delete(id);
        const record = savedStores.get(id);
        savedStores.delete(id);
        const current = get(active);
        if (current.kind === 'saved' && current.id === id) active.set(makeDraftActive());
        if (record) {
          unread.delete(record.store);
          record.store.reset();
        }
        publishSavedSummaries();
        return true;
      } finally {
        if (generation === sessionGeneration) deletingChat.set(null);
      }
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
      try {
        await patchSavedChat(id, { is_pinned: !summary.is_pinned });
      } catch (error) {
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
