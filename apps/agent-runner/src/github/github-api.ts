/** Server errors, rate limits and network failures retry in process, honouring Retry-After (capped). */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type AssignedRepository,
  defaultRetryDelay,
  type RetryDelay,
  RunFailureCode,
  type RunnerFailureCode,
  RunnerStartupProblemCode,
} from '@coredoc/core/agent-runner';
import { GITHUB_ATTEMPTS, TurnFailure } from '../turn-failure.js';
import type { StartupProblem } from '../runner.js';

export interface ExistingPull {
  number: number;
  open: boolean;
  url: string;
  /** The commit its checks ran on. */
  head: string | null;
}

export interface CheckRun {
  id: number;
  name: string;
  /** `completed`, or still queued or running. */
  status: string;
  conclusion: string | null;
  html_url: string | null;
}

interface GithubUser {
  login?: string;
}

export interface PullReview {
  user: GithubUser | null;
  state: string;
  body: string | null;
  submitted_at?: string;
}

export interface PullReviewComment {
  id: number;
  user: GithubUser | null;
  path: string;
  line: number | null;
  body: string;
  in_reply_to_id?: number;
  created_at: string;
}

export interface IssueComment {
  user: GithubUser | null;
  body: string | null;
  created_at: string;
}

/** `ambiguous`: look the pull request up before retrying. */
export type CreateResult = { kind: 'created'; number: number } | { kind: 'no_commits' } | { kind: 'ambiguous' };

/** What a request needs of a repository: a read of one the run did not clone has no more. */
export type RepositoryRef = Pick<AssignedRepository, 'key' | 'github'>;

/** A pull request as the list of a repository's pull requests gives it. */
export interface ListedPull {
  number: number;
  title: string;
  body: string | null;
  open: boolean;
  draft: boolean;
  merged: boolean;
  base: string;
  head: string;
  /** The head commit. */
  sha: string;
  labels: string[];
  updatedAt: string;
}

const label = (repository: RepositoryRef) => `${repository.github.owner}/${repository.github.name}`;

export const GITHUB_API_VERSION = '2022-11-28';

/** The start-up check reads at most this many repositories the bot can see. */
const BOT_CHECK_PAGE_SIZE = 100;
const BOT_CHECK_MAX_PAGES = 10;
const FEEDBACK_PAGE_SIZE = 100;
const FEEDBACK_MAX_PAGES = 5;

export interface Listed<T> {
  items: T[];
  /** Older items GitHub listed beyond the pages read. */
  skipped: number;
}

export interface GithubApiOptions {
  token: string;
  fetchImpl?: typeof fetch;
  retryDelay?: RetryDelay;
}

type Attempt = { kind: 'ok'; response: Response } | { kind: 'retry'; reason: string; retryAfterMs: number | null };

function retryAfter(response: Response): number | null {
  const value = response.headers.get('retry-after');
  if (value === null) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

export class GithubApi {
  private readonly fetchImpl: typeof fetch;
  private readonly retryDelay: RetryDelay;

  constructor(private readonly options: GithubApiOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.retryDelay = options.retryDelay ?? defaultRetryDelay;
  }

  /** Catches a misconfigured bot account; it is not a control against a compromised agent. */
  async checkBotPermissions(repository: AssignedRepository): Promise<void> {
    const { owner, name } = repository.github;
    const label = `${owner}/${name}`;
    const response = await this.get(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, repository);
    if (response.status >= 300 && response.status < 400) {
      throw new TurnFailure(
        RunFailureCode.RepositoryNotEligible,
        `GitHub reports that ${label} moved; update its remote.`,
      );
    }
    if (!response.ok) {
      throw new TurnFailure(
        RunFailureCode.RepositoryNotEligible,
        `${label} is not readable with the bot's token (GitHub answered ${response.status}).`,
      );
    }
    const body = (await response.json().catch(() => ({}))) as { permissions?: Record<string, unknown> };
    if (body.permissions?.admin === true || body.permissions?.maintain === true) {
      throw new TurnFailure(
        RunFailureCode.RepositoryNotEligible,
        `The bot account has admin or maintain permission on ${label}; agent runs need an account with the Write role only.`,
      );
    }
  }

  async defaultBranch(repository: AssignedRepository, failure: RunnerFailureCode): Promise<string> {
    const response = await this.ok(await this.get(this.repoPath(repository), repository, failure), repository, failure);
    const body = (await response.json().catch(() => ({}))) as { default_branch?: unknown };
    if (typeof body.default_branch !== 'string' || !body.default_branch) {
      throw new TurnFailure(failure, `GitHub did not report the default branch of ${label(repository)}.`);
    }
    return body.default_branch;
  }

  async findPullByHead(
    repository: AssignedRepository,
    branch: string,
    failure: RunnerFailureCode,
  ): Promise<ExistingPull | null> {
    const query = new URLSearchParams({ head: `${repository.github.owner}:${branch}`, state: 'all', per_page: '30' });
    const response = await this.ok(
      await this.get(`${this.repoPath(repository)}/pulls?${query}`, repository, failure),
      repository,
      failure,
    );
    const pulls = (
      (await response.json().catch(() => [])) as Array<{
        number?: unknown;
        state?: unknown;
        html_url?: unknown;
        head?: { sha?: unknown };
      }>
    ).filter(
      (pull): pull is { number: number; state: string; html_url?: unknown; head?: { sha?: unknown } } =>
        typeof pull.number === 'number',
    );
    const pull = pulls.find((candidate) => candidate.state === 'open') ?? pulls[0];
    return pull
      ? {
          number: pull.number,
          open: pull.state === 'open',
          url: typeof pull.html_url === 'string' ? pull.html_url : '',
          head: typeof pull.head?.sha === 'string' ? pull.head.sha : null,
        }
      : null;
  }

  /**
   * The 100 most recently updated pull requests of a repository, in any state. Null when the bot's
   * token cannot read them: one unreadable repository does not end a search across many.
   */
  async listRecentPulls(repository: RepositoryRef): Promise<ListedPull[] | null> {
    const response = await this.get(
      `${this.repoPath(repository)}/pulls?state=all&sort=updated&direction=desc&per_page=100`,
      repository,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const pulls = (await response.json().catch(() => [])) as Array<{
      number?: unknown;
      title?: unknown;
      body?: unknown;
      state?: unknown;
      draft?: unknown;
      merged_at?: unknown;
      updated_at?: unknown;
      base?: { ref?: unknown };
      head?: { ref?: unknown; sha?: unknown };
      labels?: Array<{ name?: unknown }>;
    }>;
    if (!Array.isArray(pulls)) return null;
    return pulls.flatMap((pull) =>
      typeof pull.number === 'number' &&
      typeof pull.base?.ref === 'string' &&
      typeof pull.head?.ref === 'string' &&
      typeof pull.head.sha === 'string'
        ? [
            {
              number: pull.number,
              title: typeof pull.title === 'string' ? pull.title : '',
              body: typeof pull.body === 'string' ? pull.body : null,
              open: pull.state === 'open',
              draft: pull.draft === true,
              merged: typeof pull.merged_at === 'string',
              base: pull.base.ref,
              head: pull.head.ref,
              sha: pull.head.sha,
              labels: (pull.labels ?? []).flatMap(({ name }) => (typeof name === 'string' ? [name] : [])),
              updatedAt: typeof pull.updated_at === 'string' ? pull.updated_at : 'unknown',
            },
          ]
        : [],
    );
  }

  /** Whether a branch holds a commit. Null when the repository has no such branch, or no such commit. */
  async containsCommit(repository: RepositoryRef, branch: string, sha: string): Promise<boolean | null> {
    const response = await this.get(
      `${this.repoPath(repository)}/compare/${encodeURIComponent(branch)}...${encodeURIComponent(sha)}?per_page=1`,
      repository,
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = (await (await this.ok(response, repository, RunFailureCode.GithubError)).json().catch(() => ({}))) as {
      status?: unknown;
    };
    // The commit against the branch: `ahead` and `diverged` have commits the branch lacks.
    return body.status === 'identical' || body.status === 'behind';
  }

  /** The latest run of each check on a commit; the first 100. */
  async listCheckRuns(repository: AssignedRepository, sha: string): Promise<CheckRun[]> {
    const response = await this.ok(
      await this.get(
        `${this.repoPath(repository)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`,
        repository,
      ),
      repository,
      RunFailureCode.GithubError,
    );
    const body = (await response.json().catch(() => ({}))) as { check_runs?: CheckRun[] };
    return Array.isArray(body.check_runs) ? body.check_runs : [];
  }

  /**
   * The end of an Actions job's log, or null when it cannot be read: not an Actions job, no permission,
   * or its storage host is not reachable from here. GitHub answers with a redirect to that host, which is
   * asked without the bot's token.
   */
  async jobLogTail(repository: AssignedRepository, jobId: number, maxBytes: number): Promise<string | null> {
    try {
      const redirect = await this.get(`${this.repoPath(repository)}/actions/jobs/${jobId}/logs`, repository);
      await redirect.body?.cancel().catch(() => undefined);
      const location = redirect.headers.get('location');
      if (redirect.status !== 302 || !location) return null;
      const log = await this.fetchImpl(location, {
        headers: { range: `bytes=-${maxBytes}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      if (!log.ok || !log.body) return null;
      // A host that ignores the range sends the whole log: only its end is ever held.
      let tail = Buffer.alloc(0);
      for await (const chunk of log.body as unknown as AsyncIterable<Uint8Array>) {
        tail = Buffer.concat([tail, chunk]).subarray(-maxBytes);
      }
      return tail.toString('utf8');
    } catch {
      return null;
    }
  }

  async botLogin(repository: AssignedRepository): Promise<string> {
    const response = await this.ok(await this.get('/user', repository), repository, RunFailureCode.GithubError);
    const body = (await response.json().catch(() => ({}))) as { login?: unknown };
    return typeof body.login === 'string' ? body.login : '';
  }

  listReviews(repository: AssignedRepository, number: number): Promise<Listed<PullReview>> {
    return this.list(`${this.repoPath(repository)}/pulls/${number}/reviews`, repository);
  }

  listReviewComments(repository: AssignedRepository, number: number): Promise<Listed<PullReviewComment>> {
    return this.list(`${this.repoPath(repository)}/pulls/${number}/comments`, repository);
  }

  listIssueComments(repository: AssignedRepository, number: number): Promise<Listed<IssueComment>> {
    return this.list(`${this.repoPath(repository)}/issues/${number}/comments`, repository);
  }

  /** GitHub lists oldest first; past FEEDBACK_MAX_PAGES pages the newest are kept and the older ones counted. */
  private async list<T>(path: string, repository: AssignedRepository): Promise<Listed<T>> {
    const page = async (number: number) => {
      const response = await this.ok(
        await this.get(`${path}?per_page=${FEEDBACK_PAGE_SIZE}&page=${number}`, repository),
        repository,
        RunFailureCode.GithubError,
      );
      const last = /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(response.headers.get('link') ?? '');
      return { items: (await response.json().catch(() => [])) as T[], last: last ? Number(last[1]) : number };
    };
    const first = await page(1);
    const from = Math.max(1, first.last - FEEDBACK_MAX_PAGES + 1);
    const items = from === 1 ? [...first.items] : [];
    for (let number = Math.max(2, from); number <= first.last; number += 1) items.push(...(await page(number)).items);
    return { items, skipped: (from - 1) * FEEDBACK_PAGE_SIZE };
  }

  /** Never retried here: after an ambiguous answer the caller looks the pull request up by head first. */
  async createDraftPull(
    repository: AssignedRepository,
    pull: { title: string; body: string; head: string; base: string },
  ): Promise<CreateResult> {
    const result = await this.attempt(`${this.base(repository)}${this.repoPath(repository)}/pulls`, 'POST', {
      ...pull,
      draft: true,
    });
    if (result.kind === 'retry') return { kind: 'ambiguous' };
    const { response } = result;
    if (response.status === 201) {
      const body = (await response.json().catch(() => ({}))) as { number?: unknown };
      return typeof body.number === 'number' ? { kind: 'created', number: body.number } : { kind: 'ambiguous' };
    }
    if (response.status === 422) {
      const body = (await response.json().catch(() => ({}))) as { message?: unknown; errors?: unknown };
      return /no commits between/i.test(JSON.stringify(body)) ? { kind: 'no_commits' } : { kind: 'ambiguous' };
    }
    await this.ok(response, repository, RunFailureCode.DeliveryFailed);
    return { kind: 'ambiguous' };
  }

  /** A repeated update is harmless, so it retries. */
  async updatePull(
    repository: AssignedRepository,
    number: number,
    pull: { title: string; body: string },
  ): Promise<void> {
    await this.ok(
      await this.send(
        'PATCH',
        `${this.repoPath(repository)}/pulls/${number}`,
        repository,
        RunFailureCode.DeliveryFailed,
        pull,
      ),
      repository,
      RunFailureCode.DeliveryFailed,
    );
  }

  private repoPath(repository: RepositoryRef): string {
    return `/repos/${encodeURIComponent(repository.github.owner)}/${encodeURIComponent(repository.github.name)}`;
  }

  private base(repository: RepositoryRef): string {
    return repository.github.apiBaseUrl.replace(/\/+$/, '');
  }

  /** A redirect means the repository moved; any other refusal is permanent for this turn. */
  private async ok(response: Response, repository: RepositoryRef, failure: RunnerFailureCode): Promise<Response> {
    if (response.ok) return response;
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 300 && response.status < 400) {
      throw new TurnFailure(failure, `GitHub reports that ${label(repository)} moved; update its remote.`);
    }
    throw new TurnFailure(failure, `GitHub refused a request for ${label(repository)} (HTTP ${response.status}).`);
  }

  private get(path: string, repository: RepositoryRef, failure: RunnerFailureCode = RunFailureCode.GithubError) {
    return this.send('GET', path, repository, failure);
  }

  private send(
    method: 'GET' | 'PATCH',
    path: string,
    repository: RepositoryRef,
    failure: RunnerFailureCode,
    body?: unknown,
  ): Promise<Response> {
    return this.fetchWithRetries(`${this.base(repository)}${path}`, repository.key, method, failure, body);
  }

  /** An admin or maintainer could change branch protection or merge, so the bot must have the Write role only. */
  async botAccountProblem(apiBaseUrl: string): Promise<StartupProblem | null> {
    const base = apiBaseUrl.replace(/\/+$/, '');
    try {
      for (let page = 1; page <= BOT_CHECK_MAX_PAGES; page += 1) {
        const response = await this.fetchWithRetries(
          `${base}/user/repos?per_page=${BOT_CHECK_PAGE_SIZE}&page=${page}`,
          'the bot account',
        );
        if (!response.ok) return { code: RunnerStartupProblemCode.BotUnreadable, detail: `HTTP ${response.status}` };
        const repositories = (await response.json().catch(() => [])) as Array<{
          full_name?: string;
          permissions?: Record<string, unknown>;
        }>;
        const elevated = repositories.find(
          (repo) => repo.permissions?.admin === true || repo.permissions?.maintain === true,
        );
        if (elevated) {
          return {
            code: RunnerStartupProblemCode.BotAdmin,
            ...(elevated.full_name ? { detail: elevated.full_name } : {}),
          };
        }
        if (repositories.length < BOT_CHECK_PAGE_SIZE) return null;
      }
      return null;
    } catch (error) {
      return {
        code: RunnerStartupProblemCode.BotUnreadable,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async fetchWithRetries(
    url: string,
    label: string,
    method = 'GET',
    failure: RunnerFailureCode = RunFailureCode.GithubError,
    body?: unknown,
  ): Promise<Response> {
    let last = '';
    for (let attempt = 1; attempt <= GITHUB_ATTEMPTS; attempt += 1) {
      const result = await this.attempt(url, method, body);
      if (result.kind === 'ok') return result.response;
      last = result.reason;
      if (attempt < GITHUB_ATTEMPTS) await sleep(this.retryDelay(attempt, result.retryAfterMs));
    }
    throw new TurnFailure(failure, `GitHub kept failing for ${label}: ${last}`);
  }

  private async attempt(url: string, method = 'GET', body?: unknown): Promise<Attempt> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${this.options.token}`,
          'x-github-api-version': GITHUB_API_VERSION,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      return { kind: 'retry', reason: error instanceof Error ? error.message : String(error), retryAfterMs: null };
    }
    const rateLimited =
      response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
    if (rateLimited || response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: 'retry', reason: `HTTP ${response.status}`, retryAfterMs: retryAfter(response) };
    }
    return { kind: 'ok', response };
  }
}
