import { get } from 'svelte/store';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type ChrisResponse, type SavedChatDetail, type SavedChatSummary, type UserProfile } from './api';
import { createChatSession, type ChatSessionDeps } from './chat-session';

const alice: UserProfile = {
  id: 'alice',
  email: 'alice@oregonstate.edu',
  display_name: 'Alice Beaver',
  role: 'student',
  trust_tier: 'authenticated',
  elevated_until: null
};

const savedOne: SavedChatSummary = {
  id: 'chat-1',
  title: 'OSU housing',
  agent_id: 'osu-expert',
  source_domain: 'localhost',
  is_pinned: false,
  created_at: 100,
  updated_at: 200
};

const detailOne: SavedChatDetail = {
  ...savedOne,
  messages: [
    {
      id: 'm-1',
      role: 'user',
      content: 'Tell me about OSU housing',
      routed_to: null,
      agent_name: null,
      routing: null,
      created_at: 1000
    },
    {
      id: 'm-2',
      role: 'assistant',
      content: 'On-campus halls are available.',
      routed_to: 'osu-expert',
      agent_name: 'OSU Expert',
      routing: {
        status: 'selected',
        agent: { id: 'osu-expert', name: 'OSU Expert', description: 'OSU info' },
        confidence: 0.9,
        reason: null
      },
      created_at: 1001
    }
  ]
};

function makeReply(overrides: Partial<ChrisResponse> = {}): ChrisResponse {
  return {
    response: 'Reply text',
    chat_id: null,
    routed_to: null,
    agent_name: null,
    routing_confidence: null,
    routing_reason: null,
    ...overrides
  };
}

function createMockDeps(overrides: Partial<ChatSessionDeps> = {}): ChatSessionDeps {
  return {
    getCurrentUser: vi.fn().mockResolvedValue(null),
    getAuthorizeInfo: vi.fn().mockResolvedValue({ authorize_url: null, state: 's', dev_bypass: true }),
    devLogin: vi.fn().mockResolvedValue(alice),
    importGuestChats: vi.fn().mockResolvedValue({}),
    logout: vi.fn().mockResolvedValue(undefined),
    listChats: vi.fn().mockResolvedValue([]),
    getChat: vi.fn().mockResolvedValue(detailOne),
    updateChat: vi.fn().mockImplementation(async (id, patch) => ({
      ...savedOne,
      id,
      is_pinned: patch.is_pinned ?? savedOne.is_pinned
    })),
    sendMessage: vi.fn().mockResolvedValue(makeReply()),
    redirectTo: vi.fn(),
    clearLegacyToken: vi.fn(),
    ...overrides
  };
}

describe('chat session', () => {
  it('stays in guest mode when unauthenticated and keeps guest turns stateless', async () => {
    const deps = createMockDeps({
      sendMessage: vi.fn().mockResolvedValue(makeReply({ chat_id: 'ignored-legacy-id' }))
    });
    const session = createChatSession(deps);
    await session.init();

    expect(get(session.auth)).toEqual({ status: 'guest', user: null, busy: false, error: null });
    session.conversation.setDraft('Hello guest');
    await session.conversation.send('localhost');

    expect(get(session.summaries)[0]).toMatchObject({ title: 'Hello guest', saved: false });
    expect(get(session.conversation).chatId).toBeNull();
    expect(deps.listChats).not.toHaveBeenCalled();
  });

  it('signs in with dev bypass, saves new and follow-up turns, loads saved chats, pins, and signs out', async () => {
    const sendMessage = vi.fn()
      .mockResolvedValueOnce(makeReply({ chat_id: 'chat-new', response: 'Saved reply', agent_name: 'OSU Expert', routed_to: 'osu-expert' }))
      .mockResolvedValueOnce(makeReply({ chat_id: 'chat-new', response: 'Follow-up reply' }));
    const listChats = vi.fn()
      .mockResolvedValueOnce([savedOne])
      .mockResolvedValueOnce([
        { ...savedOne, id: 'chat-new', title: 'New saved question', updated_at: 300 },
        savedOne
      ])
      .mockResolvedValueOnce([
        { ...savedOne, id: 'chat-new', title: 'New saved question', updated_at: 301 },
        savedOne
      ]);
    const deps = createMockDeps({ sendMessage, listChats });
    const session = createChatSession(deps);

    await session.init();
    await session.signIn();

    expect(deps.devLogin).toHaveBeenCalledTimes(1);
    expect(get(session.auth)).toMatchObject({ status: 'authenticated', user: alice });
    expect(get(session.summaries)).toEqual([
      { id: 'chat-1', title: 'OSU housing', pinned: false, saved: true }
    ]);
    expect(get(session.selected)).toBeNull();

    session.conversation.setDraft('New saved question');
    await session.conversation.send('localhost');

    expect(sendMessage.mock.calls[0][0]).not.toHaveProperty('chat_id');
    expect(get(session.selected)).toBe('chat-new');
    expect(get(session.summaries).map((s) => s.id)).toEqual(['chat-new', 'chat-1']);

    session.conversation.setDraft('Follow up');
    await session.conversation.send('localhost');
    expect(sendMessage.mock.calls[1][0]).toMatchObject({ chat_id: 'chat-new', history: [] });

    session.select('chat-1');
    await vi.waitFor(() => expect(get(session.conversation).loading).toBe(false));
    expect(deps.getChat).toHaveBeenCalledWith('chat-1');
    expect(get(session.conversation).messages).toHaveLength(2);
    expect(get(session.conversation).messages[1].routing?.agent_name).toBe('OSU Expert');

    await session.togglePin('chat-1');
    expect(deps.updateChat).toHaveBeenCalledWith('chat-1', { is_pinned: true });
    expect(get(session.summaries)[0]).toMatchObject({ id: 'chat-1', pinned: true });

    await session.signOut();
    expect(deps.logout).toHaveBeenCalledTimes(1);
    expect(deps.clearLegacyToken).toHaveBeenCalledTimes(1);
    expect(get(session.auth)).toEqual({ status: 'guest', user: null, busy: false, error: null });
    expect(get(session.summaries)).toHaveLength(1);
    expect(get(session.summaries)[0]).toMatchObject({ title: 'Untitled chat', saved: false });
    expect(get(session.conversation).messages).toEqual([]);
  });

  it('redirects to Microsoft authorize_url when configured and rejects unsafe URLs', async () => {
    const redirectTo = vi.fn();
    const ssoSession = createChatSession(createMockDeps({
      getAuthorizeInfo: vi.fn().mockResolvedValue({
        authorize_url: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?state=abc',
        state: 'abc',
        dev_bypass: false
      }),
      redirectTo
    }));
    await ssoSession.init();
    await ssoSession.signIn();
    expect(redirectTo).toHaveBeenCalledWith('https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?state=abc');

    const unsafeSession = createChatSession(createMockDeps({
      getAuthorizeInfo: vi.fn().mockResolvedValue({
        authorize_url: 'javascript:alert(1)',
        state: 'abc',
        dev_bypass: false
      }),
      redirectTo
    }));
    await unsafeSession.init();
    await unsafeSession.signIn();
    expect(get(unsafeSession.auth).error).toContain('invalid sign-in URL');
  });

  it('drops back to guest mode when saved-chat API returns 401', async () => {
    const deps = createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValue([savedOne]),
      getChat: vi.fn().mockRejectedValue(new ApiError('Sign in', 401))
    });
    const session = createChatSession(deps);
    await session.init();

    session.select('chat-1');
    await vi.waitFor(() => expect(get(session.auth).status).toBe('guest'));
    expect(get(session.auth).error).toContain('session expired');
    expect(get(session.summaries)[0].saved).toBe(false);
  });

  it('sends guest turns with credentials omit even when /auth/me fails', async () => {
    const sendMessage = vi.fn().mockResolvedValue(makeReply({ chat_id: null }));
    const deps = createMockDeps({
      getCurrentUser: vi.fn().mockRejectedValue(new ApiError('Backend unavailable', 503)),
      sendMessage
    });
    const session = createChatSession(deps);
    await session.init();

    expect(get(session.auth).status).toBe('guest');
    session.conversation.setDraft('Guest after /auth/me failure');
    await session.conversation.send('localhost');

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][2]).toBe('omit');
    expect(get(session.conversation).chatId).toBeNull();
  });

  it('reloads saved chat and keeps draft for retry when follow-up returns 409', async () => {
    const updatedDetail: SavedChatDetail = {
      ...detailOne,
      messages: [
        ...detailOne.messages,
        {
          id: 'm-3',
          role: 'user',
          content: 'From another tab',
          routed_to: null,
          agent_name: null,
          routing: null,
          created_at: 1002
        },
        {
          id: 'm-4',
          role: 'assistant',
          content: 'Other tab answer',
          routed_to: null,
          agent_name: null,
          routing: null,
          created_at: 1003
        }
      ]
    };
    const getChat = vi.fn()
      .mockResolvedValueOnce(detailOne)
      .mockResolvedValueOnce(updatedDetail);
    const sendMessage = vi.fn()
      .mockRejectedValueOnce(new ApiError('This conversation was updated elsewhere.', 409))
      .mockResolvedValueOnce(makeReply({ chat_id: 'chat-1', response: 'Retried reply' }));
    const deps = createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValue([savedOne]),
      getChat,
      sendMessage
    });
    const session = createChatSession(deps);
    await session.init();

    session.select('chat-1');
    await vi.waitFor(() => expect(get(session.conversation).messages).toHaveLength(2));

    session.conversation.setDraft('My overlapping turn');
    await session.conversation.send('localhost');

    expect(getChat).toHaveBeenCalledTimes(2);
    expect(get(session.conversation).messages).toHaveLength(4);
    expect(get(session.conversation).messages[3].content).toBe('Other tab answer');
    expect(get(session.conversation).draft).toBe('My overlapping turn');
    expect(get(session.conversation).error).toContain('updated elsewhere');

    await session.conversation.send('localhost');
    expect(get(session.conversation).messages).toHaveLength(6);
    expect(get(session.conversation).error).toBeNull();
  });
});
