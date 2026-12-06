import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deleteChat,
  devLogin,
  getAuthorizeInfo,
  getChat,
  getCurrentUser,
  listChats,
  logout,
  sendMessage,
  updateChat,
  type ChrisRequest,
  type SavedChatDetail,
  type SavedChatSummary,
  type UserProfile
} from './api';

const payload: ChrisRequest = { message: 'Hello', history: [], source_domain: 'localhost' };
const reply = { response: 'Hello!', chat_id: 'chat-test', routed_to: null, agent_name: null, routing_confidence: null, routing_reason: null };
const user: UserProfile = {
  id: 'benny',
  email: 'benny.beaver@oregonstate.edu',
  display_name: 'Benny Beaver',
  role: 'student',
  trust_tier: 'authenticated',
  elevated_until: null
};
const chatSummary: SavedChatSummary = {
  id: 'chat-1',
  title: 'Hello',
  agent_id: 'osu-expert',
  source_domain: 'localhost',
  is_pinned: false,
  created_at: 100,
  updated_at: 200
};
const chatDetail: SavedChatDetail = {
  ...chatSummary,
  messages: [
    {
      id: 'm1',
      role: 'user',
      content: 'Hello',
      routed_to: null,
      agent_name: null,
      routing: null,
      created_at: 1000
    },
    {
      id: 'm2',
      role: 'assistant',
      content: 'Hi there!',
      routed_to: 'osu-expert',
      agent_name: 'OSU Expert',
      routing: {
        status: 'selected',
        agent: { id: 'osu-expert', name: 'OSU Expert', description: 'OSU help' },
        confidence: 0.9,
        reason: null
      },
      created_at: 1001
    }
  ]
};
afterEach(() => { vi.unstubAllGlobals(); });

function rejectOnAbort(signal: AbortSignal, reason: () => unknown): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(reason());
    else signal.addEventListener('abort', () => reject(reason()), { once: true });
  });
}

describe('v2 API contract', () => {
  it.each(['response headers', 'response body'])('times out a stalled message at %s with a caller signal', async (stage) => {
    const deadline = new AbortController();
    const caller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const response = new Response();
    const readBody = vi.spyOn(response, 'json');
    const fetch = vi.fn(async (_path: string, { signal }: { signal: AbortSignal }) => {
      if (stage === 'response headers') return rejectOnAbort(signal, () => signal.reason);
      readBody.mockImplementation(() => rejectOnAbort(signal, () => new DOMException('Aborted', 'AbortError')));
      return response;
    });
    vi.stubGlobal('fetch', fetch);
    const result = sendMessage(payload, caller.signal);
    const rejection = expect(result).rejects.toMatchObject({ name: 'TimeoutError', message: expect.stringContaining('timed out') });
    expect(timeout).toHaveBeenCalledWith(90_000);
    expect(fetch.mock.calls[0][1].signal).not.toBe(caller.signal);
    if (stage === 'response body') await vi.waitFor(() => expect(readBody).toHaveBeenCalled());
    deadline.abort(new DOMException('Deadline exceeded', 'TimeoutError'));
    await rejection;
    expect(caller.signal.aborted).toBe(false);
  });

  it('preserves caller cancellation before the message deadline', async () => {
    const deadline = new AbortController();
    const caller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.stubGlobal('fetch', vi.fn((_path: string, { signal }: { signal: AbortSignal }) =>
      rejectOnAbort(signal, () => signal.reason)));
    const rejection = expect(sendMessage(payload, caller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    caller.abort();
    await rejection;
    expect(deadline.signal.aborted).toBe(false);
  });

  it('sends only the v2 payload without legacy auth or empty chat IDs', async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json(reply)));
    vi.stubGlobal('fetch', fetch);
    expect(await sendMessage(payload)).toEqual(reply);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('/chat/message');
    expect(init.credentials).toBe('same-origin');
    expect(JSON.parse(init.body)).toEqual(payload);
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init.body).not.toContain('user_id');
    expect(init.body).not.toContain('chat_id');

    await sendMessage(payload, undefined, 'omit');
    expect(fetch.mock.calls[1][1].credentials).toBe('omit');
  });

  it.each([400, 403, 409, 422, 500, 503, 502])('handles HTTP %s without echoing the response body', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('private server details', { status })));
    await expect(sendMessage(payload)).rejects.toMatchObject({ status });
    await expect(sendMessage(payload)).rejects.not.toThrow('private server details');
  });

  it.each([{}, { ...reply, chat_id: 7 }, { ...reply, response: '' }, { ...reply, routed_to: [] }])('rejects malformed message responses', async (data) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(data)));
    await expect(sendMessage(payload)).rejects.toThrow('invalid response');
  });

  it('handles non-JSON and network failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>proxy error</html>')));
    await expect(sendMessage(payload)).rejects.toThrow('invalid response');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network failed')));
    await expect(sendMessage(payload)).rejects.toThrow('Chris is temporarily unavailable');
  });

  it('checks current user and returns null on 401', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(user))
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    expect(await getCurrentUser()).toEqual(user);
    expect(await getCurrentUser()).toBeNull();
  });

  it('fetches authorize config, dev login, and logout', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ authorize_url: null, state: 's', dev_bypass: true }))
      .mockResolvedValueOnce(Response.json({ access_token: 'tok', token_type: 'bearer', expires_in: 60, user }))
      .mockResolvedValueOnce(Response.json({ status: 'ok' }));
    vi.stubGlobal('fetch', fetch);
    expect(await getAuthorizeInfo()).toEqual({ authorize_url: null, state: 's', dev_bypass: true });
    expect(await devLogin()).toEqual(user);
    await logout();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/auth/authorize', '/auth/dev/login', '/auth/logout']);
  });

  it('lists, loads, and updates saved chats', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json([chatSummary]))
      .mockResolvedValueOnce(Response.json(chatDetail))
      .mockResolvedValueOnce(Response.json({ ...chatSummary, is_pinned: true }));
    vi.stubGlobal('fetch', fetch);
    expect(await listChats()).toEqual([chatSummary]);
    expect(await getChat('chat-1')).toEqual(chatDetail);
    expect(await updateChat('chat-1', { is_pinned: true })).toEqual({ ...chatSummary, is_pinned: true });
    expect(fetch.mock.calls.map(([url, init]) => [url, init.method ?? 'GET'])).toEqual([
      ['/chat/chats', 'GET'],
      ['/chat/chats/chat-1', 'GET'],
      ['/chat/chats/chat-1', 'PATCH']
    ]);
  });

  it('deletes an encoded chat ID with the same-origin session and accepts an empty response', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json(chatSummary));
    vi.stubGlobal('fetch', fetch);

    await expect(deleteChat('chat/id')).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith('/chat/chats/chat%2Fid', expect.objectContaining({
      method: 'DELETE', credentials: 'same-origin'
    }));
    expect(fetch.mock.calls[0][1].body).toBeUndefined();
    await expect(deleteChat('chat-1')).rejects.toThrow('invalid chat deletion response');
  });
});
