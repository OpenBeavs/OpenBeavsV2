import type { createChatSession } from './chat-session';

export const chatSessionKey = Symbol('chatSession');
export type ChatSession = ReturnType<typeof createChatSession>;
