import { describe, expect, it } from 'vitest';
import { GithubApi } from './github-api.js';
import { ISSUE_PULLS_NOTICE, issuePullFinder, repositoryRefOf } from './issue-pulls.js';

const pull = (number: number, title: string, head: string, extra: Record<string, unknown> = {}) => ({
  number,
  title,
  body: null,
  state: 'open',
  draft: false,
  merged_at: null,
  updated_at: '2026-01-02T03:04:05Z',
  base: { ref: 'main' },
  head: { ref: head, sha: `${number}`.repeat(40).slice(0, 40) },
  labels: [],
  ...extra,
});

/** A GitHub that knows two repositories; `compare` answers by the head commit's first digit. */
function github(seen: string[] = []) {
  const pulls: Record<string, unknown[]> = {
    'acme/orders-api': [
      pull(1, 'PROJ-1: export orders', 'feat/exports', { labels: [{ name: 'ready for dev' }] }),
      pull(2, 'Unrelated', 'feat/PROJ-1-follow-up', { draft: true }),
      pull(3, 'Other story PROJ-12', 'feat/other'),
      pull(4, 'Squashed', 'feat/squashed', {
        body: 'Closes proj-1.',
        state: 'closed',
        merged_at: '2026-01-01T00:00:00Z',
        base: { ref: 'develop' },
      }),
      pull(5, 'SUBPROJ-1 is another project', 'feat/sub'),
    ],
  };
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    seen.push(`${url.pathname}${url.search}`);
    const list = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(url.pathname);
    if (list) {
      const found = pulls[list[1]!];
      return found ? Response.json(found) : new Response('{}', { status: 404 });
    }
    const compare = /^\/repos\/[^/]+\/[^/]+\/compare\/([^.]+)\.\.\.(\w+)$/.exec(url.pathname);
    if (compare) {
      if (compare[1] !== 'develop') return new Response('{}', { status: 404 });
      return Response.json({ status: compare[2]!.startsWith('1') ? 'behind' : 'ahead' });
    }
    return new Response('{}', { status: 500 });
  }) as typeof fetch;
  return () => new GithubApi({ token: 'bot-token', fetchImpl, retryDelay: () => 0 });
}

const scan = {
  epicKey: null,
  maxReads: 3,
  siblings: [],
  repositories: [
    { key: 'orders-api', cloneUrl: 'https://github.com/acme/orders-api.git' },
    { key: 'billing-api', cloneUrl: 'https://github.com/acme/billing-api.git' },
    { key: 'odd', cloneUrl: 'not a url' },
  ],
};

describe('repositoryRefOf', () => {
  it('reads the owner, the name and the API address back from a clone URL', () => {
    expect(repositoryRefOf({ key: 'a', cloneUrl: 'https://github.com/acme/orders-api.git' })?.github).toEqual({
      apiBaseUrl: 'https://api.github.com',
      owner: 'acme',
      name: 'orders-api',
    });
    expect(repositoryRefOf({ key: 'a', cloneUrl: 'https://git.example.com/acme/orders-api.git' })?.github).toEqual({
      apiBaseUrl: 'https://git.example.com/api/v3',
      owner: 'acme',
      name: 'orders-api',
    });
    expect(repositoryRefOf({ key: 'a', cloneUrl: 'https://github.com/acme' })).toBeNull();
    expect(repositoryRefOf({ key: 'a', cloneUrl: 'https://github.com/acme/team/orders-api.git' })).toBeNull();
  });
});

describe('issuePullFinder', () => {
  it('lists the pull requests that name the key as a word of its own, in the title, description or branch', async () => {
    const text = await issuePullFinder(github(), scan, 'PROJ-1')();
    const [summary, notice, ...lines] = text.split('\n');
    expect(summary).toBe(
      '3 pull requests name PROJ-1 in the title, description or branch, among the 100 most recently updated of each of the 3 repositories this run may read.',
    );
    expect(notice).toBe(ISSUE_PULLS_NOTICE);
    expect(lines).toEqual([
      '- orders-api#1 "PROJ-1: export orders": open; main ← feat/exports at 1111111; labels: ready for dev; updated 2026-01-02T03:04:05Z',
      '- orders-api#2 "Unrelated": open (draft); main ← feat/PROJ-1-follow-up at 2222222; no labels; updated 2026-01-02T03:04:05Z',
      '- orders-api#4 "Squashed": merged; develop ← feat/squashed at 4444444; no labels; updated 2026-01-02T03:04:05Z',
      "Not read with the bot's token: billing-api, odd.",
    ]);
  });

  it('with a branch, says for each whether its head commit is there, and asks nothing for one merged into it', async () => {
    const seen: string[] = [];
    const lines = (await issuePullFinder(github(seen), scan, 'PROJ-1')('develop')).split('\n').slice(2, 5);
    expect(lines.map((line) => line.split('; ').at(-1))).toEqual([
      'its head commit is in develop',
      'its head commit is not in develop',
      'its head commit is in develop',
    ]);
    expect(seen.filter((path) => path.includes('/compare/'))).toHaveLength(2);

    const absent = await issuePullFinder(github(), scan, 'PROJ-1')('staging');
    expect(absent).toContain('staging: the repository has no such branch');
  });

  it('says so when nothing names the key, without the notice', async () => {
    expect(await issuePullFinder(github(), scan, 'PROJ-99')()).toBe(
      "0 pull requests name PROJ-99 in the title, description or branch, among the 100 most recently updated of each of the 3 repositories this run may read.\nNot read with the bot's token: billing-api, odd.",
    );
  });
});
