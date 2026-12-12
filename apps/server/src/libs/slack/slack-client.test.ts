import { afterEach, describe, expect, it, vi } from 'vitest';
import { SlackClient, SlackError } from './slack-client.js';

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => vi.unstubAllGlobals());

describe('SlackClient', () => {
  it('finds a user by email and posts to them as the channel, with the bot token', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(answer({ ok: true, user: { id: 'U123' } }))
      .mockResolvedValueOnce(answer({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new SlackClient('xoxb-test');

    expect(await client.lookupUserByEmail('member@example.com')).toBe('U123');
    await client.postMessage('U123', 'hello');

    const [lookup, post] = fetchMock.mock.calls as Array<[string, RequestInit]>;
    expect(lookup[0]).toBe('https://slack.com/api/users.lookupByEmail');
    expect(String(lookup[1].body)).toBe('email=member%40example.com');
    expect(post[0]).toBe('https://slack.com/api/chat.postMessage');
    expect(String(post[1].body)).toBe('channel=U123&text=hello');
    expect(post[1].headers).toEqual({ Authorization: 'Bearer xoxb-test' });
  });

  it('answers null for an email Slack does not know', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer({ ok: false, error: 'users_not_found' })));
    expect(await new SlackClient('xoxb-test').lookupUserByEmail('nobody@example.com')).toBeNull();
  });

  it.each([
    ['a revoked token', answer({ ok: false, error: 'token_revoked' }), { code: 'token_revoked', transient: false }],
    ['a rate limit in the body', answer({ ok: false, error: 'ratelimited' }), { code: 'ratelimited', transient: true }],
    ['an HTTP rate limit', answer({}, 429), { code: 'http_429', transient: true }],
    ['a server error', answer({}, 503), { code: 'http_503', transient: true }],
    ['an error code that is not a Slack code', answer({ ok: false, error: '<b>x</b>' }), { code: 'http_200' }],
  ])('classes %s', async (_name, response, expected) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const error = await new SlackClient('xoxb-test').postMessage('U123', 'hello').catch((caught) => caught);
    expect(error).toBeInstanceOf(SlackError);
    expect(error).toMatchObject(expected);
  });
});
