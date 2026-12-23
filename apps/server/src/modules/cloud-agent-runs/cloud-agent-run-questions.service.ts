import { BadRequestException, HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import {
  ASK_QUESTIONS_TOOL,
  type AskedQuestion,
  MAX_QUESTIONS_PER_CALL,
  numberedAnswers,
  type ReportQuestion,
  type ReportQuestionResponse,
} from '@coredoc/core/agent-runner';
import { PrismaService } from '../../database/prisma.service.js';
import type { CloudAgentRun, CloudAgentRunQuestion, Prisma } from '../../generated/prisma/client.js';
import {
  applyRepositoryDecision,
  repositoryAnswerProblem,
  repositoryDecisionText,
} from './cloud-agent-run-repository-requests.service.js';
import { draftsAskedAbout } from './cloud-agent-run-scope.service.js';
import type { AnswerSlot, QuestionAnswer } from './cloud-agent-runs.contract.js';
import {
  activeStatusOf,
  cloudAgentRunError,
  CloudAgentRunErrorCode,
  fromColumn,
  isTerminalRunStatus,
  QUESTION_PARKS_ITS_TURN,
  QuestionAudience,
  QuestionKind,
  QuestionsPolicy,
  QuestionState,
  RunStatus,
  ServerEventType,
  TurnState,
} from './run-states.js';
import { appendRunEvents, CLOUD_AGENT_RUNS_CLOCK, type Clock, systemClock, type Tx } from './run-store.js';
import { lockRun, queueTurn, setRunStatus } from './run-transitions.js';
import { isFinalPhase, usesRepositories, workflowOf } from './run-workflow.js';

export const ASSUME_ANSWER =
  'No one is available to answer. Choose the option you judge best, continue, and list this decision in the assumptions of your next propose_scope or submit_result call.';

/**
 * A stored question: as the agent asked it, plus `audience` when it is the consultant's, or
 * `returnNote` when the consultant returned it to the team with a comment.
 */
type StoredQuestion = AskedQuestion & { audience?: QuestionAudience.Consultant; returnNote?: string };

/** The questions of a record as stored: the text as the agent asked it, tags and markers kept. */
export const asQuestions = (row: CloudAgentRunQuestion) => row.questions as unknown as StoredQuestion[];

/**
 * A request made through `ask_questions` has no AskUserQuestion call to re-run, so its `toolUseId`
 * holds the tool's name instead, followed by `:` and the request's label when it has one.
 */
const batchToolUseId = (label?: string) => (label ? `${ASK_QUESTIONS_TOOL}:${label}` : ASK_QUESTIONS_TOOL);

/** Null for a request made through AskUserQuestion; else the batch, with the label it was given. */
export function batchOf(row: Pick<CloudAgentRunQuestion, 'toolUseId'>): { label: string | null } | null {
  const id = row.toolUseId;
  if (id === ASK_QUESTIONS_TOOL) return { label: null };
  return id?.startsWith(`${ASK_QUESTIONS_TOOL}:`) ? { label: id.slice(ASK_QUESTIONS_TOOL.length + 1) } : null;
}

/** The agent marks a question for the consultant by ending its text with this tag. */
const CONSULTANT_TAG = /\s*\[consultant\]\s*$/i;

/**
 * The agent marks a piece of a question's text as the team's only: `[team]…[/team]`. The shortest
 * piece wins and holds no other marker, so a stray or unclosed marker stays plain text.
 */
const TEAM_PIECE = /\[team\]((?:(?!\[\/?team\])[\s\S])*?)\[\/team\]/gi;
/** The same piece with the whitespace before it, which goes with it from the consultant's text. */
const TEAM_PIECE_AND_SPACE = /\s*\[team\](?:(?!\[\/?team\])[\s\S])*?\[\/team\]/gi;

/** The text the team sees: without the tag, the team's pieces without their markers. */
export function teamText(text: string): string {
  return text.replace(CONSULTANT_TAG, '').replace(TEAM_PIECE, '$1');
}

/** The text the consultant sees: without the tag, and without the team's pieces at all. */
export function consultantText(text: string): string {
  return text.replace(CONSULTANT_TAG, '').replace(TEAM_PIECE_AND_SPACE, '').trim();
}

/**
 * A tool row of the agent's AskUserQuestion call quotes the asked text in its summary, cut to a
 * length that may split a piece, so the team sees that summary without any marker.
 */
export function teamEventPayload(type: string, payload: Prisma.JsonValue): Prisma.JsonValue {
  if (type !== 'tool' || typeof payload !== 'object' || payload === null || Array.isArray(payload)) return payload;
  const { name, summary } = payload;
  if (name !== 'AskUserQuestion' || typeof summary !== 'string') return payload;
  return { ...payload, summary: summary.replace(/\[\/?team\]/gi, '') };
}

/** The stored text keeps the tag: the answers go back to the agent keyed by the text it asked. */
export function withAudience(question: AskedQuestion): StoredQuestion {
  return CONSULTANT_TAG.test(question.question) ? { ...question, audience: QuestionAudience.Consultant } : question;
}

export function isConsultantQuestion(question: StoredQuestion): boolean {
  return question.audience === QuestionAudience.Consultant;
}

/** A question as the team sees it: its text as `teamText`, with its audience. */
export function projectAsked({ audience, ...question }: StoredQuestion) {
  return {
    ...question,
    question: teamText(question.question),
    audience: audience ?? QuestionAudience.Team,
  };
}

/** Indexes of the consultant's questions in a record. */
export function consultantIndexes(row: CloudAgentRunQuestion): number[] {
  return asQuestions(row).flatMap((question, index) => (isConsultantQuestion(question) ? [index] : []));
}

/** How many questions of an open record nobody has answered yet, among those not in `indexes`. */
export function openSlotsOutside(row: CloudAgentRunQuestion, indexes: number[]): number {
  if (row.state !== QuestionState.Open) return 0;
  const slots = asSlots(row);
  return asQuestions(row).filter((_, index) => !indexes.includes(index) && !slots[index]).length;
}
const asSlots = (row: CloudAgentRunQuestion) => (row.answers ?? []) as unknown as (AnswerSlot | null)[];

/** The choice alone, without a slot's stamps: the shape answers had before they were saved one by one. */
export function plainAnswer({ labels, other }: { labels: string[]; other?: string }): QuestionAnswer {
  return { labels, other };
}

/**
 * A decided question's answers; null while it is open or once it was closed without an answer. A
 * question that a round saved in part left unanswered has an empty one.
 */
export function decidedAnswers(row: CloudAgentRunQuestion): QuestionAnswer[] | null {
  if (row.state !== QuestionState.Answered && row.state !== QuestionState.AutoAnswered) return null;
  return asSlots(row).map((slot) => plainAnswer(slot ?? { labels: [] }));
}

/**
 * A round of questions handed to the run before every question had an answer: it is answered, and
 * the slots of the questions nobody answered stay empty.
 */
export function savedInPart(row: CloudAgentRunQuestion): boolean {
  if (row.state !== QuestionState.Answered || !batchOf(row)) return false;
  const slots = asSlots(row);
  return asQuestions(row).some((_, index) => !slots[index]);
}

/**
 * What a question has saved: one entry per question, null where nothing was saved (before an open
 * question is answered, before a cancelled one closed, or before a round was saved in part).
 */
export function savedAnswers(row: CloudAgentRunQuestion): (QuestionAnswer | null)[] | null {
  if (row.answers === null) return null;
  const slots = asSlots(row);
  return asQuestions(row).map((_, index) => {
    const slot = slots[index];
    return slot ? plainAnswer(slot) : null;
  });
}

function stamped(answer: QuestionAnswer, actorId: string, at: Date): AnswerSlot {
  return { ...plainAnswer(answer), answeredBy: actorId, answeredAt: at.toISOString() };
}

/** One answer as AskUserQuestion takes it: the chosen labels and any free text, comma-separated. */
function answerText(answer: QuestionAnswer): string {
  return [...answer.labels, ...(answer.other ? [answer.other] : [])].join(', ');
}

/** The answers keyed by question text, the shape the resumed AskUserQuestion call receives. */
export function sdkAnswers(row: CloudAgentRunQuestion): Record<string, string> {
  const answers = decidedAnswers(row) ?? [];
  return Object.fromEntries(
    asQuestions(row).map((q, index) => [q.question, answerText(answers[index] ?? { labels: [] })]),
  );
}

/**
 * Repeats the answers in case the deferred call is not re-run. A batch has no call to re-run and its
 * agent holds the questions in a file, so it gets the answers alone, one numbered line per question;
 * one saved in part says so, and a question nobody answered keeps its bare number.
 */
export function resumeText(row: CloudAgentRunQuestion): string {
  if (row.kind === QuestionKind.RepositoryRequest) return repositoryDecisionText(row);
  const batch = batchOf(row);
  if (batch) {
    const answers = decidedAnswers(row) ?? [];
    const asked = asQuestions(row);
    if (savedInPart(row)) {
      return [
        batch.label
          ? `The answers of ${batch.label} were saved before all its questions were answered. These are the answers saved so far to its ${asked.length} questions, in the order of the file:`
          : `The answers were saved before all the questions were answered. These are the answers saved so far to the ${asked.length} questions, in the order of the file:`,
        ...numberedAnswers(asked.map((_, index) => answerText(answers[index] ?? { labels: [] }))),
        'A number with nothing after it has no answer yet.',
        'Continue where you stopped.',
      ].join('\n');
    }
    return [
      `These are the answers to the ${asked.length} question${asked.length === 1 ? '' : 's'}${batch.label ? ` of ${batch.label}` : ''}, in the order of the file:`,
      ...numberedAnswers(asked.map((_, index) => answerText(answers[index] ?? { labels: [] }))),
      'Continue where you stopped.',
    ].join('\n');
  }
  const lines = Object.entries(sdkAnswers(row)).map(([question, answer]) => `- ${question} ${answer}`);
  return ['A person answered your question in Coredoc:', ...lines, '', 'Continue where you stopped.'].join('\n');
}

/** The headers an event names: those of one AskUserQuestion call, so a batch's event stays small. */
const EVENT_HEADERS = MAX_QUESTIONS_PER_CALL;

/**
 * What a continued run is told of a batch that was closed before every question had an answer: the
 * answers saved until then, numbered as in the resume text, an unanswered question keeping its bare
 * number. Null for anything else, and for a closed batch nobody answered.
 */
export function closedBatchText(row: CloudAgentRunQuestion): string | null {
  const batch = batchOf(row);
  if (!batch || row.state !== QuestionState.Cancelled) return null;
  const saved = savedAnswers(row);
  if (!saved?.some((answer) => answer !== null)) return null;
  return [
    `The questions${batch.label ? ` of ${batch.label}` : ''} were closed before all were answered. These are the answers saved, in the order of the file:`,
    ...numberedAnswers(saved.map((answer) => (answer ? answerText(answer) : ''))),
  ].join('\n');
}

/**
 * The answers of the run's latest batch that a continuation turn has still to hand the agent: those
 * saved on a batch closed with the run, or those of an answered batch, whole or in part, whose resume
 * turn never finished. A turn that was abandoned handed nothing over, also when a runner had claimed it:
 * a session's state is stored when its turn completes, so the session that continues holds nothing that
 * turn was given. One that completed did, also when it failed, and so did one whose row is gone: turns
 * are pruned only long after they ended.
 */
export async function undeliveredClosedBatch(
  tx: Tx,
  run: Pick<CloudAgentRun, 'workspaceId' | 'id'>,
): Promise<{ id: string; text: string } | null> {
  const row = await tx.cloudAgentRunQuestion.findFirst({
    where: {
      workspaceId: run.workspaceId,
      runId: run.id,
      kind: QuestionKind.Clarification,
      toolUseId: { startsWith: ASK_QUESTIONS_TOOL },
    },
    orderBy: [{ askedAt: 'desc' }, { id: 'desc' }],
  });
  if (!row) return null;
  const text = row.state === QuestionState.Answered ? resumeText(row) : closedBatchText(row);
  if (!text) return null;
  if (row.resumeTurnId !== null) {
    const turn = await tx.cloudAgentRunTurn.findUnique({ where: { id: row.resumeTurnId }, select: { state: true } });
    if (turn?.state !== TurnState.Abandoned) return null;
  }
  return { id: row.id, text };
}

function questionEvent(row: CloudAgentRunQuestion) {
  const questions = asQuestions(row);
  return {
    type: ServerEventType.Question,
    payload: {
      requestId: row.requestId,
      kind: row.kind,
      state: row.state,
      headers: questions.slice(0, EVENT_HEADERS).map((question) => question.header),
      ...(questions.length > EVENT_HEADERS ? { count: questions.length } : {}),
    },
  };
}

/**
 * The workflow's final phase takes the implement policy; every phase before it, which ends with a
 * proposal, takes the scope policy. Delivery has no agent session; it takes the scope policy too.
 */
export function phaseQuestionsPolicy(
  run: Pick<CloudAgentRun, 'scopeQuestionsPolicy' | 'implementQuestionsPolicy' | 'workflowShape'>,
  phase: string,
): QuestionsPolicy {
  return fromColumn(
    QuestionsPolicy,
    isFinalPhase(run, phase) ? run.implementQuestionsPolicy : run.scopeQuestionsPolicy,
  );
}

/** The caller holds the fenced turn and the locked run. */
export async function recordQuestion(
  tx: Tx,
  run: CloudAgentRun,
  turnId: string,
  report: ReportQuestion,
  at: Date,
): Promise<ReportQuestionResponse> {
  if (report.batch && !workflowOf(run).questionBatches) {
    return {
      state: 'refused',
      reason:
        'The workflow of this run does not take a round of questions as one request; ask through AskUserQuestion.',
      stop: false,
    };
  }
  if (!report.batch && batchOf(report)) {
    return { state: 'refused', reason: 'That tool use id is kept for ask_questions.', stop: false };
  }
  if (!report.batch && report.questions.length > MAX_QUESTIONS_PER_CALL) {
    return {
      state: 'refused',
      reason: `One call asks at most ${MAX_QUESTIONS_PER_CALL} questions.`,
      stop: false,
    };
  }
  const base = {
    workspaceId: run.workspaceId,
    runId: run.id,
    kind: QuestionKind.Clarification,
    phase: run.phase,
    toolUseId: report.batch ? batchToolUseId(report.batch.label) : report.toolUseId,
    // Only a run on no repository has consultants; elsewhere the tag is plain text and the team answers.
    questions: (usesRepositories(run)
      ? report.questions
      : report.questions.map(withAudience)) as unknown as Prisma.InputJsonArray,
    askedInTurnId: turnId,
    askedAt: at,
  };
  if (phaseQuestionsPolicy(run, run.phase) === QuestionsPolicy.Assume) {
    const row = await tx.cloudAgentRunQuestion.create({
      data: {
        ...base,
        state: QuestionState.AutoAnswered,
        answers: report.questions.map(() => ({ labels: [], other: ASSUME_ANSWER })) as Prisma.InputJsonArray,
        answeredAt: at,
      },
    });
    await appendRunEvents(tx, { workspaceId: run.workspaceId, runId: run.id, turnId }, [questionEvent(row)], at);
    return { state: 'auto_answered', requestId: row.requestId, answers: sdkAnswers(row), stop: false };
  }

  if (run.status !== activeStatusOf(run.phase)) {
    return {
      state: 'refused',
      reason: 'A question is already waiting for a person; end your turn.',
      waiting: true,
      stop: false,
    };
  }
  const row = await tx.cloudAgentRunQuestion.create({ data: { ...base, state: QuestionState.Open } });
  await setRunStatus(tx, run, RunStatus.AwaitingAnswer, at, {}, [questionEvent(row)]);
  return { state: 'open', requestId: row.requestId, stop: false };
}

/**
 * An answer that arrived while the turn was still running becomes the resume
 * turn here. Either way the outcome-less count resets.
 */
export async function settleTurnQuestions(tx: Tx, run: CloudAgentRun, turnId: string, at: Date): Promise<boolean> {
  const asked = await tx.cloudAgentRunQuestion.findMany({
    where: {
      workspaceId: run.workspaceId,
      runId: run.id,
      askedInTurnId: turnId,
      ...QUESTION_PARKS_ITS_TURN,
    },
  });
  if (asked.length === 0) return false;
  await tx.cloudAgentRun.update({ where: { id: run.id }, data: { outcomeLessCount: 0 } });
  const waiting = asked.find((row) => row.state === QuestionState.Answered && row.resumeTurnId === null);
  if (waiting) await queueResumeTurn(tx, run, waiting, at);
  return true;
}

async function queueResumeTurn(tx: Tx, run: CloudAgentRun, row: CloudAgentRunQuestion, at: Date): Promise<void> {
  const turnId = await queueTurn(tx, run, row.phase, resumeText(row), at);
  if (turnId) await tx.cloudAgentRunQuestion.update({ where: { id: row.id }, data: { resumeTurnId: turnId } });
}

export async function answerForTurn(tx: Tx, workspaceId: string, turnId: string) {
  const row = await tx.cloudAgentRunQuestion.findFirst({
    where: { workspaceId, resumeTurnId: turnId, kind: QuestionKind.Clarification, state: QuestionState.Answered },
  });
  // A batch has no deferred call to supply: its answers are the resume turn's text.
  if (!row || batchOf(row)) return null;
  return { requestId: row.requestId, toolUseId: row.toolUseId ?? '', answers: sdkAnswers(row) };
}

/**
 * The team's view of a question. `slots` are its stored answers one per question, null where none
 * is saved, each with who saved it and when (absent on answers stored before slots were stamped).
 */
export function projectQuestion(
  row: CloudAgentRunQuestion,
  emails: Map<string, string> = new Map(),
  draftVersion: number | null = null,
) {
  const slots = asSlots(row);
  return {
    requestId: row.requestId,
    kind: row.kind,
    phase: row.phase,
    state: row.state,
    /** A round of questions asked as one request, and the heading it was given; false and null for any other. */
    batch: batchOf(row) !== null,
    label: batchOf(row)?.label ?? null,
    questions: asQuestions(row).map(projectAsked),
    answers: decidedAnswers(row),
    slots:
      row.answers === null
        ? null
        : asQuestions(row).map((_, index) => {
            const slot = slots[index];
            if (!slot) return null;
            return {
              ...plainAnswer(slot),
              answeredBy: slot.answeredBy
                ? { userId: slot.answeredBy, email: emails.get(slot.answeredBy) ?? null }
                : null,
              answeredAt: slot.answeredAt ?? null,
            };
          }),
    askedAt: row.askedAt.toISOString(),
    answeredAt: row.answeredAt?.toISOString() ?? null,
    answeredBy: row.answeredBy,
    askedInTurnId: row.askedInTurnId,
    draftVersion,
  };
}

function answerProblem(questions: AskedQuestion[], answers: QuestionAnswer[]): string | null {
  if (answers.length !== questions.length) {
    return `Answer each of the ${questions.length} questions, in order.`;
  }
  for (const [index, question] of questions.entries()) {
    const answer = answers[index]!;
    const labels = new Set(question.options.map((option) => option.label));
    const unknown = answer.labels.find((label) => !labels.has(label));
    if (unknown) return `"${unknown}" is not an option of "${question.header}".`;
    if (new Set(answer.labels).size !== answer.labels.length) return `Choose each option of "${question.header}" once.`;
    const chosen = answer.labels.length + (answer.other ? 1 : 0);
    if (chosen === 0) return `"${question.header}" has no answer.`;
    if (!question.multiSelect && chosen > 1) return `"${question.header}" takes one answer.`;
  }
  return null;
}

/** Answering is one compare-and-set from open. */
@Injectable()
export class CloudAgentRunQuestionService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
  ) {}

  /**
   * Answers every question of an open record at once. A clarification with a saved answer or a
   * question for the consultant is refused: saving it whole would overwrite someone's answer.
   */
  async answer(workspaceId: string, runId: string, requestId: string, actorId: string, answers: QuestionAnswer[]) {
    await this.prisma.$transaction(async (tx) => {
      const { run, row } = await openQuestion(tx, workspaceId, runId, requestId);
      if (
        row.kind === QuestionKind.Clarification &&
        (asSlots(row).some((slot) => slot !== null) || asQuestions(row).some(isConsultantQuestion))
      ) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.QuestionAnswerBySlot,
          'Part of this question is answered or is for a consultant; answer it question by question.',
        );
      }
      const problem =
        row.kind === QuestionKind.RepositoryRequest
          ? repositoryAnswerProblem(answers)
          : answerProblem(asQuestions(row), answers);
      if (problem) throw new BadRequestException(problem);
      const at = this.now();
      await completeAnswer(
        tx,
        run,
        row,
        answers.map((answer) => stamped(answer, actorId, at)),
        actorId,
        at,
      );
    });
  }

  /**
   * Saves the answer to the question at `index`. The question stays open, and the run waits, until
   * every slot is saved; the save that fills the last one answers the question as `answer` does.
   * `final` is the caller's belief that this save is that one; when it is wrong, because another
   * save came first, nothing is saved.
   */
  async saveAnswer(
    workspaceId: string,
    runId: string,
    requestId: string,
    index: number,
    actorId: string,
    answer: QuestionAnswer,
    final: boolean,
    scope: {
      kind?: QuestionKind;
      audience?: QuestionAudience.Consultant;
      /** Whether the caller may still reach the run; checked right after the run lock, false is a missing run. */
      reachable?: (tx: Tx) => Promise<boolean>;
    } = {},
  ) {
    await this.prisma.$transaction(async (tx) => {
      const { run, row } = await openQuestion(tx, workspaceId, runId, requestId, scope.kind, scope.reachable);
      const questions = asQuestions(row);
      const question = questions[index];
      // Checked under the run lock, so a question taken back meanwhile is never saved through this scope.
      // Within an audience, an index past the record is not found either: the record's size stays private.
      if (scope.audience && question?.audience !== scope.audience) throw questionNotFound();
      if (!question) {
        throw new BadRequestException(`index must be between 0 and ${questions.length - 1}`);
      }
      const problem =
        row.kind === QuestionKind.RepositoryRequest
          ? repositoryAnswerProblem([answer])
          : answerProblem([question], [answer]);
      if (problem) throw new BadRequestException(problem);

      const saved = asSlots(row);
      const slots = questions.map((_, position) => saved[position] ?? null);
      // The save that fills the last slot answers the question, so an open one always has an empty slot.
      if (slots.every((slot) => slot !== null)) throw new Error(`Open question ${row.id} has every slot saved`);
      const completes = slots.every((slot, position) => position === index || slot !== null);
      if (completes !== final) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.QuestionSlotsChanged,
          'The saved answers of this group changed. Check them and submit again.',
        );
      }

      const at = this.now();
      slots[index] = stamped(answer, actorId, at);
      if (completes) {
        await completeAnswer(tx, run, row, slots as AnswerSlot[], actorId, at);
        return;
      }
      await tx.cloudAgentRunQuestion.update({
        where: { id: row.id },
        data: { answers: slots as unknown as Prisma.InputJsonArray },
      });
    });
  }

  /**
   * Hands an unsaved question of an open clarification to the consultant, or takes it back
   * (`audience` null). A question with a saved answer keeps its audience. With `scope.audience`
   * the caller is the consultant: only a question that is the consultant's now is found, and
   * `scope.note` is its comment for the team, kept until the question changes hands again.
   */
  async setAudience(
    workspaceId: string,
    runId: string,
    requestId: string,
    index: number,
    audience: QuestionAudience.Consultant | null,
    scope: { audience?: QuestionAudience.Consultant; reachable?: (tx: Tx) => Promise<boolean>; note?: string } = {},
  ) {
    await this.prisma.$transaction(async (tx) => {
      const { run, row } = await openQuestion(
        tx,
        workspaceId,
        runId,
        requestId,
        QuestionKind.Clarification,
        scope.reachable,
      );
      if (usesRepositories(run)) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.RunUsesRepositories,
          'Only questions of a run that works on no repository can go to a consultant.',
        );
      }
      const questions = asQuestions(row);
      const question = questions[index];
      if (scope.audience && question?.audience !== scope.audience) throw questionNotFound();
      if (!question) {
        throw new BadRequestException(`index must be between 0 and ${questions.length - 1}`);
      }
      if (asSlots(row)[index]) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.QuestionSlotSaved,
          'This question already has a saved answer; its audience cannot change.',
        );
      }
      const { audience: _previous, returnNote: _note, ...asked } = question;
      questions[index] = audience ? { ...asked, audience } : scope.note ? { ...asked, returnNote: scope.note } : asked;
      await tx.cloudAgentRunQuestion.update({
        where: { id: row.id },
        data: { questions: questions as unknown as Prisma.InputJsonArray },
      });
    });
  }

  /**
   * Hands the answers saved so far on an open round of questions to the run, which resumes with them
   * as it does once every question is answered. The questions nobody answered stay without an answer
   * in the record, for the agent to ask again. Every save holds the run lock, so one that comes first
   * is part of what is handed over and one that comes after finds the request closed.
   */
  async saveInPart(workspaceId: string, runId: string, requestId: string, actorId: string) {
    await this.prisma.$transaction(async (tx) => {
      const { run, row } = await openQuestion(tx, workspaceId, runId, requestId);
      if (!batchOf(row)) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.QuestionNotBatch,
          'Only a round of questions asked as one request can be saved before all of it is answered.',
        );
      }
      if (run.status !== RunStatus.AwaitingAnswer) {
        throw cloudAgentRunError(CloudAgentRunErrorCode.RunStateConflict, 'The run is not waiting for answers');
      }
      const saved = asSlots(row);
      const slots = asQuestions(row).map((_, index) => saved[index] ?? null);
      if (slots.every((slot) => slot === null)) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.QuestionNothingSaved,
          'No answer is saved yet, so there is nothing to hand to the run.',
        );
      }
      await completeAnswer(tx, run, row, slots, actorId, this.now());
    });
  }

  async forRun(workspaceId: string, runId: string) {
    const rows = await this.prisma.cloudAgentRunQuestion.findMany({
      where: { workspaceId, runId },
      orderBy: [{ askedAt: 'asc' }, { id: 'asc' }],
    });
    const savers = [
      ...new Set(rows.flatMap((row) => asSlots(row).flatMap((slot) => (slot?.answeredBy ? [slot.answeredBy] : [])))),
    ];
    const members = savers.length
      ? await this.prisma.workspaceMember.findMany({
          where: { workspaceId, userId: { in: savers } },
          select: { userId: true, email: true },
        })
      : [];
    const emails = new Map(members.map((member) => [member.userId, member.email]));
    const drafts = await draftsAskedAbout(this.prisma, workspaceId, runId);
    return rows.map((row) => projectQuestion(row, emails, drafts.get(row.requestId) ?? null));
  }
}

/** Locks the run, then reads the question: every write to an open question holds that lock. */
async function openQuestion(
  tx: Tx,
  workspaceId: string,
  runId: string,
  requestId: string,
  kind?: QuestionKind,
  reachable?: (tx: Tx) => Promise<boolean>,
): Promise<{ run: CloudAgentRun; row: CloudAgentRunQuestion }> {
  const run = await lockRun(tx, workspaceId, runId);
  if (!run || (reachable && !(await reachable(tx)))) {
    throw cloudAgentRunError(CloudAgentRunErrorCode.RunNotFound, 'Agent run not found', HttpStatus.NOT_FOUND);
  }
  const row = await tx.cloudAgentRunQuestion.findFirst({
    where: { workspaceId, runId, requestId, ...(kind ? { kind } : {}) },
  });
  if (!row) throw questionNotFound();
  if (isTerminalRunStatus(run.status)) {
    throw cloudAgentRunError(CloudAgentRunErrorCode.RunTerminal, 'The run has already ended');
  }
  if (row.state !== QuestionState.Open) throw alreadyAnswered(row);
  return { run, row };
}

/** Answers an open question and resumes the run: every slot filled, or `saveInPart`'s with some left empty. */
async function completeAnswer(
  tx: Tx,
  run: CloudAgentRun,
  row: CloudAgentRunQuestion,
  slots: (AnswerSlot | null)[],
  actorId: string,
  at: Date,
): Promise<void> {
  const claimed = await tx.cloudAgentRunQuestion.updateMany({
    where: { id: row.id, state: QuestionState.Open },
    data: {
      state: QuestionState.Answered,
      answers: slots as unknown as Prisma.InputJsonArray,
      answeredAt: at,
      answeredBy: actorId,
    },
  });
  if (claimed.count !== 1) throw alreadyAnswered(row);
  const answered = await tx.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id: row.id } });

  const resumed = await setRunStatus(tx, run, activeStatusOf(row.phase), at, {}, [
    {
      type: ServerEventType.QuestionResolved,
      payload: { requestId: row.requestId, state: QuestionState.Answered, answeredBy: actorId },
    },
  ]);
  if (row.kind === QuestionKind.RepositoryRequest) await applyRepositoryDecision(tx, resumed, answered, at);
  // While the asking turn is still completing, its completion queues the resume turn instead.
  await queueResumeTurn(tx, resumed, answered, at);
}

function questionNotFound() {
  return cloudAgentRunError(CloudAgentRunErrorCode.QuestionNotFound, 'Question not found', HttpStatus.NOT_FOUND);
}

function alreadyAnswered(row: CloudAgentRunQuestion) {
  return cloudAgentRunError(
    CloudAgentRunErrorCode.QuestionAlreadyAnswered,
    savedInPart(row)
      ? 'The answers saved so far were already handed to the run, and this request takes no more. A question left without an answer returns when the run asks it again.'
      : 'This question has already been answered',
  );
}
