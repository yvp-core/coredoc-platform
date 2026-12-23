/**
 * Counts one question of a card, not the card. A question is answered once its slot is saved, as the
 * answer is saved slot by slot (answer-slots.ts), and open while its card is open and its slot is not.
 * Questions answered automatically under the assume policy were never put to a person and are not
 * counted; a question of a card closed without an answer counts as asked, neither open nor answered.
 * A question that a round saved in part left unanswered is not counted: the run asks it again, in a
 * card of its own.
 */
import type { AgentRunQuestion, RunConsultant } from './types.js';

export interface QuestionCount {
  asked: number;
  open: number;
  answered: number;
}

export interface RunQuestionCounts {
  team: QuestionCount;
  /** The consultant's questions are the run's, shared by every consultant assigned to it. */
  consultants: QuestionCount;
  /** Per assigned consultant, in the run's order: the questions that consultant answered. */
  answeredBy: Array<RunConsultant & { answered: number }>;
}

const empty = (): QuestionCount => ({ asked: 0, open: 0, answered: 0 });

/** A round of questions asked as one request; a server that predates the flag marks one only by its heading. */
export function isBatch(card: Pick<AgentRunQuestion, 'batch' | 'label'>): boolean {
  return card.batch ?? Boolean(card.label);
}

/** A round whose saved answers were handed to the run before every question had one. */
export function savedInPart(card: Pick<AgentRunQuestion, 'state' | 'slots'>): boolean {
  return card.state === 'answered' && (card.slots ?? []).some((slot) => slot === null);
}

export function questionCounts(
  questions: readonly AgentRunQuestion[],
  consultants: readonly RunConsultant[],
): RunQuestionCounts {
  const team = empty();
  const shared = empty();
  const byUser = new Map<string, number>();
  for (const card of questions) {
    if (card.state === 'auto_answered') continue;
    const inPart = savedInPart(card);
    card.questions.forEach((asked, index) => {
      const count = asked.audience === 'consultant' ? shared : team;
      const slot = card.slots?.[index] ?? null;
      if (inPart && slot === null) return;
      // Cards answered before answers were saved one by one have no slots, only their answers.
      const answered = slot !== null || (card.state === 'answered' && !card.slots);
      count.asked += 1;
      if (answered) count.answered += 1;
      else if (card.state === 'open') count.open += 1;
      const by = slot?.answeredBy?.userId;
      if (by) byUser.set(by, (byUser.get(by) ?? 0) + 1);
    });
  }
  return {
    team,
    consultants: shared,
    answeredBy: consultants.map((consultant) => ({ ...consultant, answered: byUser.get(consultant.userId) ?? 0 })),
  };
}

/** A request with more questions than one AskUserQuestion call holds shows its progress and a filter. */
export function isLargeRequest(questions: number): boolean {
  return questions > 4;
}

export interface Progress {
  answered: number;
  total: number;
}

/** One request's questions with a saved answer, by who answers them. */
export function requestProgress(card: AgentRunQuestion): { team: Progress; consultant: Progress } {
  const team = { answered: 0, total: 0 };
  const consultant = { answered: 0, total: 0 };
  card.questions.forEach((asked, index) => {
    const count = asked.audience === 'consultant' ? consultant : team;
    count.total += 1;
    if (card.slots?.[index] || (card.state === 'answered' && !card.slots)) count.answered += 1;
  });
  return { team, consultant };
}

/** "Consultant 12 of 40 · Team 3 of 25", or "15 of 65 answered" for a request without consultant questions. */
export function progressText({ team, consultant }: { team: Progress; consultant: Progress }): string {
  if (consultant.total === 0) return `${team.answered} of ${team.total} answered`;
  return [
    `Consultant ${consultant.answered} of ${consultant.total}`,
    ...(team.total > 0 ? [`Team ${team.answered} of ${team.total}`] : []),
  ].join(' · ');
}

/**
 * When a request was asked, when its last answer was saved, and how long it waited: until it was
 * answered, or until `now` while it is open. A request closed without an answer has no wait to tell.
 */
export function requestTimes(
  card: Pick<AgentRunQuestion, 'state' | 'askedAt' | 'answeredAt' | 'slots'>,
  now: Date,
): { askedAt: string; lastSavedAt: string | null; waitedSeconds: number | null } {
  const saved = (card.slots ?? []).flatMap((slot) => (slot?.answeredAt ? [slot.answeredAt] : []));
  const lastSavedAt = saved.length > 0 ? saved.reduce((latest, at) => (at > latest ? at : latest)) : null;
  const until = card.state === 'open' ? now.toISOString() : card.state === 'answered' ? card.answeredAt : null;
  return {
    askedAt: card.askedAt,
    lastSavedAt,
    waitedSeconds: until
      ? Math.max(0, Math.round((new Date(until).getTime() - new Date(card.askedAt).getTime()) / 1000))
      : null,
  };
}
