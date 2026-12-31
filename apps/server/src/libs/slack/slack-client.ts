// Slack Web API over native fetch (house pattern, see libs/github/github-client.ts).
// Slack answers most failures with HTTP 200 and `ok: false`, so errors are classed by the `error` code.

const TIMEOUT_MS = 10_000;
const TRANSIENT_CODES = new Set([
  'ratelimited',
  'internal_error',
  'fatal_error',
  'service_unavailable',
  'request_timeout',
]);

/** Thrown for an answer from Slack; a request that got no readable answer throws fetch's own error and is transient. */
export class SlackError extends Error {
  constructor(
    /** Slack's error code, or `http_<status>`. */
    readonly code: string,
    readonly transient: boolean,
  ) {
    super(`Slack API error: ${code}`);
  }
}

export class SlackClient {
  constructor(private readonly token: string) {}

  /** Needs the `users:read.email` scope. Null when Slack has no user with that email. */
  async lookupUserByEmail(email: string): Promise<string | null> {
    try {
      const body = await this.call('users.lookupByEmail', { email });
      const id = (body.user as { id?: unknown } | undefined)?.id;
      return typeof id === 'string' ? id : null;
    } catch (error) {
      if (error instanceof SlackError && error.code === 'users_not_found') return null;
      throw error;
    }
  }

  /** A user id as the channel opens the direct conversation; `chat:write` is enough. The app must be in a channel it posts to. */
  async postMessage(channel: string, text: string): Promise<void> {
    await this.call('chat.postMessage', { channel, text });
  }

  private async call(method: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}` },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 429 || response.status >= 500) throw new SlackError(`http_${response.status}`, true);
    const body = (await response.json()) as Record<string, unknown> | null;
    if (body?.ok === true) return body;
    const code =
      typeof body?.error === 'string' && /^[a-z_]{1,64}$/.test(body.error) ? body.error : `http_${response.status}`;
    throw new SlackError(code, TRANSIENT_CODES.has(code));
  }
}
