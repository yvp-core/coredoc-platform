import type { AnswerDraft } from './answer-draft';

/**
 * Kept in memory for the visit only: answers being typed (per record) and the expand/collapse choice per
 * question, so switching runs and back loses neither. Saved answers live on the server.
 */
export interface PageStore {
  /** Per record, by question index (its position in the record), so a question taken away shifts nothing. */
  drafts: Map<string, Record<number, AnswerDraft>>;
  expanded: Map<string, boolean>;
}

export function createPageStore(): PageStore {
  return { drafts: new Map(), expanded: new Map() };
}
