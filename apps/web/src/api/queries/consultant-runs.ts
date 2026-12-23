import { queryOptions } from '@tanstack/react-query';
import type { AskedQuestion, QuestionAnswer } from '../../features/agent-runs/types.js';
import { request } from '../client.js';

const base = (wsId: string) => `/api/v1/workspaces/${wsId}/consultant-runs`;

export const CONSULTANT_RUN_LIST_LIMIT = 50;

export interface ConsultantRun {
  id: string;
  name: string | null;
  createdAt: string;
  updatedAt: string;
  openQuestions: number;
  unansweredQuestions: number;
}

export interface ConsultantRunList {
  runs: ConsultantRun[];
  nextOffset: number | null;
}

/** A question meant for the consultant; `index` is its position in the record, which saves address. */
export type ConsultantQuestion = AskedQuestion & { index: number };

export interface ConsultantQuestionRecord {
  requestId: string;
  state: 'open' | 'answered' | 'cancelled';
  /** The heading the agent gave a round of questions asked as one request; absent from servers that predate it. */
  label?: string | null;
  /** Only the consultant's questions of the record. */
  questions: ConsultantQuestion[];
  /**
   * One entry per question; on an open record null marks a question with no saved answer yet, on an
   * answered one a question the record was closed without (`leftUnanswered`).
   */
  answers: (QuestionAnswer | null)[] | null;
  /** 1 while any of the record's other questions, answered by the team, has no saved answer yet; else 0. */
  otherOpen: number;
  askedAt: string;
  answeredAt: string | null;
}

/**
 * The team handed the record's saved answers on before this question had one. It is not open any
 * more: the run asks it again, in a record of its own, if it still needs the answer.
 */
export function leftUnanswered(record: Pick<ConsultantQuestionRecord, 'state' | 'answers'>, position: number): boolean {
  return record.state === 'answered' && record.answers?.[position] == null;
}

export interface ConsultantRunQuestions {
  /** `active` is false once the run has ended; absent from servers that predate it. */
  run: Omit<ConsultantRun, 'openQuestions' | 'unansweredQuestions'> & { active?: boolean };
  records: ConsultantQuestionRecord[];
}

export const consultantRunsQueryOptions = (wsId: string, offset: number) =>
  queryOptions({
    queryKey: ['ws', wsId, 'consultant-runs', offset] as const,
    queryFn: () => request<ConsultantRunList>(`${base(wsId)}?limit=${CONSULTANT_RUN_LIST_LIMIT}&offset=${offset}`),
    refetchInterval: 10_000,
  });

export const consultantRunQuestionsQueryOptions = (wsId: string, runId: string) =>
  queryOptions({
    queryKey: ['ws', wsId, 'consultant-runs', runId, 'questions'] as const,
    queryFn: () => request<ConsultantRunQuestions>(`${base(wsId)}/${runId}/questions`),
    refetchInterval: 10_000,
  });

/**
 * Saves one question's answer; saving the last unanswered question of a record answers the record.
 * `final` says the page showed this save as the one that sends the group; the server refuses a mismatch.
 */
export function saveConsultantAnswer(params: {
  wsId: string;
  runId: string;
  requestId: string;
  index: number;
  answer: QuestionAnswer;
  final: boolean;
}): Promise<ConsultantRunQuestions> {
  return request<ConsultantRunQuestions>(
    `${base(params.wsId)}/${params.runId}/questions/${params.requestId}/answers/${params.index}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...params.answer, final: params.final }),
    },
  );
}

/** Returns one unanswered question to the team, with an optional comment; it leaves the consultant's records. */
export function returnConsultantQuestion(params: {
  wsId: string;
  runId: string;
  requestId: string;
  index: number;
  note: string;
}): Promise<ConsultantRunQuestions> {
  return request<ConsultantRunQuestions>(
    `${base(params.wsId)}/${params.runId}/questions/${params.requestId}/return/${params.index}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: params.note }) },
  );
}
