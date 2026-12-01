import type { AskedQuestion, QuestionAnswer } from '@/features/agent-runs/types';

/**
 * One question's unsent answer. Both the chosen labels and the own-answer text are kept; on a
 * single-choice question `use` says which of the two is sent, so switching never destroys typed text.
 */
export interface AnswerDraft {
  labels: string[];
  other: string;
  use: 'options' | 'own';
}

export const EMPTY_DRAFT: AnswerDraft = { labels: [], other: '', use: 'options' };

export function chooseOption(question: AskedQuestion, draft: AnswerDraft, label: string): AnswerDraft {
  if (!question.multiSelect) return { ...draft, labels: [label], use: 'options' };
  const labels = draft.labels.includes(label) ? draft.labels.filter((l) => l !== label) : [...draft.labels, label];
  return { ...draft, labels };
}

export function writeOwnAnswer(question: AskedQuestion, draft: AnswerDraft, other: string): AnswerDraft {
  if (question.multiSelect) return { ...draft, other };
  // Typing makes the own answer the one sent; clearing it falls back to a chosen option.
  return { ...draft, other, use: other.trim() !== '' || draft.labels.length === 0 ? 'own' : 'options' };
}

/**
 * A click on a set-aside own answer makes it the one sent again. Never called on focus alone:
 * tabbing through the box on the way to Submit must not change the answer.
 */
export function returnToOwnAnswer(question: AskedQuestion, draft: AnswerDraft): AnswerDraft {
  if (question.multiSelect || draft.other.trim() === '' || draft.use === 'own') return draft;
  return { ...draft, use: 'own' };
}

/** On a single-choice question an option shows as selected only while options are what is sent. */
export function isSelected(question: AskedQuestion, draft: AnswerDraft, label: string): boolean {
  return draft.labels.includes(label) && (question.multiSelect || draft.use === 'options');
}

export function ownAnswerSent(question: AskedQuestion, draft: AnswerDraft): boolean {
  return draft.other.trim() !== '' && (question.multiSelect || draft.use === 'own');
}

export function toAnswer(question: AskedQuestion, draft: AnswerDraft): QuestionAnswer {
  const labels = question.multiSelect || draft.use === 'options' ? draft.labels : [];
  return ownAnswerSent(question, draft) ? { labels, other: draft.other.trim() } : { labels };
}

export function isAnswered(question: AskedQuestion, draft: AnswerDraft): boolean {
  const answer = toAnswer(question, draft);
  return answer.labels.length > 0 || answer.other !== undefined;
}

/** Anything the consultant entered, whether or not it would be sent. */
export function hasInput(draft: AnswerDraft): boolean {
  return draft.labels.length > 0 || draft.other.trim() !== '';
}

/** A saved answer as a draft, so reopening a saved question starts from what was saved. */
export function draftFromAnswer(question: AskedQuestion, answer: QuestionAnswer): AnswerDraft {
  const other = answer.other ?? '';
  const use = !question.multiSelect && answer.labels.length === 0 && other !== '' ? 'own' : 'options';
  return { labels: answer.labels, other, use };
}
