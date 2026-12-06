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
      title: patch.title ?? savedOne.title,
      is_pinned: patch.is_pinned ?? savedOne.is_pinned
    })),
    deleteChat: vi.fn().mockResolvedValue(undefined),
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

  it('validates and saves guest titles in memory without touching the API', async () => {
    const deps = createMockDeps();
    const session = createChatSession(deps);
    await session.init();
    session.conversation.setDraft('Guest question');
    await session.conversation.send('localhost');
    const id = get(session.selected);
    await session.togglePin(id);

    await expect(session.renameChat(id, ' \t ')).rejects.toThrow('Enter a chat title.');
    await expect(session.renameChat(id, 'A\0B')).rejects.toThrow('null characters');
    await expect(session.renameChat(id, '🍊'.repeat(256))).rejects.toThrow('255 characters');
    const longTitle = '🍊'.repeat(255);
    await session.renameChat(id, `  ${longTitle}  `);
    expect(get(session.summaries)[0]).toMatchObject({ id, title: longTitle, pinned: true });
    session.conversation.setDraft('Follow-up');
    await session.conversation.send('localhost');
    expect(get(session.summaries)[0].title).toBe(longTitle);
    expect(deps.updateChat).not.toHaveBeenCalled();
  });

  it('removes a guest chat with a pending reply and keeps the current draft', async () => {
    const reply = Promise.withResolvers<ChrisResponse>();
    const sendMessage = vi.fn().mockResolvedValueOnce(makeReply()).mockReturnValueOnce(reply.promise);
    const deps = createMockDeps({ sendMessage });
    const session = createChatSession(deps);
    await session.init();
    session.conversation.setDraft('Guest chat');
    await session.conversation.send('localhost');
    const id = get(session.selected);
    session.conversation.setDraft('Guest follow-up');
    const sending = session.conversation.send('localhost');
    session.newChat();
    session.conversation.setDraft('Keep this draft');
    const activeId = get(session.selected);

    expect(get(session.guestTransfer)).toMatchObject({ count: 1, pendingReply: true });
    await expect(session.deleteChat(id)).resolves.toBe(true);
    expect(sendMessage.mock.calls[1][1].aborted).toBe(true);
    reply.resolve(makeReply());
    await sending;

    expect(get(session.guestTransfer)).toMatchObject({ count: 0, pendingReply: false });
    expect(get(session.summaries)).toEqual([]);
    expect(get(session.selected)).toBe(activeId);
    expect(get(session.conversation)).toMatchObject({ draft: 'Keep this draft', messages: [] });
    expect(deps.deleteChat).not.toHaveBeenCalled();
  });

  it('drops a deleted saved chat even when an earlier detail and list request finish later', async () => {
    const detail = Promise.withResolvers<SavedChatDetail>();
    const list = Promise.withResolvers<SavedChatSummary[]>();
    const deps = createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValueOnce([savedOne]).mockReturnValueOnce(list.promise),
      getChat: vi.fn().mockReturnValue(detail.promise),
      sendMessage: vi.fn().mockResolvedValue(makeReply({ chat_id: 'another-chat' }))
    });
    const session = createChatSession(deps);
    await session.init();
    session.select(savedOne.id);
    session.newChat();
    session.conversation.setDraft('Keep this conversation');
    const sending = session.conversation.send('localhost');
    await vi.waitFor(() => expect(deps.listChats).toHaveBeenCalledTimes(2));

    await expect(session.deleteChat(savedOne.id)).resolves.toBe(true);
    detail.resolve(detailOne);
    list.resolve([savedOne]);
    await sending;

    expect(get(session.summaries).map(({ id }) => id)).toEqual(['another-chat']);
    expect(get(session.selected)).toBe('another-chat');
    expect(get(session.conversation).messages.map(({ content }) => content)).toEqual(['Keep this conversation', 'Reply text']);
  });

  it('blocks duplicate deletes and sends to a saved chat being deleted', async () => {
    const deletion = Promise.withResolvers<void>();
    const sendMessage = vi.fn().mockResolvedValue(makeReply({ chat_id: savedOne.id }));
    const deleteChat = vi.fn().mockReturnValue(deletion.promise);
    const session = createChatSession(createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValue([savedOne]),
      sendMessage,
      deleteChat
    }));
    await session.init();
    session.select(savedOne.id);
    await vi.waitFor(() => expect(get(session.conversation).messages).toHaveLength(2));

    const deleting = session.deleteChat(savedOne.id);
    expect(get(session.deletingChat)).toBe(savedOne.id);
    expect(get(session.summaries)[0].id).toBe(savedOne.id);
    await expect(session.deleteChat(savedOne.id)).resolves.toBe(false);
    session.conversation.setDraft('Blocked while deleting');
    await session.conversation.send('localhost');
    expect(sendMessage).not.toHaveBeenCalled();
    expect(deleteChat).toHaveBeenCalledTimes(1);

    deletion.resolve();
    await expect(deleting).resolves.toBe(true);
    expect(get(session.selected)).not.toBe(savedOne.id);
    expect(get(session.deletingChat)).toBeNull();
    expect(get(session.conversation)).toMatchObject({ draft: '', messages: [] });
  });

  it('ignores a saved reply that arrives after the chat is deleted', async () => {
    const reply = Promise.withResolvers<ChrisResponse>();
    const sendMessage = vi.fn().mockReturnValue(reply.promise);
    const deps = createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValue([savedOne]),
      sendMessage
    });
    const session = createChatSession(deps);
    await session.init();
    session.select(savedOne.id);
    await vi.waitFor(() => expect(get(session.conversation).messages).toHaveLength(2));
    session.conversation.setDraft('Pending follow-up');
    const sending = session.conversation.send('localhost');

    await expect(session.deleteChat(savedOne.id)).resolves.toBe(true);
    expect(sendMessage.mock.calls[0][1].aborted).toBe(true);
    reply.resolve(makeReply({ chat_id: savedOne.id }));
    await sending;

    expect(get(session.summaries)).toEqual([]);
    expect(get(session.conversation)).toMatchObject({ chatId: null, messages: [], pending: null });
    expect(deps.listChats).toHaveBeenCalledTimes(1);
  });

  it.each([401, 404])('handles HTTP %s while deleting a saved chat', async (status) => {
    const session = createChatSession(createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValue([savedOne]),
      deleteChat: vi.fn().mockRejectedValue(new ApiError('Chat unavailable', status))
    }));
    await session.init();

    await expect(session.deleteChat(savedOne.id)).resolves.toBe(status === 404);
    expect(get(session.summaries)).toEqual([]);
    expect(get(session.auth).status).toBe(status === 401 ? 'guest' : 'authenticated');
    expect(get(session.deletingChat)).toBeNull();
  });

  it('keeps the renamed title when an overlapping pin and an older detail read finish', async () => {
    const detail = Promise.withResolvers<SavedChatDetail>();
    const pin = Promise.withResolvers<SavedChatSummary>();
    const deps = createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValue([savedOne]),
      getChat: vi.fn().mockReturnValue(detail.promise),
      updateChat: vi.fn().mockReturnValueOnce(pin.promise)
        .mockResolvedValueOnce({ ...savedOne, title: 'Housing options' })
    });
    const session = createChatSession(deps);
    await session.init();
    session.select(savedOne.id);
    const pinning = session.togglePin(savedOne.id);

    await session.renameChat(savedOne.id, '  Housing   options  ');
    expect(deps.updateChat).toHaveBeenNthCalledWith(2, savedOne.id, { title: 'Housing options' });
    expect(get(session.summaries)[0]).toMatchObject({ title: 'Housing options', pinned: false });
    pin.resolve({ ...savedOne, is_pinned: true });
    await pinning;
    detail.resolve(detailOne);
    await vi.waitFor(() => expect(get(session.conversation).messages).toHaveLength(2));

    expect(get(session.summaries)[0]).toMatchObject({ title: 'Housing options', pinned: true });
  });

  it('keeps the renamed title when an older list read finishes', async () => {
    const staleList = Promise.withResolvers<SavedChatSummary[]>();
    const deps = createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValueOnce([savedOne]).mockReturnValueOnce(staleList.promise),
      sendMessage: vi.fn().mockResolvedValue(makeReply({ chat_id: 'another-chat' }))
    });
    const session = createChatSession(deps);
    await session.init();
    session.conversation.setDraft('Different conversation');
    const sending = session.conversation.send('localhost');
    await vi.waitFor(() => expect(deps.listChats).toHaveBeenCalledTimes(2));

    await session.renameChat(savedOne.id, 'Housing options');
    staleList.resolve([savedOne]);
    await sending;

    expect(get(session.selected)).toBe('another-chat');
    expect(get(session.summaries)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: savedOne.id, title: 'Housing options' }),
      expect.objectContaining({ id: 'another-chat', title: 'Different conversation' })
    ]));
  });

  it('uses the expired-session flow when a saved rename is unauthorized', async () => {
    const deps = createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValue([savedOne]),
      updateChat: vi.fn().mockRejectedValue(new ApiError('Sign in again.', 401))
    });
    const session = createChatSession(deps);
    await session.init();

    await session.renameChat(savedOne.id, 'Housing options');

    expect(get(session.auth)).toMatchObject({ status: 'guest', error: expect.stringContaining('session expired') });
    expect(get(session.summaries)).toEqual([]);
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
      { id: 'chat-1', title: 'OSU housing', pinned: false, saved: true, status: 'idle' }
    ]);
    expect(get(session.summaries).some(({ id }) => id === get(session.selected))).toBe(false);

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
    expect(get(session.summaries)).toEqual([]);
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

  it('unlocks guest controls when returning from Microsoft sign-in without any chats', async () => {
    const deps = createMockDeps({
      getAuthorizeInfo: vi.fn().mockResolvedValue({
        authorize_url: 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?state=abc',
        state: 'abc',
        dev_bypass: false
      })
    });
    const session = createChatSession(deps);
    await session.init();
    expect(get(session.summaries)).toEqual([]);

    await session.signIn();
    expect(deps.redirectTo).toHaveBeenCalledTimes(1);
    expect(get(session.auth)).toMatchObject({ status: 'guest', busy: true });

    session.resumeAfterRedirect();
    await vi.waitFor(() => expect(get(session.auth)).toMatchObject({ status: 'guest', busy: false }));
    expect(deps.getCurrentUser).toHaveBeenCalledTimes(2);

    await session.signIn();
    expect(deps.redirectTo).toHaveBeenCalledTimes(2);
    session.resumeAfterRedirect();
    await vi.waitFor(() => expect(get(session.auth).busy).toBe(false));

    session.conversation.setDraft('Unsent draft');
    session.newChat();
    expect(get(session.conversation).draft).toBe('');
    session.conversation.setDraft('A new guest question');
    await session.conversation.send('localhost');
    expect(deps.sendMessage).toHaveBeenCalledTimes(1);
    expect(get(session.conversation).messages).toHaveLength(2);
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
    expect(get(session.summaries)).toEqual([]);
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

  it('promotes two signed-in chats independently and ignores stale list responses', async () => {
    const first = Promise.withResolvers<ChrisResponse>();
    const second = Promise.withResolvers<ChrisResponse>();
    const staleList = Promise.withResolvers<SavedChatSummary[]>();
    const savedFirst = { ...savedOne, id: 'saved-first', title: 'First question' };
    const savedSecond = { ...savedOne, id: 'saved-second', title: 'Second question' };
    const listChats = vi.fn()
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(staleList.promise)
      .mockResolvedValueOnce([savedFirst, savedSecond]);
    const deps = createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats,
      sendMessage: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    });
    const session = createChatSession(deps);
    await session.init();
    session.conversation.setDraft('First question');
    expect(get(session.summaries)).toEqual([]);
    const sendingFirst = session.conversation.send('localhost');
    const firstId = get(session.selected);
    expect(get(session.summaries)[0]).toMatchObject({ id: firstId, saved: false, status: 'thinking' });

    session.newChat();
    session.conversation.setDraft('Second question');
    const sendingSecond = session.conversation.send('localhost');
    const secondId = get(session.selected);
    expect(get(session.summaries).map(({ status }) => status)).toEqual(['thinking', 'thinking']);

    // The second reply finishes first while the first conversation is open again.
    session.select(firstId);
    second.resolve(makeReply({ chat_id: savedSecond.id, response: 'Second answer' }));
    await vi.waitFor(() => expect(listChats).toHaveBeenCalledTimes(2));
    expect(get(session.selected)).toBe(firstId);
    expect(get(session.summaries)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: savedSecond.id, status: 'unread', saved: true }),
      expect.objectContaining({ id: firstId, status: 'thinking' })
    ]));
    expect(get(session.summaries).some(({ id }) => id === secondId)).toBe(false);

    first.resolve(makeReply({ chat_id: savedFirst.id, response: 'First answer' }));
    await sendingFirst;
    staleList.resolve([savedSecond]);
    await sendingSecond;
    expect(get(session.selected)).toBe(savedFirst.id);
    expect(get(session.summaries).map(({ id, status }) => [id, status])).toEqual([
      [savedSecond.id, 'unread'], [savedFirst.id, 'idle']
    ]);
    session.select(savedSecond.id);
    expect(get(session.conversation).messages.map(({ content }) => content)).toEqual(['Second question', 'Second answer']);
    expect(get(session.summaries).every(({ status }) => status === 'idle')).toBe(true);
    expect(deps.getChat).not.toHaveBeenCalled();
  });

  it('keeps a failed first send selectable for retry and clears a late reply on sign-out', async () => {
    const first = Promise.withResolvers<ChrisResponse>();
    const retry = Promise.withResolvers<ChrisResponse>();
    const next = Promise.withResolvers<ChrisResponse>();
    const saved = { ...savedOne, title: 'Try this' };
    const session = createChatSession(createMockDeps({
      getCurrentUser: vi.fn().mockResolvedValue(alice),
      listChats: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([saved]),
      sendMessage: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise).mockReturnValueOnce(next.promise)
    }));
    await session.init();
    session.conversation.setDraft('Try this');
    const sendingFirst = session.conversation.send('localhost');
    const id = get(session.selected);
    session.newChat();
    first.reject(new ApiError('Temporarily unavailable', 503));
    await sendingFirst;
    expect(get(session.summaries)[0]).toMatchObject({ id, status: 'idle', saved: false });
    session.select(id);
    expect(get(session.conversation)).toMatchObject({ draft: 'Try this', error: 'Temporarily unavailable' });

    const sendingRetry = session.conversation.send('localhost');
    expect(get(session.summaries)[0]).toMatchObject({ id, status: 'thinking' });
    retry.resolve(makeReply({ chat_id: saved.id }));
    await sendingRetry;
    expect(get(session.summaries)).toEqual([{ id: saved.id, title: 'Try this', pinned: false, saved: true, status: 'idle' }]);

    session.conversation.setDraft('Follow up');
    const sendingNext = session.conversation.send('localhost');
    expect(get(session.summaries)[0].status).toBe('thinking');
    await session.signOut();
    next.resolve(makeReply({ chat_id: saved.id }));
    await sendingNext;
    expect(get(session.summaries)).toEqual([]);
    expect(get(session.conversation).messages).toEqual([]);
  });
});
