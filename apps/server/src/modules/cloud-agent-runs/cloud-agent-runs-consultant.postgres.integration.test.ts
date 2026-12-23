import { seedMembers } from '../../database/seed-members.test-support.js';
import '../../config/load-env.js';
import { createHash } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeliveryKind, PhaseGate, RepositoryMode, type WorkflowShape } from '@coredoc/core/agent-runner';
import { AuthService } from '../../auth/auth.service.js';
import { ControlPlaneService } from '../../database/control-plane.service.js';
import { buildPrismaAdapter } from '../../database/create-prisma-client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { PrismaClient } from '../../generated/prisma/client.js';
import { CloudAgentRunConsultantService } from './cloud-agent-run-consultant.service.js';
import { CloudAgentRunWorkflows } from './cloud-agent-run-workflows.service.js';
import {
  answerForTurn,
  CloudAgentRunQuestionService,
  recordQuestion,
  undeliveredClosedBatch,
} from './cloud-agent-run-questions.service.js';
import { DECLINE_REPOSITORY } from './cloud-agent-run-repository-requests.service.js';
import { QuestionAudience, RunFailureCode } from './run-states.js';
import { failRun, lockRun } from './run-transitions.js';
import { CloudAgentRunsConsultantController } from './cloud-agent-runs-consultant.controller.js';
import { shuffledOrder } from './consultant-options.js';
import { DEFAULT_WORKFLOW } from './cloud-agent-runs.test-support.js';

const TEST_DATABASE_URL = process.env.CLOUD_AGENT_RUNS_TEST_DATABASE_URL ?? '';
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const user = (role: string) => ({ id: `${RUN}-${role}`, email: `${role}@example.test`, role });
const OWNER = user('owner');
const ADMIN = user('admin');
const MEMBER = user('member');
const PRODUCT = user('product');
const SUPPORT = user('support');
const CONSULTANT = user('consultant');
/** A second consultant, assigned to no run unless a test says so. */
const UNASSIGNED = { id: `${RUN}-consultant-2`, email: 'consultant-2@example.test', role: 'consultant' };
/** A consultant assigned to only some runs, for paging. */
const PAGER = { id: `${RUN}-consultant-pager`, email: 'consultant-pager@example.test', role: 'consultant' };
const USERS = [OWNER, ADMIN, MEMBER, PRODUCT, SUPPORT, CONSULTANT, UNASSIGNED, PAGER];

const NO_REPOSITORY: WorkflowShape = {
  id: 'review',
  title: 'Review',
  repositories: RepositoryMode.None,
  delivery: DeliveryKind.None,
  phases: [
    { id: 'questions', gate: PhaseGate.Acceptance },
    { id: 'report', gate: PhaseGate.None },
  ],
};

const LAYOUT = {
  header: 'Layout',
  options: [
    { label: 'Compact', description: 'One line per item' },
    { label: 'Detailed', description: 'One section per item' },
  ],
  multiSelect: false,
};

/** Stored as the runner records it: the text keeps the tag the agent wrote. */
const ASKED = [{ question: 'Which layout applies? [consultant]', ...LAYOUT, audience: 'consultant' }];
/** A question for the team only. */
const TEAM_ASKED = [{ question: 'Which layout applies?', ...LAYOUT }];
/** `ASKED` as the consultant sees it; the options come in an order mixed per question. */
const SHOWN = [
  {
    index: 0,
    question: 'Which layout applies?',
    ...LAYOUT,
    options: expect.arrayContaining(LAYOUT.options.map((option) => expect.objectContaining(option))),
  },
];

const RUN_KEYS = ['createdAt', 'id', 'name', 'openQuestions', 'unansweredQuestions', 'updatedAt'];
const RECORD_KEYS = ['answeredAt', 'answers', 'askedAt', 'label', 'otherOpen', 'questions', 'requestId', 'state'];

describe.skipIf(!TEST_DATABASE_URL)('consultant runs API (PostgreSQL integration)', () => {
  let prisma: PrismaClient;
  let pool: ReturnType<typeof buildPrismaAdapter>;
  let previousDatabaseUrl: string | undefined;
  let app: INestApplication;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let seed = 0;

  /** Runs of `workspaceId`, oldest first: each a minute after the previous; `CONSULTANT` is assigned to each. */
  const base = new Date('2026-11-01T10:00:00.000Z');
  async function createRun(
    shape: WorkflowShape,
    issueTitle: string | null = null,
    inWorkspace = workspaceId,
    status = 'done',
    assigned: { id: string }[] = inWorkspace === workspaceId ? [CONSULTANT] : [],
  ) {
    seed += 1;
    const run = await prisma.cloudAgentRun.create({
      data: {
        workspaceId: inWorkspace,
        jiraIssueId: `${RUN}-${seed}`,
        issueKey: `ACME-${seed}`,
        issueTitle,
        trigger: 'manual',
        startedBy: OWNER.id,
        runOwnerId: OWNER.id,
        status,
        phase: status === 'done' ? shape.phases.at(-1)!.id : shape.phases[0]!.id,
        scopeQuestionsPolicy: 'pause',
        scopeAcceptancePolicy: 'required',
        runOrdinal: 1,
        branch: `coredoc/ACME-${seed}`,
        workflow: shape.id,
        workflowShape: shape as never,
        sessionIds: {},
        maxSpendUsd: 10,
        maxActiveSeconds: 3600,
        waitingLimitSeconds: 3600,
        maxTurnDurationSeconds: 600,
        maxRepositories: 3,
        createdAt: new Date(base.getTime() + seed * 60_000),
      },
    });
    await assign(run.id, assigned, inWorkspace);
    return run;
  }

  async function assign(runId: string, consultants: { id: string }[], inWorkspace = workspaceId) {
    await prisma.accessBinding.createMany({
      data: consultants.map(({ id }) => ({
        workspaceId: inWorkspace,
        userId: id,
        role: 'consultant',
        resourceType: 'agent_run',
        resourceId: runId,
      })),
    });
  }

  async function ask(runId: string, kind: string, state: string, minutes: number, questions: object[] = ASKED) {
    const askedAt = new Date(base.getTime() + minutes * 60_000);
    const answered = state === 'answered' || state === 'auto_answered';
    return prisma.cloudAgentRunQuestion.create({
      data: {
        workspaceId,
        runId,
        kind,
        phase: kind === 'repository_request' ? 'scope' : 'questions',
        state,
        toolUseId: `tool-${minutes}`,
        questions,
        answers: answered ? [{ labels: ['Detailed'] }] : undefined,
        askedAt,
        answeredAt: answered ? new Date(askedAt.getTime() + 1_000) : null,
        answeredBy: state === 'answered' ? OWNER.id : null,
      },
    });
  }

  beforeAll(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    pool = buildPrismaAdapter();
    prisma = new PrismaClient({ adapter: pool?.adapter } as never);
    await prisma.$connect();

    workspaceId = (await prisma.workspace.create({ data: { name: `acme-${RUN}`, slug: `acme-${RUN}` } })).id;
    otherWorkspaceId = (
      await prisma.workspace.create({ data: { name: `acme-other-${RUN}`, slug: `acme-other-${RUN}` } })
    ).id;
    await seedMembers(
      prisma,
      USERS.map(({ id, email, role }) => ({ workspaceId, userId: id, email, role })),
    );

    const users = new Map(USERS.map((u) => [u.id, { id: u.id, email: u.email }]));
    const moduleRef = await Test.createTestingModule({
      controllers: [CloudAgentRunsConsultantController],
      providers: [
        { provide: PrismaService, useValue: prisma as unknown as PrismaService },
        ControlPlaneService,
        CloudAgentRunConsultantService,
        CloudAgentRunQuestionService,
        CloudAgentRunWorkflows,
        {
          provide: AuthService,
          useValue: {
            async verifyAccessToken(token: string) {
              const found = users.get(token.replace(/^jwt:/, ''));
              if (!found) throw new Error('unknown test user');
              return found;
            },
          },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    // Listen on loopback: left to supertest, each request binds the wildcard on a random port, and a
    // request to 127.0.0.1 on that port goes to another process already listening there, which answers 404.
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    for (const id of [workspaceId, otherWorkspaceId]) {
      if (id) await prisma.workspace.delete({ where: { id } }).catch(() => undefined);
    }
    await prisma.$disconnect();
    if (pool?.pool) await pool.pool.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  const get = (path: string, as: { id: string } = CONSULTANT, inWorkspace = workspaceId) =>
    request(app.getHttpServer())
      .get(`/api/v1/workspaces/${inWorkspace}/consultant-runs${path}`)
      .set('Authorization', `Bearer jwt:${as.id}`);

  it('lists only runs on no repository that hold a question for the consultant, newest first, with their counts', async () => {
    const older = await createRun(NO_REPOSITORY, 'Report layout');
    const onRepository = await createRun(DEFAULT_WORKFLOW, 'Order exports');
    const teamOnly = await createRun(NO_REPOSITORY, 'Team only');
    const newer = await createRun(NO_REPOSITORY);
    const elsewhere = await createRun(NO_REPOSITORY, 'Elsewhere', otherWorkspaceId);
    // A run holds at most one open question of either kind.
    await ask(older.id, 'clarification', 'open', 1);
    await ask(older.id, 'clarification', 'cancelled', 2);
    await ask(older.id, 'clarification', 'cancelled', 3);
    await ask(older.id, 'clarification', 'answered', 4);
    await ask(older.id, 'clarification', 'auto_answered', 5);
    await ask(older.id, 'repository_request', 'cancelled', 6);
    await ask(older.id, 'clarification', 'cancelled', 7, TEAM_ASKED);
    await ask(onRepository.id, 'clarification', 'open', 8);
    await ask(teamOnly.id, 'clarification', 'open', 9, TEAM_ASKED);
    const teamClosed = await createRun(NO_REPOSITORY, 'Team closed');
    await ask(teamClosed.id, 'clarification', 'answered', 12, TEAM_ASKED);
    await ask(newer.id, 'clarification', 'answered', 10);
    await ask(newer.id, 'repository_request', 'open', 11);
    await prisma.cloudAgentRunQuestion.create({
      data: {
        workspaceId: otherWorkspaceId,
        runId: elsewhere.id,
        kind: 'clarification',
        phase: 'questions',
        state: 'open',
        questions: ASKED,
        askedAt: new Date(),
      },
    });

    const { body } = await get('').expect(200);

    expect(body).toEqual({
      runs: [
        {
          id: newer.id,
          name: null,
          createdAt: newer.createdAt.toISOString(),
          updatedAt: newer.updatedAt.toISOString(),
          openQuestions: 0,
          unansweredQuestions: 0,
        },
        {
          id: older.id,
          name: 'Report layout',
          createdAt: older.createdAt.toISOString(),
          updatedAt: older.updatedAt.toISOString(),
          openQuestions: 1,
          unansweredQuestions: 2,
        },
      ],
      nextOffset: null,
    });
    for (const run of body.runs) expect(Object.keys(run).sort()).toEqual(RUN_KEYS);
  });

  it('pages with limit and offset', async () => {
    const all = (await get('').expect(200)).body.runs.map((run: { id: string }) => run.id);
    expect(all.length).toBeGreaterThanOrEqual(2);

    const first = await get('?limit=1').expect(200);
    expect(first.body.runs.map((run: { id: string }) => run.id)).toEqual([all[0]]);
    expect(first.body.nextOffset).toBe(1);

    const last = await get(`?limit=1&offset=${all.length - 1}`).expect(200);
    expect(last.body.runs.map((run: { id: string }) => run.id)).toEqual([all.at(-1)]);
    expect(last.body.nextOffset).toBeNull();

    await get('?limit=0').expect(400);
    await get('?limit=101').expect(400);
    await get('?offset=-1').expect(400);
  });

  it("returns a run's records for the consultant newest first, without auto-answered ones, repository requests or the team's records, open or closed", async () => {
    const run = await createRun(NO_REPOSITORY, 'Export schedule');
    const open = await ask(run.id, 'clarification', 'open', 30);
    const answered = await ask(run.id, 'clarification', 'answered', 20);
    const cancelled = await ask(run.id, 'clarification', 'cancelled', 10);
    await ask(run.id, 'clarification', 'auto_answered', 40);
    await ask(run.id, 'repository_request', 'cancelled', 50);
    await ask(run.id, 'clarification', 'answered', 5, TEAM_ASKED);
    await ask(run.id, 'clarification', 'cancelled', 4, TEAM_ASKED);

    const { body } = await get(`/${run.id}/questions`).expect(200);

    expect(body.run).toEqual({
      id: run.id,
      name: 'Export schedule',
      // The run has ended.
      active: false,
      createdAt: run.createdAt.toISOString(),
      updatedAt: run.updatedAt.toISOString(),
    });
    expect(body.records.map((record: { requestId: string }) => record.requestId)).toEqual([
      open.requestId,
      answered.requestId,
      cancelled.requestId,
    ]);
    expect(body.records[1]).toEqual({
      requestId: answered.requestId,
      state: 'answered',
      label: null,
      questions: SHOWN,
      answers: [{ labels: ['Detailed'] }],
      otherOpen: 0,
      askedAt: answered.askedAt.toISOString(),
      answeredAt: answered.answeredAt!.toISOString(),
    });
    expect(body.records[0]).toMatchObject({ state: 'open', answers: null, answeredAt: null });
    expect(Object.keys(body).sort()).toEqual(['records', 'run']);
    expect(Object.keys(body.run).sort()).toEqual(['active', 'createdAt', 'id', 'name', 'updatedAt']);
    for (const record of body.records) expect(Object.keys(record).sort()).toEqual(RECORD_KEYS);
  });

  it('answers 404 for a run on a repository and for a run of another workspace', async () => {
    const onRepository = await createRun(DEFAULT_WORKFLOW, 'Order exports');
    await ask(onRepository.id, 'clarification', 'open', 60);
    const elsewhere = await createRun(NO_REPOSITORY, 'Elsewhere', otherWorkspaceId);

    const repositoryRun = await get(`/${onRepository.id}/questions`).expect(404);
    const foreignRun = await get(`/${elsewhere.id}/questions`).expect(404);
    const missing = await get(`/00000000-0000-4000-8000-000000000000/questions`).expect(404);
    expect(repositoryRun.body).toEqual(missing.body);
    expect(foreignRun.body).toEqual(missing.body);
  });

  it('admits consultant, admin, owner and product; refuses member, support and non-members', async () => {
    const run = await createRun(NO_REPOSITORY);
    for (const as of [CONSULTANT, ADMIN, OWNER, PRODUCT]) {
      await get('', as).expect(200);
      await get(`/${run.id}/questions`, as).expect(200);
    }
    for (const as of [MEMBER, SUPPORT]) {
      await get('', as).expect(403);
      await get(`/${run.id}/questions`, as).expect(403);
    }
    await get('', CONSULTANT, otherWorkspaceId).expect(403);
  });

  describe('saving one answer at a time', () => {
    const TWO = [
      ASKED[0]!,
      {
        question: 'Which formats apply? [consultant]',
        audience: 'consultant',
        header: 'Formats',
        options: [
          { label: 'CSV', description: 'Comma separated' },
          { label: 'JSON', description: 'Structured' },
        ],
        multiSelect: true,
      },
    ];

    const save = (runId: string, requestId: string, index: number | string, body: object, as = CONSULTANT) =>
      request(app.getHttpServer())
        .put(`/api/v1/workspaces/${workspaceId}/consultant-runs/${runId}/questions/${requestId}/answers/${index}`)
        .set('Authorization', `Bearer jwt:${as.id}`)
        .send(body);

    async function twoQuestions(shape: WorkflowShape = NO_REPOSITORY) {
      const run = await createRun(shape, 'Archive policy', workspaceId, 'awaiting_answer');
      const question = await prisma.cloudAgentRunQuestion.create({
        data: {
          workspaceId,
          runId: run.id,
          kind: 'clarification',
          phase: 'questions',
          state: 'open',
          toolUseId: `tool-two-${seed}`,
          questions: TWO,
          askedAt: new Date(base.getTime() + (300 + seed) * 60_000),
        },
      });
      return { run, question };
    }

    const stored = (id: string) => prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id } });
    const turns = (runId: string) => prisma.cloudAgentRunTurn.findMany({ where: { runId } });
    const status = async (runId: string) =>
      (await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: runId } })).status;

    it('keeps a partly answered question open and the run waiting, showing the saved slot without stamps', async () => {
      const { run, question } = await twoQuestions();

      const { body } = await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);

      expect(body.records).toEqual([
        expect.objectContaining({
          requestId: question.requestId,
          state: 'open',
          answers: [{ labels: ['Compact'] }, null],
        }),
      ]);
      expect(JSON.stringify(body)).not.toContain(CONSULTANT.id);
      expect(JSON.stringify(body)).not.toContain('answeredBy');
      const row = await stored(question.id);
      expect(row.state).toBe('open');
      expect(row.answers).toEqual([
        { labels: ['Compact'], answeredBy: CONSULTANT.id, answeredAt: expect.any(String) },
        null,
      ]);
      expect(await status(run.id)).toBe('awaiting_answer');
      expect(await turns(run.id)).toEqual([]);
    });

    it('overwrites a saved slot while the question is open', async () => {
      const { run, question } = await twoQuestions();
      await save(run.id, question.requestId, 1, { labels: ['CSV'], final: false }).expect(200);

      await save(run.id, question.requestId, 1, { labels: ['JSON'], other: 'XML', final: false }).expect(200);

      expect((await stored(question.id)).answers).toEqual([
        null,
        { labels: ['JSON'], other: 'XML', answeredBy: CONSULTANT.id, answeredAt: expect.any(String) },
      ]);
    });

    it('the save that fills the last slot answers the question and resumes the run once, as a whole answer would', async () => {
      const { run, question } = await twoQuestions();
      await save(run.id, question.requestId, 1, { labels: ['CSV', 'JSON'], final: false }).expect(200);

      const { body } = await save(run.id, question.requestId, 0, { labels: ['Detailed'], final: true }).expect(200);

      expect(body.records[0]).toMatchObject({
        state: 'answered',
        answers: [{ labels: ['Detailed'] }, { labels: ['CSV', 'JSON'] }],
      });
      const row = await stored(question.id);
      expect(row).toMatchObject({ state: 'answered', answeredBy: CONSULTANT.id });
      expect(row.answeredAt).not.toBeNull();
      expect(await status(run.id)).toBe('running');
      const queued = await turns(run.id);
      expect(queued).toHaveLength(1);
      expect(row.resumeTurnId).toBe(queued[0]!.id);
      expect(queued[0]!.inputText).toBe(
        [
          'A person answered your question in Coredoc:',
          '- Which layout applies? [consultant] Detailed',
          '- Which formats apply? [consultant] CSV, JSON',
          '',
          'Continue where you stopped.',
        ].join('\n'),
      );
      await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(409);
    });

    it('two concurrent saves of the last slot: one answers, the other is refused, one resume turn', async () => {
      const { run, question } = await twoQuestions();
      await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);

      const results = await Promise.all([
        save(run.id, question.requestId, 1, { labels: ['CSV'], final: true }),
        save(run.id, question.requestId, 1, { labels: ['JSON'], final: true }),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
      expect(await turns(run.id)).toHaveLength(1);
      expect((await stored(question.id)).state).toBe('answered');
    });

    it("refuses the team's whole answer over the consultant's saved slot, keeping it", async () => {
      const { run, question } = await twoQuestions();
      await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);

      await expect(
        app
          .get(CloudAgentRunQuestionService)
          .answer(workspaceId, run.id, question.requestId, ADMIN.id, [{ labels: ['Detailed'] }, { labels: ['JSON'] }]),
      ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'QUESTION_ANSWER_BY_SLOT' }) });

      const row = await stored(question.id);
      expect(row.state).toBe('open');
      expect(row.answers).toEqual([expect.objectContaining({ labels: ['Compact'], answeredBy: CONSULTANT.id }), null]);
      expect(await turns(run.id)).toEqual([]);
    });

    it('refuses a save after the question was closed without an answer', async () => {
      const { run, question } = await twoQuestions();
      await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);
      await prisma.cloudAgentRunQuestion.update({ where: { id: question.id }, data: { state: 'cancelled' } });

      const refused = await save(run.id, question.requestId, 1, { labels: ['CSV'], final: true }).expect(409);

      expect(refused.body.message).toBe('This question was closed without an answer');
    });

    it.each([
      ['an index that is no number', 'first', { labels: ['CSV'], final: false }],
      ['an option the question does not offer', 0, { labels: ['CSV'], final: false }],
      ['two options of a single-choice question', 0, { labels: ['Compact', 'Detailed'], final: false }],
      ['no answer at all', 1, { labels: [], final: false }],
      ['an empty body', 0, {}],
      ['no final flag', 0, { labels: ['Compact'] }],
    ])('refuses %s with 400 and saves nothing', async (_name, index, body) => {
      const { run, question } = await twoQuestions();

      await save(run.id, question.requestId, index, body).expect(400);

      expect((await stored(question.id)).answers).toBeNull();
    });

    it('answers 404 for a run on a repository and for a repository request; member is refused', async () => {
      const onRepository = await twoQuestions(DEFAULT_WORKFLOW);
      const refused = await save(onRepository.run.id, onRepository.question.requestId, 0, {
        labels: ['Compact'],
        final: false,
      }).expect(404);
      expect(refused.body.code).toBe('RUN_NOT_FOUND');

      const run = await createRun(NO_REPOSITORY, 'Archive policy', workspaceId, 'awaiting_answer');
      const repositoryRequest = await ask(run.id, 'repository_request', 'open', 400 + seed);
      const hidden = await save(run.id, repositoryRequest.requestId, 0, {
        labels: [DECLINE_REPOSITORY],
        final: true,
      }).expect(404);
      expect(hidden.body.code).toBe('QUESTION_NOT_FOUND');

      const { run: open, question } = await twoQuestions();
      await save(open.id, question.requestId, 0, { labels: ['Compact'], final: false }, MEMBER).expect(403);
      expect((await stored(question.id)).answers).toBeNull();
      expect((await stored(onRepository.question.id)).answers).toBeNull();
      expect((await stored(repositoryRequest.id)).state).toBe('open');
    });

    it('refuses, saving nothing, a final save while another slot is empty, and a non-final save that would complete', async () => {
      const { run, question } = await twoQuestions();

      const early = await save(run.id, question.requestId, 0, { labels: ['Compact'], final: true }).expect(409);
      expect(early.body).toMatchObject({
        code: 'QUESTION_SLOTS_CHANGED',
        message: 'The saved answers of this group changed. Check them and submit again.',
      });
      expect((await stored(question.id)).answers).toBeNull();

      await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);
      const late = await save(run.id, question.requestId, 1, { labels: ['CSV'], final: false }).expect(409);
      expect(late.body.code).toBe('QUESTION_SLOTS_CHANGED');
      const row = await stored(question.id);
      expect(row.state).toBe('open');
      expect(row.answers).toEqual([expect.objectContaining({ labels: ['Compact'] }), null]);
      expect(await turns(run.id)).toEqual([]);

      // Overwriting a saved slot while another is empty is not final.
      await save(run.id, question.requestId, 0, { labels: ['Detailed'], final: true }).expect(409);
      await save(run.id, question.requestId, 0, { labels: ['Detailed'], final: false }).expect(200);
    });

    it('keeps both of two concurrent saves of different slots', async () => {
      const run = await createRun(NO_REPOSITORY, 'Archive policy', workspaceId, 'awaiting_answer');
      const third = { ...TWO[1]!, question: 'Which encodings apply?', header: 'Encodings' };
      const question = await prisma.cloudAgentRunQuestion.create({
        data: {
          workspaceId,
          runId: run.id,
          kind: 'clarification',
          phase: 'questions',
          state: 'open',
          questions: [...TWO, third],
          askedAt: new Date(),
        },
      });

      const results = await Promise.all([
        save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }),
        save(run.id, question.requestId, 2, { labels: ['JSON'], final: false }),
      ]);

      expect(results.map((result) => result.status)).toEqual([200, 200]);
      const row = await stored(question.id);
      expect(row.state).toBe('open');
      expect(row.answers).toEqual([
        expect.objectContaining({ labels: ['Compact'] }),
        null,
        expect.objectContaining({ labels: ['JSON'] }),
      ]);
    });

    it('answers 404 for a run of another workspace', async () => {
      const foreign = await createRun(NO_REPOSITORY, 'Elsewhere', otherWorkspaceId, 'awaiting_answer');
      const foreignQuestion = await prisma.cloudAgentRunQuestion.create({
        data: {
          workspaceId: otherWorkspaceId,
          runId: foreign.id,
          kind: 'clarification',
          phase: 'questions',
          state: 'open',
          questions: TWO,
          askedAt: new Date(),
        },
      });

      const refused = await save(foreign.id, foreignQuestion.requestId, 0, {
        labels: ['Compact'],
        final: false,
      }).expect(404);

      expect(refused.body.code).toBe('RUN_NOT_FOUND');
      expect((await stored(foreignQuestion.id)).answers).toBeNull();
    });

    it('when the waiting limit ends the run, the question is closed and still shows what was saved', async () => {
      const { run, question } = await twoQuestions();
      await save(run.id, question.requestId, 1, { labels: ['CSV'], final: false }).expect(200);

      // What the sweep does to a run whose waiting limit passed.
      await prisma.$transaction(async (tx) => {
        const locked = await lockRun(tx, workspaceId, run.id);
        await failRun(tx, locked!, RunFailureCode.WaitingExpired, null, new Date());
      });

      const { body } = await get(`/${run.id}/questions`).expect(200);
      expect(body.records).toEqual([
        expect.objectContaining({ state: 'cancelled', answers: [null, { labels: ['CSV'] }] }),
      ]);
      expect(JSON.stringify(body)).not.toContain(CONSULTANT.id);
      const refused = await save(run.id, question.requestId, 0, { labels: ['Compact'], final: true }).expect(409);
      expect(refused.body).toMatchObject({ code: 'RUN_TERMINAL', message: 'The run has already ended' });
      expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } })).failureCode).toBe(
        'waiting_expired',
      );
    });
  });

  describe('options as the consultant sees them', () => {
    const MARKED = [
      {
        question: 'Which layout applies? [consultant]',
        header: 'Layout',
        options: [
          { label: 'Compact (Recommended)', description: 'The recommended choice for small screens' },
          { label: 'Detailed', description: 'One section per item' },
          { label: 'Grid', description: 'Tiles' },
          { label: 'List', description: 'Rows' },
        ],
        multiSelect: false,
        audience: 'consultant',
      },
      {
        question: 'Which formats apply? [consultant]',
        header: 'Formats',
        options: [
          { label: 'CSV', description: 'Comma separated' },
          { label: 'JSON  ( recommended ) ', description: 'Structured' },
          { label: 'XML', description: 'Markup' },
        ],
        multiSelect: true,
        audience: 'consultant',
      },
    ];
    const save = (runId: string, requestId: string, index: number, body: object) =>
      request(app.getHttpServer())
        .put(`/api/v1/workspaces/${workspaceId}/consultant-runs/${runId}/questions/${requestId}/answers/${index}`)
        .set('Authorization', `Bearer jwt:${CONSULTANT.id}`)
        .send(body);
    const labels = (question: { options: Array<{ label: string }> }) => question.options.map((o) => o.label);

    async function marked(state = 'open', answers?: object[]) {
      const run = await createRun(NO_REPOSITORY, 'Report layout', workspaceId, 'awaiting_answer');
      const question = await prisma.cloudAgentRunQuestion.create({
        data: {
          workspaceId,
          runId: run.id,
          kind: 'clarification',
          phase: 'questions',
          state,
          toolUseId: `tool-marked-${seed}`,
          questions: MARKED,
          answers: answers ?? undefined,
          askedAt: new Date(base.getTime() + (1_200 + seed) * 60_000),
          answeredAt: state === 'answered' ? new Date() : null,
        },
      });
      return { run, question };
    }

    it('mixes the options per question, the same on every read, and shows no recommendation', async () => {
      const { run, question } = await marked();

      const first = (await get(`/${run.id}/questions`).expect(200)).body.records[0];
      const again = (await get(`/${run.id}/questions`).expect(200)).body.records[0];

      expect(again.questions).toEqual(first.questions);
      for (const [i, shown] of first.questions.entries()) {
        const stored = MARKED[i]!.options.map((option) => option.label.replace(/\s*\(\s*recommended\s*\)\s*$/i, ''));
        expect(labels(shown)).toEqual(shuffledOrder(stored.length, `${question.requestId}:${i}`).map((p) => stored[p]));
        expect([...labels(shown)].sort()).toEqual([...stored].sort());
      }
      expect(JSON.stringify(first.questions.map(labels))).not.toMatch(/recommended/i);
      // An option's description is left as the agent wrote it.
      expect(first.questions[0].options.find((o: { label: string }) => o.label === 'Compact').description).toBe(
        'The recommended choice for small screens',
      );
    });

    it('saves the shown label as the stored one and sends the agent the stored labels; typed text is kept', async () => {
      const { run, question } = await marked();

      const partial = await save(run.id, question.requestId, 1, {
        labels: ['JSON', 'CSV'],
        other: 'Parquet (recommended)',
        final: false,
      }).expect(200);
      expect(partial.body.records[0].answers).toEqual([
        null,
        { labels: ['JSON', 'CSV'], other: 'Parquet (recommended)' },
      ]);
      expect((await prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id: question.id } })).answers).toEqual([
        null,
        expect.objectContaining({ labels: ['JSON  ( recommended ) ', 'CSV'], other: 'Parquet (recommended)' }),
      ]);

      const done = await save(run.id, question.requestId, 0, { labels: ['Compact'], final: true }).expect(200);

      expect(done.body.records[0]).toMatchObject({
        state: 'answered',
        answers: [{ labels: ['Compact'] }, { labels: ['JSON', 'CSV'], other: 'Parquet (recommended)' }],
      });
      const row = await prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id: question.id } });
      expect((row.answers as Array<{ labels: string[] }>).map((answer) => answer.labels)).toEqual([
        ['Compact (Recommended)'],
        ['JSON  ( recommended ) ', 'CSV'],
      ]);
      const [turn] = await prisma.cloudAgentRunTurn.findMany({ where: { runId: run.id } });
      expect(turn!.inputText).toContain('Compact (Recommended)');
      expect(turn!.inputText).toContain('JSON  ( recommended ) , CSV');
    });

    it('refuses a label the question does not offer, saving nothing', async () => {
      const { run, question } = await marked();
      await save(run.id, question.requestId, 0, { labels: ['Tiles'], final: false }).expect(400);
      expect((await prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id: question.id } })).answers).toBeNull();
    });

    it.each(['answered', 'cancelled'])('shows the answers of a %s group without the recommendation', async (state) => {
      const { run } = await marked(state, [
        { labels: ['Compact (Recommended)'] },
        { labels: ['JSON  ( recommended ) '] },
      ]);

      const record = (await get(`/${run.id}/questions`).expect(200)).body.records[0];

      expect(record.state).toBe(state);
      expect(record.answers).toEqual([{ labels: ['Compact'] }, { labels: ['JSON'] }]);
      expect(JSON.stringify(record.questions.map(labels))).not.toMatch(/recommended/i);
    });

    it('leaves the team view of the record as stored', async () => {
      const { run } = await marked();

      const [team] = await app.get(CloudAgentRunQuestionService).forRun(workspaceId, run.id);

      expect(team!.questions.map(labels)).toEqual(MARKED.map(labels));
    });
  });

  describe('a record split between the team and the consultant', () => {
    const MIXED = [
      ASKED[0]!,
      {
        question: 'Which formats apply?',
        header: 'Formats',
        options: [
          { label: 'CSV', description: 'Comma separated' },
          { label: 'JSON', description: 'Structured' },
        ],
        multiSelect: true,
      },
      { ...ASKED[0]!, question: 'Which order applies? [CONSULTANT]', header: 'Order' },
    ];

    const save = (runId: string, requestId: string, index: number, body: object, as: { id: string } = CONSULTANT) =>
      request(app.getHttpServer())
        .put(`/api/v1/workspaces/${workspaceId}/consultant-runs/${runId}/questions/${requestId}/answers/${index}`)
        .set('Authorization', `Bearer ${as.id.startsWith('cdt_') ? as.id : `jwt:${as.id}`}`)
        .send(body);
    const teamSave = (runId: string, requestId: string, index: number, labels: string[], final: boolean) =>
      app
        .get(CloudAgentRunQuestionService)
        .saveAnswer(workspaceId, runId, requestId, index, ADMIN.id, { labels, other: undefined }, final);

    async function mixed() {
      const run = await createRun(NO_REPOSITORY, 'Archive policy', workspaceId, 'awaiting_answer');
      const question = await ask(run.id, 'clarification', 'open', 500 + seed, MIXED);
      return { run, question };
    }

    const record = async (runId: string) => (await get(`/${runId}/questions`).expect(200)).body.records[0];
    const stored = (id: string) => prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id } });

    it("shows the consultant only its questions, at their index in the record, and counts the team's open ones", async () => {
      const { run } = await mixed();

      expect(await record(run.id)).toMatchObject({
        state: 'open',
        questions: [
          { index: 0, question: 'Which layout applies?', header: 'Layout' },
          { index: 2, question: 'Which order applies?', header: 'Order' },
        ],
        answers: null,
        otherOpen: 1,
      });
    });

    it("refuses a consultant save of the team's question, or of an index past the record, with the same 404", async () => {
      const { run, question } = await mixed();

      const team = await save(run.id, question.requestId, 1, { labels: ['CSV'], final: false }).expect(404);
      const past = await save(run.id, question.requestId, 3, { labels: ['Compact'], final: false }).expect(404);
      const negative = await save(run.id, question.requestId, -1, { labels: ['Compact'], final: false }).expect(404);

      expect(team.body.code).toBe('QUESTION_NOT_FOUND');
      expect(past.body).toEqual(team.body);
      expect(negative.body).toEqual(team.body);
      expect((await stored(question.id)).answers).toBeNull();
    });

    it('a record whose consultant questions are all saved is no longer open for the consultant, while the team answers', async () => {
      const { run, question } = await mixed();
      const listed = async () =>
        (await get('?limit=100').expect(200)).body.runs.find((listedRun: { id: string }) => listedRun.id === run.id);
      expect(await listed()).toMatchObject({ openQuestions: 1, unansweredQuestions: 0 });

      await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);
      expect(await listed()).toMatchObject({ openQuestions: 1 });
      await save(run.id, question.requestId, 2, { labels: ['Detailed'], final: false }).expect(200);

      expect(await listed()).toMatchObject({ openQuestions: 0, unansweredQuestions: 0 });
      expect(await record(run.id)).toMatchObject({
        state: 'open',
        answers: [{ labels: ['Compact'] }, { labels: ['Detailed'] }],
        otherOpen: 1,
      });
    });

    it('the consultant completes the record once the team has saved its slot, as a whole answer would', async () => {
      const { run, question } = await mixed();
      await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);
      expect(await record(run.id)).toMatchObject({ answers: [{ labels: ['Compact'] }, null], otherOpen: 1 });
      // Its last slot does not complete the record while the team's is empty.
      const early = await save(run.id, question.requestId, 2, { labels: ['Detailed'], final: true }).expect(409);
      expect(early.body.code).toBe('QUESTION_SLOTS_CHANGED');

      await teamSave(run.id, question.requestId, 1, ['CSV', 'JSON'], false);
      expect(await record(run.id)).toMatchObject({ otherOpen: 0 });
      await save(run.id, question.requestId, 2, { labels: ['Detailed'], final: true }).expect(200);

      const row = await stored(question.id);
      expect(row).toMatchObject({ state: 'answered', answeredBy: CONSULTANT.id });
      const turns = await prisma.cloudAgentRunTurn.findMany({ where: { runId: run.id } });
      expect(turns).toHaveLength(1);
      expect(turns[0]!.inputText).toBe(
        [
          'A person answered your question in Coredoc:',
          '- Which layout applies? [consultant] Compact',
          '- Which formats apply? CSV, JSON',
          '- Which order applies? [CONSULTANT] Detailed',
          '',
          'Continue where you stopped.',
        ].join('\n'),
      );
      // Closed, the record still shows only the consultant's questions and answers.
      expect(await record(run.id)).toMatchObject({
        state: 'answered',
        answers: [{ labels: ['Compact'] }, { labels: ['Detailed'] }],
        otherOpen: 0,
      });
    });

    it('the team completes the record with the last slot, once', async () => {
      const { run, question } = await mixed();
      await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);
      await save(run.id, question.requestId, 2, { labels: ['Detailed'], final: false }).expect(200);

      await teamSave(run.id, question.requestId, 1, ['JSON'], true);
      await expect(teamSave(run.id, question.requestId, 1, ['CSV'], true)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'QUESTION_ALREADY_ANSWERED' }),
      });

      expect((await stored(question.id)).state).toBe('answered');
      expect(await prisma.cloudAgentRunTurn.count({ where: { runId: run.id } })).toBe(1);
    });

    it('a consultant returns an unanswered question to the team, which then answers it; a saved one stays', async () => {
      const { run, question } = await mixed();
      const giveBack = (index: number, as: { id: string } = CONSULTANT) =>
        request(app.getHttpServer())
          .post(
            `/api/v1/workspaces/${workspaceId}/consultant-runs/${run.id}/questions/${question.requestId}/return/${index}`,
          )
          .set('Authorization', `Bearer jwt:${as.id}`)
          .send({ note: ' Legal must decide this. ' });
      await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);

      // The team's question, and one with a saved answer, are not the consultant's to return.
      expect((await giveBack(1).expect(404)).body.code).toBe('QUESTION_NOT_FOUND');
      expect((await giveBack(0).expect(409)).body.code).toBe('QUESTION_SLOT_SAVED');
      await giveBack(2, UNASSIGNED).expect(404);

      const returned = await giveBack(2).expect(200);
      expect(returned.body.records[0].questions.map((q: { index: number }) => q.index)).toEqual([0]);
      // Two of the team's are open now; the consultant learns only that some are.
      expect(returned.body.records[0].otherOpen).toBe(1);
      await save(run.id, question.requestId, 2, { labels: ['Detailed'], final: false }).expect(404);
      // The team reads the comment on the question; handing it over again drops it.
      const teamView = async () =>
        (await app.get(CloudAgentRunQuestionService).forRun(workspaceId, run.id)).find(
          (row) => row.requestId === question.requestId,
        )!.questions[2];
      expect(await teamView()).toMatchObject({ audience: 'team', returnNote: 'Legal must decide this.' });
      const questions = app.get(CloudAgentRunQuestionService);
      await questions.setAudience(workspaceId, run.id, question.requestId, 2, QuestionAudience.Consultant);
      expect(await teamView()).not.toHaveProperty('returnNote');
      await questions.setAudience(workspaceId, run.id, question.requestId, 2, null);

      await teamSave(run.id, question.requestId, 1, ['JSON'], false);
      await teamSave(run.id, question.requestId, 2, ['Detailed'], true);
      expect((await stored(question.id)).state).toBe('answered');
    });

    it('a product member previewing writes only where the workflow lets it answer', async () => {
      const { run, question } = await mixed();
      const responders = (workflowResponders: object) =>
        prisma.agentRunSettings.upsert({
          where: { workspaceId },
          create: { workspaceId, workflowResponders },
          update: { workflowResponders },
        });
      await responders({ [NO_REPOSITORY.id]: { minRole: 'admin' } });
      try {
        const refused = await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }, PRODUCT);
        expect(refused.status).toBe(403);
        // The consultant's grant is its assignment, whatever the rule says.
        await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }).expect(200);
      } finally {
        await responders({});
      }
      await save(run.id, question.requestId, 2, { labels: ['Detailed'], final: false }, PRODUCT).expect(200);
    });

    it('a question taken back from the consultant is no longer saved by it, and a record without any is hidden', async () => {
      const run = await createRun(NO_REPOSITORY, 'Archive policy', workspaceId, 'awaiting_answer');
      const question = await ask(run.id, 'clarification', 'open', 600 + seed);
      const questions = app.get(CloudAgentRunQuestionService);

      await questions.setAudience(workspaceId, run.id, question.requestId, 0, null);

      const refused = await save(run.id, question.requestId, 0, { labels: ['Compact'], final: true }).expect(404);
      expect(refused.body.code).toBe('QUESTION_NOT_FOUND');
      expect((await get(`/${run.id}/questions`).expect(200)).body.records).toEqual([]);
      // The stored text keeps the tag the agent wrote; only the audience goes.
      expect((await stored(question.id)).questions).toEqual([
        { question: 'Which layout applies? [consultant]', ...LAYOUT },
      ]);
    });

    it('refuses a service token on the save route through the user-session guard', async () => {
      const { run, question } = await mixed();
      const token = `cdt_split_${RUN}`;
      await prisma.serviceToken.create({
        data: {
          workspaceId,
          name: `acme-split-token-${RUN}`,
          tokenHash: createHash('sha256').update(token).digest('hex'),
          createdBy: OWNER.id,
        },
      });

      const refused = await save(run.id, question.requestId, 0, { labels: ['Compact'], final: false }, { id: token });

      expect(refused.status).toBe(403);
      expect(refused.body.message).toBe('This endpoint requires a user session, not a service token');
      expect((await stored(question.id)).answers).toBeNull();
    });
  });
  describe('a round of questions asked as one request', () => {
    const BATCHES: WorkflowShape = { ...NO_REPOSITORY, questionBatches: true };
    const TURN = '0b0f6a54-5f0e-4c58-9f43-7d1a3f6f2c10';
    /** Every fifth question is the consultant's: 40 of 200. */
    const round = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        ...LAYOUT,
        question: `Which layout suits section ${index + 1}?${index % 5 === 0 ? ' [consultant]' : ''}`,
        header: `Section ${index + 1}`,
      }));
    const report = (shape: WorkflowShape, body: Parameters<typeof recordQuestion>[3]) =>
      prisma.$transaction(async (tx) => {
        const run = await createRun(shape, 'Archive policy', workspaceId, 'running');
        return { run, answer: await recordQuestion(tx, (await lockRun(tx, workspaceId, run.id))!, TURN, body, base) };
      });
    const save = (runId: string, requestId: string, index: number, body: object) =>
      request(app.getHttpServer())
        .put(`/api/v1/workspaces/${workspaceId}/consultant-runs/${runId}/questions/${requestId}/answers/${index}`)
        .set('Authorization', `Bearer jwt:${CONSULTANT.id}`)
        .send(body);

    it('records 200 questions as one request, takes their answers slot by slot, and resumes with the answers numbered', async () => {
      const questions = round(200);
      const { run, answer } = await report(BATCHES, {
        toolUseId: 'ask_questions',
        questions,
        batch: { label: 'Round 2' },
      });
      if (answer.state !== 'open') throw new Error(`expected an open request, got ${answer.state}`);
      const row = await prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { requestId: answer.requestId } });
      expect(row.toolUseId).toBe('ask_questions:Round 2');
      expect(row.questions).toHaveLength(200);
      expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('awaiting_answer');
      const [event] = await prisma.cloudAgentRunEvent.findMany({ where: { runId: run.id, type: 'question' } });
      expect(event).toMatchObject({ truncated: false, payload: { requestId: answer.requestId, count: 200 } });

      const shown = (await get(`/${run.id}/questions`).expect(200)).body;
      expect(shown.run.active).toBe(true);
      // Not 160: how many questions the team has stays out of the consultant's view.
      expect(shown.records[0]).toMatchObject({ label: 'Round 2', state: 'open', otherOpen: 1 });
      expect(shown.records[0].questions).toHaveLength(40);

      const answers = app.get(CloudAgentRunQuestionService);
      for (let index = 0; index < 200; index += 1) {
        const final = index === 199;
        if (index % 5 === 0) {
          await save(run.id, answer.requestId, index, {
            labels: [],
            other: `Line one\nline two ${index + 1}`,
            final,
          }).expect(200);
        } else {
          await answers.saveAnswer(
            workspaceId,
            run.id,
            answer.requestId,
            index,
            ADMIN.id,
            { labels: ['Compact'] },
            final,
          );
        }
      }

      const answered = await prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id: row.id } });
      expect(answered.state).toBe('answered');
      const [turn] = await prisma.cloudAgentRunTurn.findMany({ where: { runId: run.id } });
      const lines = turn!.inputText!.split('\n');
      expect(lines).toHaveLength(202);
      expect(lines[0]).toBe('These are the answers to the 200 questions of Round 2, in the order of the file:');
      expect(lines[1]).toBe('1. Line one line two 1');
      expect(lines[2]).toBe('2. Compact');
      expect(lines[200]).toBe('200. Compact');
      expect(lines[201]).toBe('Continue where you stopped.');
      expect(turn!.inputText).not.toContain('Which layout');
      // No deferred call waits for these answers.
      expect(await answerForTurn(prisma, workspaceId, turn!.id)).toBeNull();
    }, 120_000);

    it('keeps the answers saved on a batch the waiting limit closed for the turn that continues the run, and only those', async () => {
      const { run, answer } = await report(BATCHES, { toolUseId: 'ask_questions', questions: round(6), batch: {} });
      if (answer.state !== 'open') throw new Error(`expected an open request, got ${answer.state}`);
      const answers = app.get(CloudAgentRunQuestionService);
      await save(run.id, answer.requestId, 0, { labels: [], other: 'Line one\u2028line two', final: false }).expect(
        200,
      );
      await answers.saveAnswer(workspaceId, run.id, answer.requestId, 2, ADMIN.id, { labels: ['Detailed'] }, false);
      expect(await undeliveredClosedBatch(prisma, run)).toBeNull();
      const expire = (runId: string) =>
        prisma.$transaction(async (tx) => {
          await failRun(tx, (await lockRun(tx, workspaceId, runId))!, RunFailureCode.WaitingExpired, null, new Date());
        });

      await expire(run.id);

      const closed = await undeliveredClosedBatch(prisma, run);
      expect(closed?.text.split('\n')).toEqual([
        'The questions were closed before all were answered. These are the answers saved, in the order of the file:',
        '1. Line one line two',
        '2.',
        '3. Detailed',
        '4.',
        '5.',
        '6.',
      ]);
      await prisma.cloudAgentRunQuestion.update({ where: { id: closed!.id }, data: { resumeTurnId: TURN } });
      expect(await undeliveredClosedBatch(prisma, run)).toBeNull();

      // Closed with nothing saved: nothing to tell.
      const empty = await report(BATCHES, { toolUseId: 'ask_questions', questions: round(6), batch: {} });
      await expire(empty.run.id);
      expect(await undeliveredClosedBatch(prisma, empty.run)).toBeNull();
    });

    describe('saved in part', () => {
      const handOver = (runId: string, requestId: string, inWorkspace = workspaceId) =>
        app.get(CloudAgentRunQuestionService).saveInPart(inWorkspace, runId, requestId, OWNER.id);
      const teamSave = (runId: string, requestId: string, index: number, label: string, final = false) =>
        app
          .get(CloudAgentRunQuestionService)
          .saveAnswer(workspaceId, runId, requestId, index, ADMIN.id, { labels: [label] }, final);
      const refusal = (code: string) => ({ response: expect.objectContaining({ code }) });
      const stored = (requestId: string) => prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { requestId } });
      const turnsOf = (runId: string) => prisma.cloudAgentRunTurn.findMany({ where: { runId } });
      /** A waiting run with an open round, by the request's id. */
      async function asked(count: number, label?: string) {
        const { run, answer } = await report(BATCHES, {
          toolUseId: 'ask_questions',
          questions: round(count),
          batch: label ? { label } : {},
        });
        if (answer.state !== 'open') throw new Error(`expected an open request, got ${answer.state}`);
        return { run, requestId: answer.requestId };
      }

      it('hands the answers saved so far to the run, which resumes once, and closes the request with the rest unanswered', async () => {
        const { run, requestId } = await asked(6, 'Round 2');
        await expect(handOver(run.id, requestId)).rejects.toMatchObject(refusal('QUESTION_NOTHING_SAVED'));
        await save(run.id, requestId, 0, { labels: [], other: 'Line one\nline two', final: false }).expect(200);
        await teamSave(run.id, requestId, 2, 'Detailed');

        await handOver(run.id, requestId);

        const row = await stored(requestId);
        expect(row).toMatchObject({ state: 'answered', answeredBy: OWNER.id });
        expect((row.answers as unknown[]).map((slot) => slot !== null)).toEqual([
          true,
          false,
          true,
          false,
          false,
          false,
        ]);
        expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('running');
        const turns = await turnsOf(run.id);
        expect(turns.map((turn) => turn.inputText!.split('\n'))).toEqual([
          [
            'The answers of Round 2 were saved before all its questions were answered. These are the answers saved so far to its 6 questions, in the order of the file:',
            '1. Line one line two',
            '2.',
            '3. Detailed',
            '4.',
            '5.',
            '6.',
            'A number with nothing after it has no answer yet.',
            'Continue where you stopped.',
          ],
        ]);
        expect(row.resumeTurnId).toBe(turns[0]!.id);

        // The consultant keeps the answer she saved; her other question is closed with the request, not open.
        const shown = (await get(`/${run.id}/questions`).expect(200)).body;
        expect(shown.run.active).toBe(true);
        expect(shown.records[0]).toMatchObject({
          state: 'answered',
          label: 'Round 2',
          otherOpen: 0,
          answers: [{ labels: [], other: 'Line one\nline two' }, null],
        });
        const listed = (await get('?limit=100').expect(200)).body.runs.find(({ id }: { id: string }) => id === run.id);
        expect(listed).toMatchObject({ openQuestions: 0, unansweredQuestions: 0 });

        // Nothing more is saved into the closed request. The consultant is told what became of her own
        // question, and of any other index only what a closed request always said; the team is told more.
        const late = (index: number) =>
          save(run.id, requestId, index, { labels: ['Compact'], final: false }).expect(409);
        expect((await late(5)).body).toEqual({
          statusCode: 409,
          error: 'Conflict',
          code: 'QUESTION_ALREADY_ANSWERED',
          message:
            'The other answers of this group went on for processing before this question was answered. It returns as a new question if its answer is still needed.',
        });
        for (const index of [0, 1, 99]) {
          expect((await late(index)).body).toMatchObject({
            code: 'QUESTION_ALREADY_ANSWERED',
            message: 'This question has already been answered',
          });
        }
        await expect(teamSave(run.id, requestId, 1, 'Compact')).rejects.toMatchObject({
          response: expect.objectContaining({ message: expect.stringContaining('already handed to the run') }),
        });
        // A second press changes nothing.
        await expect(handOver(run.id, requestId)).rejects.toMatchObject(refusal('QUESTION_ALREADY_ANSWERED'));
        expect((await stored(requestId)).answers).toEqual(row.answers);
        expect(await turnsOf(run.id)).toHaveLength(1);

        // The run fails before a runner takes the resume turn, which is abandoned with it: the answers reached
        // nobody, so the turn that continues the run has them to carry. Once a turn has carried them, no more.
        await prisma.$transaction(async (tx) => {
          await failRun(tx, (await lockRun(tx, workspaceId, run.id))!, RunFailureCode.WaitingExpired, null, new Date());
        });
        expect(await undeliveredClosedBatch(prisma, run)).toEqual({ id: row.id, text: turns[0]!.inputText });
        await prisma.cloudAgentRunTurn.update({ where: { id: turns[0]!.id }, data: { state: 'completed' } });
        expect(await undeliveredClosedBatch(prisma, run)).toBeNull();
      });

      it('names no round in the resume of a request without a label', async () => {
        const { run, requestId } = await asked(3);
        await teamSave(run.id, requestId, 1, 'Compact');

        await handOver(run.id, requestId);

        expect((await turnsOf(run.id))[0]!.inputText!.split('\n')).toEqual([
          'The answers were saved before all the questions were answered. These are the answers saved so far to the 3 questions, in the order of the file:',
          '1.',
          '2. Compact',
          '3.',
          'A number with nothing after it has no answer yet.',
          'Continue where you stopped.',
        ]);
      });

      it("refuses a request that is not a round, another workspace's run, and a run that is not waiting", async () => {
        const single = await createRun(BATCHES, 'Archive policy', workspaceId, 'awaiting_answer');
        const call = await ask(single.id, 'clarification', 'open', 1_200 + seed);
        await expect(handOver(single.id, call.requestId)).rejects.toMatchObject(refusal('QUESTION_NOT_BATCH'));

        const { run, requestId } = await asked(3);
        await teamSave(run.id, requestId, 1, 'Compact');
        await expect(handOver(run.id, requestId, otherWorkspaceId)).rejects.toMatchObject(refusal('RUN_NOT_FOUND'));
        await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { status: 'running' } });
        await expect(handOver(run.id, requestId)).rejects.toMatchObject(refusal('RUN_STATE_CONFLICT'));

        expect((await stored(call.requestId)).state).toBe('open');
        expect((await stored(requestId)).state).toBe('open');
        expect(await turnsOf(run.id)).toEqual([]);
      });

      /**
       * Starts the calls one after another while this transaction holds the run's row lock, each only once
       * the one before waits for it. A row lock is handed on in the order it was asked for, so the calls
       * take it in the order given.
       */
      async function queued(runId: string, calls: Array<() => Promise<unknown>>) {
        const settled: Array<Promise<PromiseSettledResult<unknown>>> = [];
        await prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM cloud_agent_runs WHERE id = ${runId}::uuid FOR UPDATE`;
            const [holder] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
            const ahead = [holder!.pid];
            for (const call of calls) {
              settled.push(
                call().then(
                  (value) => ({ status: 'fulfilled' as const, value }),
                  (reason: unknown) => ({ status: 'rejected' as const, reason }),
                ),
              );
              const deadline = Date.now() + 10_000;
              for (;;) {
                // Blocked by this transaction, or by a call that already waits for it.
                const waiting = await tx.$queryRaw<Array<{ pid: number }>>`
                  SELECT pid FROM pg_stat_activity
                  WHERE pg_blocking_pids(pid) && string_to_array(${ahead.join(',')}, ',')::int[]`;
                const next = waiting.find(({ pid }) => !ahead.includes(pid));
                if (next) {
                  ahead.push(next.pid);
                  break;
                }
                if (Date.now() > deadline) throw new Error('a call never waited for the run lock');
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
            }
          },
          { timeout: 30_000 },
        );
        return Promise.all(settled);
      }

      it('hands over an answer whose save took the run lock first, and refuses one whose save took it second', async () => {
        const before = await asked(6);
        await teamSave(before.run.id, before.requestId, 1, 'Compact');
        const [saved, handed] = await queued(before.run.id, [
          () => teamSave(before.run.id, before.requestId, 2, 'Detailed'),
          () => handOver(before.run.id, before.requestId),
        ]);
        expect([saved!.status, handed!.status]).toEqual(['fulfilled', 'fulfilled']);
        expect(((await stored(before.requestId)).answers as unknown[])[2]).toMatchObject({ labels: ['Detailed'] });
        const carried = await turnsOf(before.run.id);
        expect(carried).toHaveLength(1);
        expect(carried[0]!.inputText!.split('\n')[3]).toBe('3. Detailed');

        const after = await asked(6);
        await teamSave(after.run.id, after.requestId, 1, 'Compact');
        const [first, late] = await queued(after.run.id, [
          () => handOver(after.run.id, after.requestId),
          () => teamSave(after.run.id, after.requestId, 2, 'Detailed'),
        ]);
        expect(first!.status).toBe('fulfilled');
        expect(late).toMatchObject({ status: 'rejected', reason: refusal('QUESTION_ALREADY_ANSWERED') });
        const row = await stored(after.requestId);
        expect(row.state).toBe('answered');
        expect((row.answers as unknown[])[2]).toBeNull();
        const resumed = await turnsOf(after.run.id);
        expect(resumed).toHaveLength(1);
        expect(resumed[0]!.inputText!.split('\n')[3]).toBe('3.');
      });

      it('resumes the run once when the save that fills the last slot and the hand-over meet, in either order', async () => {
        const WHOLE = 'These are the answers to the 2 questions, in the order of the file:';
        const IN_PART =
          'The answers were saved before all the questions were answered. These are the answers saved so far to the 2 questions, in the order of the file:';
        for (const fillFirst of [true, false]) {
          const { run, requestId } = await asked(2);
          await teamSave(run.id, requestId, 1, 'Compact');
          const fill = () => teamSave(run.id, requestId, 0, 'Detailed', true);
          const hand = () => handOver(run.id, requestId);

          const [first, second] = await queued(run.id, fillFirst ? [fill, hand] : [hand, fill]);

          expect(first!.status).toBe('fulfilled');
          expect(second).toMatchObject({ status: 'rejected', reason: refusal('QUESTION_ALREADY_ANSWERED') });
          expect((await stored(requestId)).state).toBe('answered');
          const turns = await turnsOf(run.id);
          expect(turns).toHaveLength(1);
          expect(turns[0]!.inputText!.split('\n')[0]).toBe(fillFirst ? WHOLE : IN_PART);
        }
      });
    });

    it('refuses a report without a batch whose tool use id is the batch marker', async () => {
      for (const toolUseId of ['ask_questions', 'ask_questions:Round 9']) {
        const forged = await report(BATCHES, { toolUseId, questions: round(2) });
        expect(forged.answer).toMatchObject({ state: 'refused', stop: false });
        expect(await prisma.cloudAgentRunQuestion.count({ where: { runId: forged.run.id } })).toBe(0);
      }
    });

    it('refuses a batch from a workflow without question batches, and more than four questions outside a batch', async () => {
      const off = await report(NO_REPOSITORY, { toolUseId: 'ask_questions', questions: round(5), batch: {} });
      expect(off.answer).toMatchObject({ state: 'refused', reason: expect.stringContaining('one request') });
      const call = await report(BATCHES, { toolUseId: 'toolu_1', questions: round(5) });
      expect(call.answer).toMatchObject({ state: 'refused', reason: 'One call asks at most 4 questions.' });
      const runs = [off.run.id, call.run.id];
      expect(await prisma.cloudAgentRunQuestion.count({ where: { runId: { in: runs } } })).toBe(0);
      expect((await prisma.cloudAgentRun.findMany({ where: { id: { in: runs } } })).map((run) => run.status)).toEqual([
        'running',
        'running',
      ]);
    });

    it('under the assume policy answers the whole batch at once and keeps the run going', async () => {
      const { run, answer } = await prisma.$transaction(async (tx) => {
        const created = await createRun(BATCHES, 'Archive policy', workspaceId, 'running');
        await tx.cloudAgentRun.update({ where: { id: created.id }, data: { scopeQuestionsPolicy: 'assume' } });
        const locked = (await lockRun(tx, workspaceId, created.id))!;
        const body = { toolUseId: 'ask_questions', questions: round(6), batch: {} };
        return { run: created, answer: await recordQuestion(tx, locked, TURN, body, base) };
      });
      expect(answer.state).toBe('auto_answered');
      expect(Object.keys((answer as { answers: object }).answers)).toHaveLength(6);
      expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('running');
    });
  });

  describe('runs assigned to a consultant', () => {
    const save = (runId: string, requestId: string, as: { id: string }) =>
      request(app.getHttpServer())
        .put(`/api/v1/workspaces/${workspaceId}/consultant-runs/${runId}/questions/${requestId}/answers/0`)
        .set('Authorization', `Bearer jwt:${as.id}`)
        // The record's only question: saving it answers the record.
        .send({ labels: ['Compact'], final: true });
    const listed = async (as: { id: string }) =>
      (await get('?limit=100', as).expect(200)).body.runs.map((run: { id: string }) => run.id) as string[];
    const stored = (id: string) => prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id } });

    async function waiting(assigned: { id: string }[]) {
      const run = await createRun(NO_REPOSITORY, 'Report layout', workspaceId, 'awaiting_answer', assigned);
      const question = await ask(run.id, 'clarification', 'open', 900 + seed);
      return { run, question };
    }

    it('a consultant sees, reads and answers only the runs it is assigned to; an unassigned run looks missing', async () => {
      const { run, question } = await waiting([CONSULTANT]);
      const missing = await get('/00000000-0000-4000-8000-000000000000/questions', UNASSIGNED).expect(404);

      expect(await listed(CONSULTANT)).toContain(run.id);
      expect(await listed(UNASSIGNED)).not.toContain(run.id);
      await get(`/${run.id}/questions`, CONSULTANT).expect(200);
      const hidden = await get(`/${run.id}/questions`, UNASSIGNED).expect(404);
      expect(hidden.body).toEqual(missing.body);

      const refused = await save(run.id, question.requestId, UNASSIGNED).expect(404);
      expect(refused.body.code).toBe('RUN_NOT_FOUND');
      expect((await stored(question.id)).answers).toBeNull();
      await save(run.id, question.requestId, CONSULTANT).expect(200);
    });

    it('several consultants can be assigned to one run', async () => {
      const { run } = await waiting([CONSULTANT, UNASSIGNED]);

      expect(await listed(CONSULTANT)).toContain(run.id);
      expect(await listed(UNASSIGNED)).toContain(run.id);
    });

    it('a run with no consultant is visible to no consultant, and to every admin, owner and product member', async () => {
      const { run, question } = await waiting([]);

      for (const as of [CONSULTANT, UNASSIGNED]) {
        expect(await listed(as)).not.toContain(run.id);
        await get(`/${run.id}/questions`, as).expect(404);
        await save(run.id, question.requestId, as).expect(404);
      }
      for (const as of [ADMIN, OWNER, PRODUCT]) {
        expect(await listed(as)).toContain(run.id);
        await get(`/${run.id}/questions`, as).expect(200);
      }
      await save(run.id, question.requestId, ADMIN).expect(200);
    });

    it('a binding on a run of another workspace opens nothing here', async () => {
      const { run } = await waiting([]);
      // The same run id bound in another workspace (the member must belong there for the foreign key).
      await seedMembers(prisma, [
        { workspaceId: otherWorkspaceId, userId: UNASSIGNED.id, email: UNASSIGNED.email, role: 'consultant' },
      ]);
      await assign(run.id, [UNASSIGNED], otherWorkspaceId);

      expect(await listed(UNASSIGNED)).not.toContain(run.id);
      await get(`/${run.id}/questions`, UNASSIGNED).expect(404);
    });

    it('pages through only the runs assigned to the consultant', async () => {
      const oldest = await createRun(NO_REPOSITORY, 'Report layout', workspaceId, 'done', [PAGER]);
      const skipped = await createRun(NO_REPOSITORY, 'Export schedule', workspaceId, 'done', [CONSULTANT]);
      const newest = await createRun(NO_REPOSITORY, 'Search filters', workspaceId, 'done', [PAGER]);
      for (const run of [oldest, skipped, newest]) await ask(run.id, 'clarification', 'answered', 1_100 + seed);

      const first = await get('?limit=1', PAGER).expect(200);
      expect(first.body.runs.map((run: { id: string }) => run.id)).toEqual([newest.id]);
      expect(first.body.nextOffset).toBe(1);
      const second = await get('?limit=1&offset=1', PAGER).expect(200);
      expect(second.body.runs.map((run: { id: string }) => run.id)).toEqual([oldest.id]);
      expect(second.body.nextOffset).toBeNull();
      expect((await get('?limit=2', PAGER).expect(200)).body.nextOffset).toBeNull();
    });

    it('an unassign committed before a save takes the run lock is honoured, with the missing-run 404', async () => {
      const { run, question } = await waiting([UNASSIGNED]);
      const missing = await save('00000000-0000-4000-8000-000000000000', question.requestId, UNASSIGNED).expect(404);
      let saving: Promise<request.Response> | undefined;

      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM cloud_agent_runs WHERE id = ${run.id}::uuid FOR UPDATE`;
          // The save passes its first check (the binding is still there), then waits for the run lock.
          saving = save(run.id, question.requestId, UNASSIGNED).then((response) => response);
          const deadline = Date.now() + 10_000;
          for (;;) {
            const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            if (row!.n > 0) break;
            if (Date.now() > deadline) throw new Error('the save never waited for the run lock');
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          await tx.accessBinding.deleteMany({ where: { resourceType: 'agent_run', resourceId: run.id } });
        },
        { timeout: 20_000 },
      );

      const refused = await saving!;
      expect(refused.status).toBe(404);
      expect(refused.body).toEqual(missing.body);
      expect((await stored(question.id)).answers).toBeNull();
    });

    it('removing a member deletes its run bindings with it', async () => {
      const leaving = { id: `${RUN}-consultant-leaving`, email: 'consultant-leaving@example.test' };
      await seedMembers(prisma, [{ workspaceId, userId: leaving.id, email: leaving.email, role: 'consultant' }]);
      const { run } = await waiting([leaving]);
      const bindings = () => prisma.accessBinding.count({ where: { resourceType: 'agent_run', resourceId: run.id } });
      expect(await bindings()).toBe(1);

      await prisma.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId, userId: leaving.id } } });

      expect(await bindings()).toBe(0);
    });
  });

  it("names a run by its display title, else by its issue's title", async () => {
    const titled = await createRun(NO_REPOSITORY, 'Report layout');
    await prisma.cloudAgentRun.update({ where: { id: titled.id }, data: { displayTitle: 'Acme report review' } });
    const untitled = await createRun(NO_REPOSITORY, 'Export schedule');
    await ask(titled.id, 'clarification', 'answered', 1_000 + seed);
    await ask(untitled.id, 'clarification', 'answered', 1_000 + seed);

    const runs = (await get('?limit=100').expect(200)).body.runs as Array<{ id: string; name: string | null }>;
    expect(runs.find((run) => run.id === titled.id)?.name).toBe('Acme report review');
    expect(runs.find((run) => run.id === untitled.id)?.name).toBe('Export schedule');
    expect((await get(`/${titled.id}/questions`).expect(200)).body.run.name).toBe('Acme report review');
    expect((await get(`/${untitled.id}/questions`).expect(200)).body.run.name).toBe('Export schedule');
  });

  it('names a run that has no issue yet by its workflow, until it is given a title', async () => {
    const run = await createRun(NO_REPOSITORY);
    await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { jiraIssueId: null, issueKey: null } });
    await ask(run.id, 'clarification', 'answered', 2_000 + seed);
    const listed = async () =>
      ((await get('?limit=100').expect(200)).body.runs as Array<{ id: string; name: string | null }>).find(
        ({ id }) => id === run.id,
      )?.name;

    expect(await listed()).toBe('Review');
    expect((await get(`/${run.id}/questions`).expect(200)).body.run.name).toBe('Review');

    await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { displayTitle: 'Export schedule review' } });
    expect(await listed()).toBe('Export schedule review');
  });
});
