import { get, writable } from 'svelte/store';
import { ApiError, sendMessage, type ChrisRequest, type ChrisResponse, type HistoryMessage } from './api';

export const MAX_MESSAGE_LENGTH = 1_000;

/** Count Unicode code points, matching the chat API's string length. */
export function messageLength(text: string): number {
  return Array.from(text).length;
}

export type ChatMessage = HistoryMessage & {
  id: string;
  routing?: ChrisResponse;
  guestAttribution?: string;
  guestAgentName?: string;
};
export type Conversation = {
  chatId: string | null;
  messages: ChatMessage[];
  draft: string;
  pending: string | null;
  loading: boolean;
  error: string | null;
  errorStatus: number | null;
  failedDraft: string | null;
};

export type ConversationOptions = {
  chatId?: string | null;
  messages?: ChatMessage[];
  persist?: boolean;
};

const empty = (chatId: string | null = null, messages: ChatMessage[] = []): Conversation => ({
  chatId, messages, draft: '', pending: null, loading: false, error: null, errorStatus: null, failedDraft: null
});

/** Keep message IDs cryptographically random even on plain HTTP dev origins. */
function createId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();

  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/** One in-memory conversation with its own request and transcript.
 * Generation checks discard responses after reset even if cancellation is ignored.
 */
export function createConversation(
  transport: (
    request: ChrisRequest,
    signal: AbortSignal,
    credentials?: RequestCredentials
  ) => Promise<ChrisResponse> = sendMessage,
  id: () => string = createId,
  options: ConversationOptions = {}
) {
  const persist = options.persist ?? false;
  const state = writable<Conversation>(empty(options.chatId ?? null, options.messages ?? []));
  let generation = 0;
  let controller: AbortController | undefined;

  return {
    subscribe: state.subscribe,
    setDraft(draft: string) { state.update((current) => ({ ...current, draft })); },
    setLoading(loading: boolean) {
      state.update((current) => ({
        ...current,
        loading,
        error: loading ? null : current.error,
        errorStatus: loading ? null : current.errorStatus,
      }));
    },
    setError(error: string | null, errorStatus: number | null = null) {
      state.update((current) => ({ ...current, loading: false, error, errorStatus }));
    },
    hydrate(chatId: string, messages: ChatMessage[], keepError = false) {
      state.update((current) => ({
        ...current,
        chatId,
        messages,
        loading: false,
        error: keepError ? current.error : null,
        errorStatus: keepError ? current.errorStatus : null,
      }));
    },
    reset() {
      generation += 1;
      controller?.abort();
      state.set(empty());
    },
    async send(sourceDomain: string): Promise<ChrisResponse | undefined> {
      const before = get(state);
      const message = before.draft.trim();
      if (!message || before.pending !== null || before.loading || messageLength(before.draft) > MAX_MESSAGE_LENGTH) {
        return undefined;
      }
      const currentGeneration = generation;
      let userMessageId: string;
      let assistantMessageId: string;
      try {
        userMessageId = id();
        assistantMessageId = id();
      } catch {
        state.update((current) => ({
          ...current,
          error: 'Could not prepare the message. Please try again in a browser with cryptography support.',
          errorStatus: null,
        }));
        return undefined;
      }
      controller = new AbortController();
      // Timeout covers routing plus the direct-answer model call. Reset aborts locally only.
      const controllerForRequest = controller;
      const timer = setTimeout(() => controllerForRequest.abort(), 90_000);
      const activeChatId = persist ? before.chatId : null;
      const credentials: RequestCredentials = persist ? 'same-origin' : 'omit';
      const request: ChrisRequest = {
        message,
        history: activeChatId ? [] : before.messages.map(({ role, content }) => ({ role, content })),
        ...(activeChatId ? { chat_id: activeChatId } : {}),
        source_domain: sourceDomain,
      };
      state.set({ ...before, draft: '', pending: message, error: null, errorStatus: null, failedDraft: null });
      try {
        const reply = await transport(request, controller.signal, credentials);
        if (generation !== currentGeneration) return undefined;
        const nextChatId = persist ? (reply.chat_id ?? before.chatId) : null;
        state.update((current) => ({
          ...current,
          chatId: nextChatId,
          messages: [...before.messages,
            { id: userMessageId, role: 'user', content: message },
            { id: assistantMessageId, role: 'assistant', content: reply.response, routing: reply }],
          pending: null,
          errorStatus: null,
        }));
        return reply;
      } catch (error) {
        if (generation !== currentGeneration) return undefined;
        const timedOut = controllerForRequest.signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
        const errorStatus = timedOut ? null : (error instanceof ApiError ? (error.status ?? null) : null);
        state.update((current) => ({
          ...current,
          pending: null,
          // The textarea stays editable while this request is in flight.
          draft: current.draft || before.draft,
          failedDraft: current.draft ? before.draft : null,
          errorStatus,
          error: timedOut
            ? 'The request timed out. Chris may still finish on the server; please try again.'
            : error instanceof Error ? error.message : 'The request failed. Please try again.'
        }));
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
