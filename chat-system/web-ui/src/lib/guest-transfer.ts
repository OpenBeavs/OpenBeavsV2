import type { HistoryMessage } from './api';
import { normalizeChatTitle } from './chat-title';

type TransferMessage = HistoryMessage & { guest_attribution?: string; guestAgentName?: string };
export type TransferChat = { ref: string; pinned: boolean; messages: TransferMessage[]; title?: string };
export type GuestTransfer = {
  chats: TransferChat[];
  activeRef: string | null;
  proof: string;
  challenge: string;
  expiresAt: number;
};

const key = 'openbeavs-guest-transfer';
const ttl = 15 * 60_000;
const maxBytes = 1024 * 1024;
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export function forgetGuestTransfer(): void {
  try { globalThis.sessionStorage?.removeItem(key); } catch { /* Storage may be blocked. */ }
}

/** A stored copy is usable only within its sign-in window. */
export function readGuestTransfer(): GuestTransfer | null {
  try {
    const raw = globalThis.sessionStorage?.getItem(key);
    if (!raw) return null;
    const snapshot: GuestTransfer = JSON.parse(raw);
    const remaining = snapshot.expiresAt - Date.now();
    if (remaining > 0 && remaining <= ttl &&
        /^[0-9a-f]{64}$/.test(snapshot.proof) && /^[0-9a-f]{64}$/.test(snapshot.challenge) &&
        Array.isArray(snapshot.chats) && snapshot.chats.length > 0 && snapshot.chats.length <= 50 &&
        snapshot.chats.every((chat) => typeof chat?.ref === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(chat.ref) && typeof chat.pinned === 'boolean' &&
          (chat.title === undefined || (typeof chat.title === 'string' && normalizeChatTitle(chat.title) === chat.title)) &&
          Array.isArray(chat.messages) && chat.messages.length >= 2 && chat.messages.length <= 200 &&
          chat.messages.every((message) => typeof message?.content === 'string' &&
            (message.guest_attribution === undefined || typeof message.guest_attribution === 'string') &&
            (message.guestAgentName === undefined || typeof message.guestAgentName === 'string') &&
            (message.role === 'user' || message.role === 'assistant')))) return snapshot;
  } catch { /* Invalid, expired or inaccessible storage cannot authorize a transfer. */ }
  forgetGuestTransfer();
  return null;
}

/** Keep browser-only names out of the import API. The server verifies each receipt. */
export function guestImportBody(chats: TransferChat[]): string {
  return JSON.stringify({ chats: chats.map(({ ref, pinned, messages, title }) => ({
    ref, pinned, messages: messages.map(({ role, content, guest_attribution }) => ({ role, content, guest_attribution })),
    title
  })) });
}

/** Stage completed transcript text, pins and custom titles before the OAuth redirect. */
export async function stageGuestTransfer(chats: TransferChat[], activeRef: string | null): Promise<GuestTransfer> {
  const bytes = new TextEncoder().encode(guestImportBody(chats)).byteLength;
  if (bytes > maxBytes || chats.length > 50 || chats.some((chat) => chat.messages.length > 200)) {
    throw new Error('These guest chats exceed the size limit for saving during sign-in.');
  }
  try {
    const proof = crypto.getRandomValues(new Uint8Array(32));
    const challenge = await crypto.subtle.digest('SHA-256', proof);
    const snapshot = { chats, activeRef, proof: hex(proof), challenge: hex(new Uint8Array(challenge)), expiresAt: Date.now() + ttl };
    globalThis.sessionStorage.setItem(key, JSON.stringify(snapshot));
    return snapshot;
  } catch {
    throw new Error('This browser could not keep your guest chats during sign-in.');
  }
}
