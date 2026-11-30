import { describe, expect, it } from 'vitest';
import { type AutoContinueState, decideAutoContinue, type PullSignals } from './auto-continue.js';

const DELIVERED = new Date('2026-10-10T10:00:00Z');
const NOW = new Date('2026-10-10T12:00:00Z');
const FRESH: AutoContinueState = { count: 0, heads: {}, reviewedAt: null };

const pull = (overrides: Partial<PullSignals> = {}): PullSignals => ({
  repository: 'orders-api',
  number: 7,
  open: true,
  head: 'a'.repeat(40),
  updatedAt: '2026-10-10T11:00:00Z',
  reviews: [],
  checks: [],
  ...overrides,
});
const check = (name: string, conclusion: string | null) => ({
  name,
  status: conclusion ? 'completed' : 'in_progress',
  conclusion,
});
const review = (login: string, state: string, at: string, association = 'MEMBER') => ({
  user: { login },
  state,
  submitted_at: at,
  author_association: association,
});

const decide = (pulls: PullSignals[], state = FRESH, settings: { checks?: string[]; onReview?: boolean } = {}) =>
  decideAutoContinue({
    pulls,
    checkPatterns: settings.checks ?? ['test*', 'lint'],
    onReview: settings.onReview ?? true,
    state,
    deliveredAt: DELIVERED,
    now: NOW,
  });

describe('decideAutoContinue', () => {
  it('continues on a failed watched check, names it, and ignores failures outside the patterns', () => {
    const decision = decide([
      pull({ checks: [check('Test (unit)', 'failure'), check('sync-env', 'failure'), check('lint', 'success')] }),
    ]);
    expect(decision).toMatchObject({
      kind: 'continue',
      text: '- orders-api #7: checks failed on aaaaaaa: Test (unit)',
      state: { count: 1, heads: { 'orders-api': 'a'.repeat(40) } },
    });
    expect(decide([pull({ checks: [check('sync-env', 'failure'), check('deploy', 'timed_out')] })])).toEqual({
      kind: 'wait',
    });
  });

  it('waits while a watched check still runs, but not for an unwatched one', () => {
    expect(decide([pull({ checks: [check('test', 'failure'), check('lint', null)] })])).toEqual({ kind: 'wait' });
    expect(decide([pull({ checks: [check('test', 'failure'), check('deploy', null)] })]).kind).toBe('continue');
  });

  it('does not continue twice on the same commit’s checks, and does on a new commit', () => {
    const failing = [check('test', 'failure')];
    const handled: AutoContinueState = { count: 1, heads: { 'orders-api': 'a'.repeat(40) }, reviewedAt: null };
    expect(decide([pull({ checks: failing })], handled)).toEqual({ kind: 'wait' });
    expect(decide([pull({ checks: failing, head: 'b'.repeat(40) })], handled)).toMatchObject({
      kind: 'continue',
      state: { count: 2, heads: { 'orders-api': 'b'.repeat(40) } },
    });
  });

  it('continues on a review that requests changes once the pull request has been quiet for ten minutes', () => {
    const requested = [review('alice', 'CHANGES_REQUESTED', '2026-10-10T11:00:00Z')];
    expect(decide([pull({ reviews: requested })])).toMatchObject({
      kind: 'continue',
      text: '- orders-api #7: alice requested changes',
      state: { reviewedAt: NOW.toISOString() },
    });
    // Another reviewer commented five minutes ago: they may still be writing.
    expect(decide([pull({ reviews: requested, updatedAt: '2026-10-10T11:55:00Z' })])).toEqual({ kind: 'wait' });
  });

  it('ignores comments, reviews from before the delivery or already handled, and a verdict the reviewer withdrew', () => {
    const wait = { kind: 'wait' };
    expect(decide([pull({ reviews: [review('alice', 'COMMENTED', '2026-10-10T11:00:00Z')] })])).toEqual(wait);
    expect(decide([pull({ reviews: [review('alice', 'CHANGES_REQUESTED', '2026-10-10T09:00:00Z')] })])).toEqual(wait);
    expect(
      decide([pull({ reviews: [review('alice', 'CHANGES_REQUESTED', '2026-10-10T11:00:00Z')] })], {
        ...FRESH,
        reviewedAt: '2026-10-10T11:30:00Z',
      }),
    ).toEqual(wait);
    expect(
      decide([
        pull({
          reviews: [
            review('alice', 'CHANGES_REQUESTED', '2026-10-10T11:00:00Z'),
            review('alice', 'COMMENTED', '2026-10-10T11:10:00Z'),
            review('alice', 'APPROVED', '2026-10-10T11:20:00Z'),
          ],
        }),
      ]),
    ).toEqual(wait);
  });

  it('holds failed checks of one pull request while another’s review is still fresh, then reports both', () => {
    const failing = pull({ repository: 'billing-api', number: 3, checks: [check('test', 'failure')] });
    const requested = [review('bob', 'CHANGES_REQUESTED', '2026-10-10T11:50:00Z')];
    expect(decide([failing, pull({ reviews: requested, updatedAt: '2026-10-10T11:55:00Z' })])).toEqual({
      kind: 'wait',
    });
    const both = decide([failing, pull({ reviews: requested, updatedAt: '2026-10-10T11:45:00Z' })]);
    expect(both).toMatchObject({ kind: 'continue' });
    expect((both as { text: string }).text.split('\n')).toHaveLength(2);
  });

  it('names a failed check with its link, and leaves pull requests whose checks were unread or not there yet to a later poll', () => {
    const decision = decide([
      pull({ checks: [{ ...check('test', 'failure'), html_url: 'https://github.example/runs/2' }] }),
      pull({ repository: 'billing-api', number: 3, head: 'b'.repeat(40), checks: null }),
      pull({ repository: 'web', number: 4, head: 'c'.repeat(40), checks: [] }),
    ]);
    expect(decision).toMatchObject({
      kind: 'continue',
      text: '- orders-api #7: checks failed on aaaaaaa: test (https://github.example/runs/2)',
    });
    expect((decision as { state: AutoContinueState }).state.heads).toEqual({ 'orders-api': 'a'.repeat(40) });
  });

  it('a review by someone outside the repository never continues a run', () => {
    for (const association of ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR']) {
      expect(
        decide([pull({ reviews: [review('mallory', 'CHANGES_REQUESTED', '2026-10-10T11:00:00Z', association)] })]),
      ).toEqual({ kind: 'wait' });
    }
    expect(
      decide([pull({ reviews: [review('carol', 'CHANGES_REQUESTED', '2026-10-10T11:00:00Z', 'COLLABORATOR')] })]).kind,
    ).toBe('continue');
  });

  it('stops for good once a pull request is merged or closed, and stays silent with both triggers off', () => {
    expect(decide([pull({ open: false, checks: [check('test', 'failure')] })])).toEqual({ kind: 'stop' });
    expect(
      decide(
        [
          pull({
            checks: [check('test', 'failure')],
            reviews: [review('a', 'CHANGES_REQUESTED', '2026-10-10T11:00:00Z')],
          }),
        ],
        FRESH,
        { checks: [], onReview: false },
      ),
    ).toEqual({ kind: 'wait' });
  });
});
