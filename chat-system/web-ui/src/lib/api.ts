/** The small browser-facing contract implemented by the v2 Chris router. */
export type HistoryMessage = { role: 'user' | 'assistant'; content: string };

export type ChrisRequest = {
  message: string;
  history: HistoryMessage[];
  chat_id?: string | null;
  source_domain: string;
};

/** Routing metadata for a reply, including legacy no-match responses. */
export type RoutingInfo = {
  status: 'selected' | 'no_match';
  agent: { id: string; name: string; description: string | null } | null;
  confidence: number | null;
  reason: string | null;
};

export type ChrisResponse = {
  response: string;
  chat_id: string | null;
  routed_to: string | null;
  agent_name: string | null;
  routing_confidence: number | null;
  routing_reason: string | null;
  /** Structured routing result; absent or null for plain replies. */
  routing?: RoutingInfo | null;
  guest_attribution?: string;
};

export type UserProfile = {
  id: string;
  email: string;
  display_name: string | null;
  role: string;
  trust_tier: 'public' | 'authenticated' | 'privileged';
  elevated_until: number | null;
  guest_transfer_challenge?: string | null;
};

export type AuthorizeResponse = {
  authorize_url: string | null;
  state: string;
  dev_bypass: boolean;
};

export type SavedChatSummary = {
  id: string;
  title: string;
  agent_id: string | null;
  source_domain: string | null;
  is_pinned: boolean;
  created_at: number;
  updated_at: number;
};

export type SavedChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  routed_to: string | null;
  agent_name: string | null;
  routing: RoutingInfo | null;
  created_at: number;
};

export type SavedChatDetail = SavedChatSummary & {
  messages: SavedChatMessage[];
};

export class ApiError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Fetch may report body cancellation as AbortError even when the deadline fired. */
function throwIfRequestAborted(signal: AbortSignal): void {
  if (signal.reason instanceof Error && signal.reason.name === 'TimeoutError') {
    throw new DOMException('The request timed out. Please try again.', 'TimeoutError');
  }
  signal.throwIfAborted();
}

/** True only for a routing result that is complete and consistent with its status. */
export function isRoutingInfo(value: unknown): value is RoutingInfo {
  if (!isRecord(value)) return false;
  const { status, agent, confidence, reason } = value;
  if ('error' in value) return false;
  if (status !== 'selected' && status !== 'no_match') return false;
  if (!(confidence === null || (isFiniteNumber(confidence) && confidence >= 0 && confidence <= 1))) return false;
  if (!nullableString(reason)) return false;
  const validAgent = isRecord(agent) && typeof agent.id === 'string' && typeof agent.name === 'string' &&
    nullableString(agent.description);
  return status === 'selected' ? validAgent : agent === null;
}

function isUserProfile(value: unknown): value is UserProfile {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.email === 'string' && value.email.length > 0 &&
    nullableString(value.display_name) &&
    typeof value.role === 'string' &&
    (value.trust_tier === 'public' || value.trust_tier === 'authenticated' || value.trust_tier === 'privileged') &&
    (value.elevated_until === null || isFiniteNumber(value.elevated_until));
}

function isSavedChatSummary(value: unknown): value is SavedChatSummary {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.title === 'string' &&
    nullableString(value.agent_id) &&
    nullableString(value.source_domain) &&
    typeof value.is_pinned === 'boolean' &&
    isFiniteNumber(value.created_at) &&
    isFiniteNumber(value.updated_at);
}

function isSavedChatMessage(value: unknown): value is SavedChatMessage {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' && value.id.length > 0 &&
    (value.role === 'user' || value.role === 'assistant') &&
    typeof value.content === 'string' &&
    nullableString(value.routed_to) &&
    nullableString(value.agent_name) &&
    (value.routing === undefined || value.routing === null || isRoutingInfo(value.routing)) &&
    isFiniteNumber(value.created_at);
}

/** Use fixed errors rather than echoing arbitrary server bodies into the UI/logs. */
async function request(path: string, init?: RequestInit): Promise<unknown> {
  const timeout = AbortSignal.timeout(90_000);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(path, { credentials: 'same-origin', ...init, signal });
  } catch (error) {
    throwIfRequestAborted(signal);
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new ApiError('Chris is temporarily unavailable. Please try again shortly.');
  }
  if (!response.ok) {
    const messages: Record<number, string> = {
      400: 'Enter a non-empty message.',
      401: 'Sign in to access saved conversations.',
      403: 'Access to this conversation was denied. Start a new chat to continue.',
      404: 'That conversation could not be found.',
      409: 'This conversation was updated elsewhere. Reloading the latest messages so you can retry.',
      422: 'The backend could not accept this message. Please start a new chat and try again.',
      500: 'Chris is temporarily unavailable. Please try again shortly.',
      503: 'Chris is temporarily unavailable. Please try again shortly.'
    };
    throw new ApiError(messages[response.status] ?? 'The request failed. Please try again.', response.status);
  }
  if (response.status === 204) return undefined;
  try {
    return await response.json();
  } catch {
    throwIfRequestAborted(signal);
    throw new ApiError('The backend returned an invalid response. Please try again.');
  }
}

/** Send one chat turn using explicit credentials ('omit' for guest, 'same-origin' for signed-in). */
export async function sendMessage(
  payload: ChrisRequest,
  signal?: AbortSignal,
  credentials: RequestCredentials = 'same-origin'
): Promise<ChrisResponse> {
  const data = await request('/chat/message', {
    method: 'POST',
    credentials,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal
  });
  if (!isRecord(data) || typeof data.response !== 'string' || !data.response.trim() ||
      !nullableString(data.chat_id) || !nullableString(data.routed_to) ||
      !nullableString(data.agent_name) || !nullableString(data.routing_reason) ||
      !(data.routing_confidence === null || isFiniteNumber(data.routing_confidence)) ||
      !(data.routing === undefined || data.routing === null || isRoutingInfo(data.routing))) {
    throw new ApiError('The backend returned an invalid response. Please try again.');
  }
  return data as ChrisResponse;
}

export async function getCurrentUser(signal?: AbortSignal): Promise<UserProfile | null> {
  try {
    const data = await request('/auth/me', { signal, cache: 'no-store' });
    if (!isUserProfile(data)) {
      throw new ApiError('The backend returned an invalid user profile. Please try again.');
    }
    return data;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

export async function getAuthorizeInfo(signal?: AbortSignal, challenge?: string): Promise<AuthorizeResponse> {
  const data = await request('/auth/authorize', challenge ? {
    signal, method: 'POST', headers: { 'X-Guest-Transfer-Challenge': challenge }
  } : { signal });
  if (!isRecord(data) || !nullableString(data.authorize_url) ||
      typeof data.state !== 'string' || typeof data.dev_bypass !== 'boolean') {
    throw new ApiError('The backend returned an invalid sign-in configuration. Please try again.');
  }
  return data as AuthorizeResponse;
}

export async function devLogin(signal?: AbortSignal, challenge?: string): Promise<UserProfile> {
  const data = await request('/auth/dev/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(challenge ? { 'X-Guest-Transfer-Challenge': challenge } : {}) },
    body: JSON.stringify({}),
    signal
  });
  if (!isRecord(data) || !isUserProfile(data.user)) {
    throw new ApiError('The backend returned an invalid sign-in response. Please try again.');
  }
  return data.user;
}

/** Upload the staged transcript after the matching cookie session has been verified. */
export async function importGuestChats(body: string, proof: string): Promise<Record<string, string>> {
  const data = await request('/chat/chats/import', {
    method: 'POST', body,
    headers: { 'Content-Type': 'application/json', 'X-Guest-Transfer-Proof': proof }
  });
  if (!isRecord(data) || !isRecord(data.chat_ids) || Object.values(data.chat_ids).some((id) => typeof id !== 'string')) {
    throw new ApiError('The backend returned an invalid guest chat import response.');
  }
  return data.chat_ids as Record<string, string>;
}

export async function logout(signal?: AbortSignal): Promise<void> {
  const data = await request('/auth/logout', { method: 'POST', signal });
  if (!isRecord(data) || data.status !== 'ok') {
    throw new ApiError('Sign-out failed. Please try again.');
  }
}

export async function listChats(signal?: AbortSignal): Promise<SavedChatSummary[]> {
  const data = await request('/chat/chats', { signal });
  if (!Array.isArray(data) || !data.every(isSavedChatSummary)) {
    throw new ApiError('The backend returned an invalid saved chat list. Please try again.');
  }
  return data;
}

function isSavedChatDetail(value: unknown): value is SavedChatDetail {
  if (!isSavedChatSummary(value)) return false;
  const messages = (value as Record<string, unknown>).messages;
  return Array.isArray(messages) && messages.every(isSavedChatMessage);
}

export async function getChat(chatId: string, signal?: AbortSignal): Promise<SavedChatDetail> {
  const data = await request(`/chat/chats/${encodeURIComponent(chatId)}`, { signal });
  if (!isSavedChatDetail(data)) {
    throw new ApiError('The backend returned an invalid saved conversation. Please try again.');
  }
  return data;
}

export async function updateChat(
  chatId: string,
  patch: { title?: string; is_pinned?: boolean },
  signal?: AbortSignal
): Promise<SavedChatSummary> {
  const data = await request(`/chat/chats/${encodeURIComponent(chatId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
    signal
  });
  if (!isSavedChatSummary(data)) {
    throw new ApiError('The backend returned an invalid chat update. Please try again.');
  }
  return data;
}

/** Delete an owned chat through the same-origin session and expect an empty response. */
export async function deleteChat(chatId: string): Promise<void> {
  const data = await request(`/chat/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
  if (data !== undefined) throw new ApiError('The backend returned an invalid chat deletion response.');
}
