/**
 * Counts one question of a card, not the card. A question is answered once its slot is saved, as the
 * answer is saved slot by slot (answer-slots.ts), and open while its card is open and its slot is not.
 * Questions answered automatically under the assume policy were never put to a person and are not
 * counted; a question of a card closed without an answer counts as asked, neither open nor answered.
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

export function questionCounts(
  questions: readonly AgentRunQuestion[],
  consultants: readonly RunConsultant[],
): RunQuestionCounts {
  const team = empty();
  const shared = empty();
  const byUser = new Map<string, number>();
  for (const card of questions) {
    if (card.state === 'auto_answered') continue;
    card.questions.forEach((asked, index) => {
      const count = asked.audience === 'consultant' ? shared : team;
      const slot = card.slots?.[index] ?? null;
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
