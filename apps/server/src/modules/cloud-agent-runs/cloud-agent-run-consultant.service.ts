import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { RepositoryMode } from '@coredoc/core/agent-runner';
import { PrismaService } from '../../database/prisma.service.js';
import type { CloudAgentRunQuestion, Prisma } from '../../generated/prisma/client.js';
import {
  CloudAgentRunQuestionService,
  consultantIndexes,
  openSlotsOutside,
  projectQuestion,
  savedAnswers,
} from './cloud-agent-run-questions.service.js';
import type { QuestionAnswer, SaveAnswerInput } from './cloud-agent-runs.contract.js';
import { consultantOptions } from './consultant-options.js';
import {
  assignedConsultants,
  CONSULTANT_ROLE,
  type ConsultantViewer,
  RUN_RESOURCE,
  visibleRunIds,
} from './run-consultants.js';
import {
  cloudAgentRunError,
  CloudAgentRunErrorCode,
  QuestionAudience,
  QuestionKind,
  QuestionState,
} from './run-states.js';
import { lockRun } from './run-transitions.js';
import { usesRepositories } from './run-workflow.js';

/** Only runs whose workflow works on no repository; the shape is the run's copy from its start. */
const NO_REPOSITORY: Prisma.CloudAgentRunWhereInput = {
  workflowShape: { path: ['repositories'], equals: RepositoryMode.None },
};

/** The clarification states a consultant sees; `auto_answered` ones stay hidden. */
const VISIBLE_STATES = [QuestionState.Open, QuestionState.Answered, QuestionState.Cancelled];

/** Open records the consultant answers in: clarifications holding at least one of the consultant's questions. */
const CONSULTANT_RECORDS = {
  kind: QuestionKind.Clarification,
  questions: { array_contains: [{ audience: QuestionAudience.Consultant }] },
} satisfies Prisma.CloudAgentRunQuestionWhereInput;

/**
 * Records the consultant sees: every closed clarification, whole, as the run's history, and the
 * open ones that hold at least one of the consultant's questions.
 */
const VISIBLE_RECORDS = {
  kind: QuestionKind.Clarification,
  OR: [
    { state: { in: [QuestionState.Answered, QuestionState.Cancelled] } },
    { state: QuestionState.Open, questions: CONSULTANT_RECORDS.questions },
  ],
} satisfies Prisma.CloudAgentRunQuestionWhereInput;

const RUN_FIELDS = { id: true, displayTitle: true, issueTitle: true, createdAt: true, updatedAt: true } as const;

type ConsultantRunRow = {
  id: string;
  displayTitle: string | null;
  issueTitle: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** What a consultant may see of a run: its name and times, never its issue, repositories or spend. */
function projectRun(run: ConsultantRunRow) {
  return {
    id: run.id,
    name: run.displayTitle ?? run.issueTitle,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
  };
}

/** An answer with the labels the consultant was shown; typed text is left as it is. */
function shownAnswer(answer: QuestionAnswer, toShown: Map<string, string>): QuestionAnswer {
  return { ...answer, labels: answer.labels.map((label) => toShown.get(label) ?? label) };
}

/**
 * A record as the consultant sees it. An open one shows only the consultant's questions, each with
 * its index in the record, answers aligned to them, and how many of the record's other questions
 * are still open. A closed one shows every question. Options are mixed and unmarked
 * (consultant-options.ts), answers in the same labels.
 */
function projectRecord(row: CloudAgentRunQuestion) {
  const { requestId, state, questions, askedAt, answeredAt } = projectQuestion(row);
  const indexes = row.state === QuestionState.Open ? consultantIndexes(row) : questions.map((_, index) => index);
  const answers = savedAnswers(row);
  const views = indexes.map((index) => consultantOptions(requestId, index, questions[index]!));
  return {
    requestId,
    state,
    questions: indexes.map((index, i) => {
      const { audience: _audience, ...question } = questions[index]!;
      return { index, ...question, options: views[i]!.options };
    }),
    answers:
      answers &&
      indexes.map((index, i) => {
        const answer = answers[index];
        return answer ? shownAnswer(answer, views[i]!.toShown) : null;
      }),
    otherOpen: openSlotsOutside(row, indexes),
    askedAt,
    answeredAt,
  };
}

function waitsForConsultant(row: CloudAgentRunQuestion): boolean {
  const saved = savedAnswers(row);
  return consultantIndexes(row).some((index) => !saved?.[index]);
}

@Injectable()
export class CloudAgentRunConsultantService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly answers: CloudAgentRunQuestionService,
  ) {}

  async list(workspaceId: string, viewer: ConsultantViewer, limit: number, offset: number) {
    const rows = await this.prisma.cloudAgentRun.findMany({
      where: {
        workspaceId,
        ...(await this.visibleRuns(workspaceId, viewer)),
        ...NO_REPOSITORY,
        questions: { some: VISIBLE_RECORDS },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      skip: offset,
      select: RUN_FIELDS,
    });
    const page = rows.slice(0, limit);
    const runIds = page.map((run) => run.id);
    const [open, cancelled] = await Promise.all([
      this.prisma.cloudAgentRunQuestion.findMany({
        where: { ...CONSULTANT_RECORDS, workspaceId, runId: { in: runIds }, state: QuestionState.Open },
      }),
      this.prisma.cloudAgentRunQuestion.groupBy({
        by: ['runId'],
        where: { kind: QuestionKind.Clarification, workspaceId, runId: { in: runIds }, state: QuestionState.Cancelled },
        _count: { _all: true },
      }),
    ]);
    // Open for the consultant only while one of its own questions is unsaved; the team's do not count.
    const waiting = open.filter(waitsForConsultant);
    return {
      runs: page.map((run) => ({
        ...projectRun(run),
        openQuestions: waiting.filter((row) => row.runId === run.id).length,
        unansweredQuestions: cancelled.find((row) => row.runId === run.id)?._count._all ?? 0,
      })),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }

  async questions(workspaceId: string, viewer: ConsultantViewer, runId: string) {
    const run = await this.prisma.cloudAgentRun.findFirst({
      where: { AND: [{ id: runId, workspaceId, ...NO_REPOSITORY }, await this.visibleRuns(workspaceId, viewer)] },
      select: RUN_FIELDS,
    });
    if (!run) throw runNotFound();
    const rows = await this.prisma.cloudAgentRunQuestion.findMany({
      where: { ...VISIBLE_RECORDS, workspaceId, runId },
      orderBy: [{ askedAt: 'desc' }, { id: 'desc' }],
    });
    return { run: projectRun(run), records: rows.map(projectRecord) };
  }

  /**
   * Saves the answer to one of the consultant's questions. Whether the question at `index` is the
   * consultant's is checked again under the run lock, so a question taken back meanwhile is refused.
   */
  async saveAnswer(
    workspaceId: string,
    runId: string,
    requestId: string,
    index: number,
    viewer: ConsultantViewer,
    { final, ...answer }: SaveAnswerInput,
  ) {
    const runs = await this.visibleRuns(workspaceId, viewer);
    const [visibleRun, visible] = await Promise.all([
      this.prisma.cloudAgentRun.findFirst({
        where: { AND: [{ id: runId, workspaceId, ...NO_REPOSITORY }, runs] },
        select: { id: true },
      }),
      this.prisma.cloudAgentRunQuestion.findFirst({
        where: { ...CONSULTANT_RECORDS, workspaceId, runId, requestId, state: { in: VISIBLE_STATES } },
      }),
    ]);
    if (!visibleRun) throw runNotFound();
    if (!visible) {
      throw cloudAgentRunError(CloudAgentRunErrorCode.QuestionNotFound, 'Question not found', HttpStatus.NOT_FOUND);
    }
    // The consultant answers in the labels it was shown; the agent and the checks use the stored ones.
    // Questions never change once asked, so the mapping read here holds under the lock too.
    const asked = projectQuestion(visible).questions[index];
    const stored = asked
      ? {
          ...answer,
          labels: answer.labels.map((label) => consultantOptions(requestId, index, asked).toStored.get(label) ?? label),
        }
      : answer;
    try {
      await this.answers.saveAnswer(workspaceId, runId, requestId, index, viewer.id, stored, final, {
        kind: QuestionKind.Clarification,
        audience: QuestionAudience.Consultant,
        // Again under the run lock, which unassign also takes: an unassign that came first is honoured.
        reachable: async (tx) => {
          const ids = await visibleRunIds(tx, workspaceId, viewer);
          return ids === null || ids.includes(runId);
        },
      });
    } catch (error) {
      throw (await this.closedWithoutAnswer(error, workspaceId, requestId)) ?? error;
    }
    return this.questions(workspaceId, viewer, runId);
  }

  /** Every run for a workspace manager; only the runs it is assigned to for a consultant. */
  private async visibleRuns(workspaceId: string, viewer: ConsultantViewer): Promise<Prisma.CloudAgentRunWhereInput> {
    const ids = await visibleRunIds(this.prisma, workspaceId, viewer);
    return ids === null ? {} : { id: { in: ids } };
  }

  async consultants(workspaceId: string, runId: string) {
    await this.findRun(workspaceId, runId);
    return { consultants: await assignedConsultants(this.prisma, workspaceId, runId) };
  }

  /**
   * Assigns a member whose workspace role is consultant; assigning twice changes nothing. Assign and
   * unassign hold the run lock, as a consultant's save does, so the two never interleave.
   */
  async assign(workspaceId: string, runId: string, userId: string) {
    await this.prisma.$transaction(async (tx) => {
      const run = await lockRun(tx, workspaceId, runId);
      if (!run) throw runNotFound();
      if (usesRepositories(run)) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.RunUsesRepositories,
          'Only a run that works on no repository can have consultants.',
        );
      }
      const member = await tx.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId, userId } },
        select: { userId: true },
      });
      if (!member) {
        throw cloudAgentRunError(CloudAgentRunErrorCode.MemberNotFound, 'Member not found', HttpStatus.NOT_FOUND);
      }
      // The role row is locked: a role change, which drops run bindings, waits for this binding or comes first.
      const [role] = await tx.$queryRaw<Array<{ role: string }>>`
        SELECT role FROM access_bindings
        WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId} AND resource_type = 'workspace'
        FOR UPDATE`;
      if (role?.role !== CONSULTANT_ROLE) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.NotAConsultant,
          'Only a member whose role is consultant can be assigned to a run.',
          HttpStatus.BAD_REQUEST,
        );
      }
      await tx.accessBinding.createMany({
        data: [{ workspaceId, userId, role: CONSULTANT_ROLE, resourceType: RUN_RESOURCE, resourceId: runId }],
        skipDuplicates: true,
      });
    });
    return this.consultants(workspaceId, runId);
  }

  /** Removing a consultant who is not assigned changes nothing. */
  async unassign(workspaceId: string, runId: string, userId: string) {
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockRun(tx, workspaceId, runId))) throw runNotFound();
      await tx.accessBinding.deleteMany({
        where: { workspaceId, userId, resourceType: RUN_RESOURCE, resourceId: runId },
      });
    });
    return this.consultants(workspaceId, runId);
  }

  private async findRun(workspaceId: string, runId: string) {
    const run = await this.prisma.cloudAgentRun.findFirst({
      where: { id: runId, workspaceId },
      select: { id: true, workflowShape: true },
    });
    if (!run) throw runNotFound();
    return run;
  }

  /** The shared answer path reports a cancelled question as already answered; say what happened instead. */
  private async closedWithoutAnswer(error: unknown, workspaceId: string, requestId: string) {
    if (!(error instanceof HttpException)) return null;
    const body = error.getResponse() as { code?: string };
    if (body.code !== CloudAgentRunErrorCode.QuestionAlreadyAnswered) return null;
    const row = await this.prisma.cloudAgentRunQuestion.findFirst({
      where: { workspaceId, requestId },
      select: { state: true },
    });
    return row?.state === QuestionState.Cancelled
      ? cloudAgentRunError(CloudAgentRunErrorCode.QuestionAlreadyAnswered, 'This question was closed without an answer')
      : null;
  }
}

function runNotFound() {
  return cloudAgentRunError(CloudAgentRunErrorCode.RunNotFound, 'Agent run not found', HttpStatus.NOT_FOUND);
}
