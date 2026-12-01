/** Whether a delivered run continues by itself, decided from what GitHub shows on its pull requests. */

/** Kept on the run: what earlier automatic continuations already answered. */
export interface AutoContinueState {
  count: number;
  /** By repository key: the pull request head whose failed checks were already handed to the agent. */
  heads: Record<string, string>;
  /** Reviews submitted up to here were already handed to the agent. */
  reviewedAt: string | null;
  /** A pull request was merged or closed: the run is not looked at again. */
  stopped?: boolean;
}

export interface PullSignals {
  repository: string;
  number: number;
  open: boolean;
  head: string;
  /** GitHub's `updated_at`: the last comment, review or push. */
  updatedAt: string | null;
  /** GitHub's wire shapes; null when they could not be read. */
  reviews: unknown[] | null;
  checks: unknown[] | null;
}

export type AutoContinueDecision =
  | { kind: 'wait' }
  | { kind: 'stop' }
  | { kind: 'continue'; text: string; state: AutoContinueState };

/** A review is one person's finished thought, but another reviewer may still be writing. */
export const REVIEW_QUIET_MS = 10 * 60_000;

const FAILED = new Set(['failure', 'timed_out']);
/** GitHub's `author_association` values for people with a standing in the repository. */
const TRUSTED_REVIEWERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

export function readAutoContinue(value: unknown): AutoContinueState {
  const stored = (value && typeof value === 'object' ? value : {}) as Partial<AutoContinueState>;
  return {
    count: typeof stored.count === 'number' ? stored.count : 0,
    heads: stored.heads && typeof stored.heads === 'object' ? stored.heads : {},
    reviewedAt: typeof stored.reviewedAt === 'string' ? stored.reviewedAt : null,
    ...(stored.stopped ? { stopped: true } : {}),
  };
}

/** `*` matches any text; the rest is literal, whole name, case-insensitive. */
export function checkMatches(patterns: readonly string[], name: string): boolean {
  return patterns.some((pattern) =>
    new RegExp(
      `^${pattern
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*')}$`,
      'i',
    ).test(name),
  );
}

interface Check {
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
}

function checksOf(raw: unknown[]): Check[] {
  return raw.flatMap((item) => {
    const run = (item ?? {}) as Record<string, unknown>;
    if (typeof run.name !== 'string' || typeof run.status !== 'string') return [];
    return [
      {
        name: run.name,
        status: run.status,
        conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
        url: typeof run.html_url === 'string' ? run.html_url : null,
      },
    ];
  });
}

/** Each reviewer's latest verdict, where it requests changes and was submitted after `since`. */
function changeRequests(raw: unknown[], since: number): string[] {
  const latest = new Map<string, { state: string; at: number }>();
  for (const item of raw) {
    const review = (item ?? {}) as {
      user?: { login?: unknown } | null;
      state?: unknown;
      submitted_at?: unknown;
      author_association?: unknown;
    };
    // On a public repository anyone can submit a review: only the repository's own people start a run.
    if (!TRUSTED_REVIEWERS.has(String(review.author_association))) continue;
    const login = typeof review.user?.login === 'string' ? review.user.login : null;
    const at = typeof review.submitted_at === 'string' ? Date.parse(review.submitted_at) : Number.NaN;
    // A plain comment neither gives nor withdraws a verdict.
    if (!login || Number.isNaN(at) || typeof review.state !== 'string' || review.state === 'COMMENTED') continue;
    if (at >= (latest.get(login)?.at ?? 0)) latest.set(login, { state: review.state, at });
  }
  return [...latest]
    .filter(([, verdict]) => verdict.state === 'CHANGES_REQUESTED' && verdict.at > since)
    .map(([login]) => login);
}

export function decideAutoContinue(input: {
  pulls: PullSignals[];
  checkPatterns: readonly string[];
  onReview: boolean;
  state: AutoContinueState;
  /** When the run's last round was delivered. */
  deliveredAt: Date;
  now: Date;
}): AutoContinueDecision {
  const { pulls, checkPatterns, onReview, state, now } = input;
  if (pulls.some((pull) => !pull.open)) return { kind: 'stop' };
  const reviewedSince = Math.max(input.deliveredAt.getTime(), state.reviewedAt ? Date.parse(state.reviewedAt) : 0);
  const reasons: string[] = [];
  // Heads whose failed checks this continuation hands to the agent; any other commit is looked at again.
  const reported: Record<string, string> = {};
  let waiting = false;
  for (const pull of pulls) {
    const label = `${pull.repository} #${pull.number}`;
    if (checkPatterns.length && pull.checks && state.heads[pull.repository] !== pull.head) {
      const watched = checksOf(pull.checks).filter((check) => checkMatches(checkPatterns, check.name));
      const failed = watched.filter((check) => check.status === 'completed' && FAILED.has(check.conclusion ?? ''));
      // The agent gets every failure of a commit at once, not the first one to finish.
      if (watched.some((check) => check.status !== 'completed')) waiting = true;
      else if (failed.length) {
        reported[pull.repository] = pull.head;
        reasons.push(
          `${label}: checks failed on ${pull.head.slice(0, 7)}: ${failed.map((check) => (check.url ? `${check.name} (${check.url})` : check.name)).join(', ')}`,
        );
      }
    }
    if (onReview && pull.reviews) {
      const reviewers = changeRequests(pull.reviews, reviewedSince);
      if (reviewers.length) {
        const quietSince = pull.updatedAt ? Date.parse(pull.updatedAt) : Number.NaN;
        if (Number.isNaN(quietSince) || now.getTime() - quietSince < REVIEW_QUIET_MS) waiting = true;
        else reasons.push(`${label}: ${reviewers.join(', ')} requested changes`);
      }
    }
  }
  if (waiting || !reasons.length) return { kind: 'wait' };
  return {
    kind: 'continue',
    text: reasons.map((reason) => `- ${reason}`).join('\n'),
    state: {
      count: state.count + 1,
      heads: { ...state.heads, ...reported },
      reviewedAt: now.toISOString(),
    },
  };
}
