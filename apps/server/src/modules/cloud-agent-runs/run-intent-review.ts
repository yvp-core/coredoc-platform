/**
 * Review decisions on product intent that a run proposes and a person makes. The agent only lists
 * them in its proposal: accepting, rejecting and superseding intent need a person's own session,
 * and the session that accepts the proposal is that session. No turn token ever holds this.
 */
import { type ReviewIntentItemsInput, ReviewIntentItemsSchema } from '../intent/contract/index.js';
import type { IntentReviewDecisionResult } from '../intent/intent-review.service.js';

export type ProposedIntentReview = Pick<ReviewIntentItemsInput, 'authorizingSource' | 'decisions'>;

/** A rule a decision names, as the server read it when the proposal was made: what the proposal page shows. */
export interface IntentReviewSubject {
  id: string;
  version: number;
  kind: string;
  title: string;
  statement: string;
  authority: string;
  // The rest of what an acceptance approves: a decision is on the whole rule, not on its first line.
  body: unknown;
  rationale: string | null;
  payload: unknown;
  appliesWhen: unknown;
}

/**
 * What accepting the proposal did to each decision, kept on the accepted version. Who made a
 * decision, and when, is in the rule's own history and nowhere here: an acceptance that replays a
 * review another member's lost acceptance already committed would otherwise name the wrong person.
 */
export interface AppliedIntentReview {
  decisions: IntentReviewDecisionResult[];
}

/** One review per run and proposal version: a repeated accept replays it instead of deciding twice. */
function reviewKey(runId: string, version: number): string {
  return `agent-run:${runId}:proposal-${version}`;
}

/** The decisions as an intent review would take them, or what is wrong with them, for the agent to fix. */
export function parseProposedIntentReview(raw: unknown): { review: ProposedIntentReview } | { errors: string[] } {
  const parsed = ReviewIntentItemsSchema.safeParse({ idempotencyKey: reviewKey('draft', 0), ...(raw as object) });
  if (!parsed.success) {
    return {
      errors: parsed.error.issues.map((issue) => `intentReview.${issue.path.join('.')}: ${issue.message}`),
    };
  }
  const { authorizingSource, decisions } = parsed.data;
  return { review: { authorizingSource, decisions } };
}

export function intentReviewInput(
  run: { id: string; jiraIssueId: string | null; issueKey: string | null },
  version: number,
  review: ProposedIntentReview,
): ReviewIntentItemsInput {
  if (run.jiraIssueId === null || run.issueKey === null) {
    throw new Error(`Run ${run.id} has no issue to review intent for`);
  }
  return {
    idempotencyKey: reviewKey(run.id, version),
    authorizingSource: review.authorizingSource,
    workItem: { provider: 'jira', id: run.jiraIssueId, displayKey: run.issueKey },
    decisions: review.decisions,
  };
}
