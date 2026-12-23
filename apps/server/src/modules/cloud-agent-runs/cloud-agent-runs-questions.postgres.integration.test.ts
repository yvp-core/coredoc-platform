import { seedMembers } from '../../database/seed-members.test-support.js';
import '../../config/load-env.js';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type ProposeScopeRequest,
  type ReportQuestionRequest,
  RUNNER_LEASE_HEADER,
  RUNNER_PROTOCOL_VERSION,
} from '@coredoc/core/agent-runner';
import { AuthService } from '../../auth/auth.service.js';
import { STORAGE_CONFIG, configFromEnv } from '../../config/app-config.js';
import { ControlPlaneService } from '../../database/control-plane.service.js';
import { buildPrismaAdapter } from '../../database/create-prisma-client.js';
import { encrypt } from '../../database/encryption.js';
import { PrismaService } from '../../database/prisma.service.js';
import { PrismaClient } from '../../generated/prisma/client.js';
import { SlackError } from '../../libs/slack/slack-client.js';
import { JIRA_CLIENT_FACTORY } from '../delivery/jira-importer.service.js';
import { graphRepoHashOf } from '../repos/repo-intent-identity.js';
import { TokensController } from '../tokens/tokens.controller.js';
import { TokensService } from '../tokens/tokens.service.js';
import { CLOUD_AGENT_RUN_ARCHIVE_STORE } from './cloud-agent-run-archive.store.js';
import { SLACK_NOTICES } from './cloud-agent-run-slack-notices.service.js';
import { CloudAgentRunSweep } from './cloud-agent-run-sweep.service.js';
import { CloudAgentRunnerController } from './cloud-agent-runner.controller.js';
import { CloudAgentRunsController } from './cloud-agent-runs.controller.js';
import { CLOUD_AGENT_RUNS_CLOCK, cloudAgentRunsCoreProviders } from './cloud-agent-runs.module.js';
import {
  advertiseWorkflows,
  advertising,
  FakeJira,
  InMemoryArchiveStore,
  paragraphDoc,
  setAgentRunsEnabled,
} from './cloud-agent-runs.test-support.js';

const TEST_DATABASE_URL = process.env.CLOUD_AGENT_RUNS_TEST_DATABASE_URL ?? '';
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const ADMIN = { id: `${RUN}-admin`, email: 'admin@example.com' };
const MEMBER = { id: `${RUN}-member`, email: 'member@example.com' };
const OUTSIDER = { id: `${RUN}-outsider`, email: 'outsider@example.com' };
const CONSULTANT = { id: `${RUN}-consultant`, email: 'consultant@example.com' };
const VERSIONS = advertising({ runner: '0.0.1-test', sdk: '0.3.285' });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const COLOUR = 'Which colour should the export button use?';
const FORMATS = 'Which formats should the export offer?';

const question = (toolUseId = 'toolu_ask_1'): ReportQuestionRequest => ({
  toolUseId,
  questions: [
    {
      question: COLOUR,
      header: 'Colour',
      options: [
        { label: 'Red', description: 'Matches the alerts' },
        { label: 'Blue', description: 'Matches the brand', preview: '<button class="blue">Export</button>' },
      ],
      multiSelect: false,
    },
    {
      question: FORMATS,
      header: 'Formats',
      options: [
        { label: 'CSV', description: 'Spreadsheets' },
        { label: 'JSON', description: 'Integrations' },
        { label: 'XLSX', description: 'Excel' },
      ],
      multiSelect: true,
    },
  ],
});

const proposal = (overrides: Partial<ProposeScopeRequest> = {}): ProposeScopeRequest => ({
  title: 'Order exports',
  summary: 'Adds CSV exports to the orders service.',
  specMarkdown: '# Spec\n\nExport orders as CSV.',
  repositories: [{ key: 'orders-api', reason: 'Owns the order records', changes: 'New export endpoint' }],
  ...overrides,
});

describe.skipIf(!TEST_DATABASE_URL)('cloud agent runs: questions and policies (PostgreSQL integration)', () => {
  let prisma: PrismaClient;
  let pool: ReturnType<typeof buildPrismaAdapter>;
  let previousDatabaseUrl: string | undefined;
  let previousEncryptionKey: string | undefined;
  let app: INestApplication;
  let sweep: CloudAgentRunSweep;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let runnerToken: string;
  let issueSeed = 0;
  const jira = new FakeJira();
  const archives = new InMemoryArchiveStore();
  const slack = {
    users: new Map<string, string>(),
    sent: [] as Array<{ userId: string; text: string }>,
    failure: null as Error | null,
    afterPost: null as (() => Promise<unknown>) | null,
    async lookupUserByEmail(email: string) {
      if (this.failure) throw this.failure;
      return this.users.get(email) ?? null;
    },
    async postMessage(userId: string, text: string) {
      if (this.failure) throw this.failure;
      this.sent.push({ userId, text });
      await this.afterPost?.();
    },
  };
  const slackNotices = { client: slack, workspaceId: '' };
  let now = new Date();

  beforeAll(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousEncryptionKey = process.env.SERVER_ENCRYPTION_KEY;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SERVER_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    pool = buildPrismaAdapter();
    prisma = new PrismaClient({ adapter: pool?.adapter } as never);
    await prisma.$connect();

    const workspace = await prisma.workspace.create({
      data: { name: `carq-${RUN}`, slug: `carq-${RUN}`, deliveryEnabled: true },
    });
    workspaceId = workspace.id;
    await seedMembers(prisma, [
      { workspaceId, userId: ADMIN.id, email: ADMIN.email, role: 'admin' },
      { workspaceId, userId: MEMBER.id, email: MEMBER.email, role: 'member' },
      { workspaceId, userId: CONSULTANT.id, email: CONSULTANT.email, role: 'consultant' },
    ]);
    const other = await prisma.workspace.create({ data: { name: `carq-other-${RUN}`, slug: `carq-other-${RUN}` } });
    otherWorkspaceId = other.id;
    await seedMembers(prisma, [
      { workspaceId: otherWorkspaceId, userId: OUTSIDER.id, email: OUTSIDER.email, role: 'admin' },
    ]);
    await prisma.deliveryConnector.create({
      data: {
        workspaceId,
        provider: 'jira',
        displayName: 'Jira',
        baseUrl: 'https://example.atlassian.net',
        credentialsEncrypted: encrypt(JSON.stringify({ email: 'bot@example.com', apiToken: 'jira-token' })),
        config: { projects: ['PROJ'] },
      },
    });
    await prisma.deliveryConnector.create({
      data: {
        workspaceId,
        provider: 'github',
        displayName: 'GitHub',
        credentialsEncrypted: encrypt('ghp_read_only'),
        config: { repos: [] },
      },
    });
    await prisma.workspaceRepo.create({
      data: {
        workspaceId,
        repoKey: graphRepoHashOf('orders-api'),
        repoName: 'orders-api',
        intentRepoKey: 'orders-api',
        normalizedGitRemote: 'github.com/example-org/orders-api',
      },
    });

    const users = new Map([ADMIN, MEMBER, OUTSIDER, CONSULTANT].map((user) => [user.id, user]));
    const storage = configFromEnv().storage;
    const moduleRef = await Test.createTestingModule({
      controllers: [CloudAgentRunsController, CloudAgentRunnerController, TokensController],
      providers: [
        { provide: PrismaService, useValue: prisma as unknown as PrismaService },
        ControlPlaneService,
        TokensService,
        ...cloudAgentRunsCoreProviders,
        { provide: CLOUD_AGENT_RUNS_CLOCK, useValue: () => now },
        { provide: JIRA_CLIENT_FACTORY, useValue: () => jira.client() },
        { provide: CLOUD_AGENT_RUN_ARCHIVE_STORE, useValue: archives },
        { provide: SLACK_NOTICES, useValue: slackNotices },
        { provide: STORAGE_CONFIG, useValue: { ...storage, r2: { ...storage.r2, endpoint: 'https://r2.example' } } },
        {
          provide: AuthService,
          useValue: {
            async verifyAccessToken(token: string) {
              const user = users.get(token.replace(/^jwt:/, ''));
              if (!user) throw new Error('unknown test user');
              return user;
            },
          },
        },
      ],
    }).compile();
    sweep = moduleRef.get(CloudAgentRunSweep);

    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.setGlobalPrefix('api/v1');
    await app.init();
    await app.listen(0, '127.0.0.1');

    await setAgentRunsEnabled(prisma, workspaceId);
    await advertiseWorkflows(prisma, workspaceId);

    await api()
      .put(`${runsBase()}/settings`)
      .set('Authorization', human(ADMIN))
      .send({ takeOverOwnership: true, maxStartedRuns: 50, waitingLimitSeconds: 7 * 86_400 })
      .expect(200);
    const minted = await api()
      .post(`/api/v1/workspaces/${workspaceId}/tokens`)
      .set('Authorization', human(ADMIN))
      .send({ name: 'questions-runner', scope: 'agent-runner' })
      .expect(201);
    runnerToken = minted.body.token as string;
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
    if (previousEncryptionKey === undefined) delete process.env.SERVER_ENCRYPTION_KEY;
    else process.env.SERVER_ENCRYPTION_KEY = previousEncryptionKey;
  });

  beforeEach(async () => {
    // Every scenario starts with nothing claimable and nothing waiting.
    await prisma.cloudAgentRun.updateMany({
      where: { workspaceId, status: { notIn: ['done', 'failed', 'cancelled'] } },
      data: { status: 'cancelled' },
    });
    await prisma.cloudAgentRunTurn.updateMany({
      where: { workspaceId, state: { in: ['queued', 'claimed'] } },
      data: { state: 'abandoned' },
    });
    slack.users = new Map([[MEMBER.email, 'U_MEMBER']]);
    slack.sent = [];
    slack.failure = null;
    slack.afterPost = null;
    slackNotices.workspaceId = workspaceId;
    now = new Date(now.getTime() + 30 * DAY);
  });

  const api = () => request(app.getHttpServer());
  const human = (user: { id: string }) => `Bearer jwt:${user.id}`;
  const runsBase = () => `/api/v1/workspaces/${workspaceId}/cloud-agent-runs`;
  const runnerBase = () => `/api/v1/workspaces/${workspaceId}/agent-runner`;

  async function startRun(body: Record<string, unknown> = {}) {
    issueSeed += 1;
    const issue = jira.add({
      key: `PROJ-${issueSeed}`,
      summary: `Export orders ${issueSeed}`,
      project: 'PROJ',
      description: paragraphDoc('Customers need order exports.'),
    });
    const res = await api()
      .post(runsBase())
      .set('Authorization', human(MEMBER))
      .send({ workflow: 'default', issueKey: issue.key, ...body })
      .expect(201);
    return res.body as { id: string };
  }

  async function claimTurn() {
    const res = await api()
      .post(`${runnerBase()}/claim`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .send({ protocolVersion: RUNNER_PROTOCOL_VERSION, versions: VERSIONS })
      .expect(200);
    return { id: res.body.turn.id as string, lease: res.body.lease.token as string, body: res.body };
  }

  function turnCall(turn: { id: string; lease: string }, path: string, body: unknown) {
    return api()
      .post(`${runnerBase()}/turns/${turn.id}/${path}`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .set(RUNNER_LEASE_HEADER, turn.lease)
      .send(body as object);
  }

  const complete = (turn: { id: string; lease: string }, extra: Record<string, unknown> = {}) =>
    turnCall(turn, 'complete', {
      outcome: { kind: 'ended' },
      spend: { costUsd: 0.5, sdkTurns: 4 },
      versions: VERSIONS,
      ...extra,
    });

  const detail = async (runId: string) =>
    (await api().get(`${runsBase()}/${runId}`).set('Authorization', human(MEMBER)).expect(200)).body;

  const answer = (runId: string, requestId: string, answers: unknown, user = MEMBER) =>
    api()
      .post(`${runsBase()}/${runId}/questions/${requestId}/answer`)
      .set('Authorization', human(user))
      .send({ answers });

  const goodAnswers = [{ labels: ['Blue'] }, { labels: ['CSV', 'JSON'], other: 'Parquet' }];

  const pendingTurns = (runId: string) =>
    prisma.cloudAgentRunTurn.findMany({ where: { runId, state: { in: ['queued', 'claimed'] } } });

  describe('pause policy', () => {
    it('parks the question, ends the turn as paused, and an answer resumes the same session once', async () => {
      const run = await startRun();
      const first = await claimTurn();

      const reported = await turnCall(first, 'questions', question()).expect(200);
      expect(reported.body).toEqual({ state: 'open', requestId: expect.any(String), stop: false });
      const parked = await detail(run.id);
      expect(parked).toMatchObject({
        status: 'awaiting_answer',
        openQuestion: {
          requestId: reported.body.requestId,
          kind: 'clarification',
          phase: 'scope',
          questions: question().questions,
        },
      });

      await complete(first).expect(200);
      expect(await detail(run.id)).toMatchObject({ status: 'awaiting_answer', currentTurn: null });
      expect((await prisma.cloudAgentRunTurn.findUniqueOrThrow({ where: { id: first.id } })).outcome).toBe(
        'question_asked',
      );

      await answer(run.id, reported.body.requestId, goodAnswers).expect(200);
      const resumed = await detail(run.id);
      expect(resumed).toMatchObject({ status: 'running', openQuestion: null, currentTurn: { state: 'queued' } });
      expect(resumed.questions).toEqual([
        expect.objectContaining({
          state: 'answered',
          answeredBy: MEMBER.id,
          answers: goodAnswers,
          askedInTurnId: first.id,
        }),
      ]);

      const second = await claimTurn();
      expect(second.body.run.sessionId).toBe(first.body.run.sessionId);
      expect(second.body.answer).toEqual({
        requestId: reported.body.requestId,
        toolUseId: 'toolu_ask_1',
        answers: { [COLOUR]: 'Blue', [FORMATS]: 'CSV, JSON, Parquet' },
      });
      expect(second.body.turn.inputText).toContain('Blue');

      const again = await answer(run.id, reported.body.requestId, goodAnswers).expect(409);
      expect(again.body.code).toBe('QUESTION_ALREADY_ANSWERED');
      expect(await pendingTurns(run.id)).toHaveLength(1);
    });

    it('an answer that arrives while the turn is completing queues exactly one resume turn at completion', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', question()).expect(200);

      await answer(run.id, reported.body.requestId, goodAnswers).expect(200);
      expect((await pendingTurns(run.id)).map((t) => t.id)).toEqual([turn.id]);

      await complete(turn).expect(200);
      const pending = await pendingTurns(run.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ state: 'queued', kind: 'scope' });
      const resumed = await claimTurn();
      expect(resumed.body.answer).toMatchObject({ requestId: reported.body.requestId });
    });

    it('two concurrent answers: one wins, the other is refused, and one resume turn is queued', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', question()).expect(200);
      await complete(turn).expect(200);

      const results = await Promise.all([
        answer(run.id, reported.body.requestId, goodAnswers),
        answer(run.id, reported.body.requestId, [{ labels: ['Red'] }, { labels: ['XLSX'] }]),
      ]);
      expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
      expect(await pendingTurns(run.id)).toHaveLength(1);
    });

    it.each([
      ['an unknown option', [{ labels: ['Green'] }, { labels: ['CSV'] }]],
      ['two options on a single-choice question', [{ labels: ['Red', 'Blue'] }, { labels: ['CSV'] }]],
      ['an unanswered question', [{ labels: ['Red'] }, { labels: [] }]],
      ['too few answers', [{ labels: ['Red'] }]],
    ])('refuses %s and leaves the question open', async (_name, answers) => {
      const run = await startRun();
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', question()).expect(200);

      await answer(run.id, reported.body.requestId, answers).expect(400);
      expect((await detail(run.id)).openQuestion).toMatchObject({ requestId: reported.body.requestId });
    });

    it('a free-text "Other" answer alone answers a single-choice question', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', question()).expect(200);
      await complete(turn).expect(200);

      await answer(run.id, reported.body.requestId, [{ labels: [], other: 'Brand green' }, { labels: ['CSV'] }]).expect(
        200,
      );
      expect((await claimTurn()).body.answer.answers).toEqual({ [COLOUR]: 'Brand green', [FORMATS]: 'CSV' });
    });

    it('refuses a round of questions as one request, and five questions in one call, from a workflow without question batches', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      const five = Array.from({ length: 5 }, (_, index) => ({
        ...question().questions[0]!,
        question: `${COLOUR} (${index + 1})`,
      }));

      const batch = await turnCall(turn, 'questions', { toolUseId: 'ask_questions', questions: five, batch: {} });
      const call = await turnCall(turn, 'questions', { toolUseId: 'toolu_ask_5', questions: five });

      expect(batch.status).toBe(200);
      expect(batch.body).toMatchObject({ state: 'refused', stop: false });
      expect(call.body).toEqual({ state: 'refused', reason: 'One call asks at most 4 questions.', stop: false });
      const after = await detail(run.id);
      expect(after.status).toBe('running');
      expect(after.questions).toEqual([]);
    });

    it('a lease that expires after the turn parked a question completes the turn as paused', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', question()).expect(200);

      now = new Date(now.getTime() + 10 * 60_000);
      await sweep.tick();

      const row = await prisma.cloudAgentRunTurn.findUniqueOrThrow({ where: { id: turn.id } });
      expect(row).toMatchObject({ state: 'completed', outcome: 'question_asked', attempts: 1 });
      expect(await prisma.serviceToken.count({ where: { owningTurnId: turn.id } })).toBe(0);
      expect(await detail(run.id)).toMatchObject({ status: 'awaiting_answer', currentTurn: null });

      await answer(run.id, reported.body.requestId, goodAnswers).expect(200);
      expect(await pendingTurns(run.id)).toEqual([expect.objectContaining({ state: 'queued' })]);
    });

    it('hands the answers saved so far on a round of questions to the run, for whoever may answer and continue it, and the turn that asked queues the one resume', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      const stamp = { answeredBy: MEMBER.id, answeredAt: now.toISOString() };
      const round = await prisma.cloudAgentRunQuestion.create({
        data: {
          workspaceId,
          runId: run.id,
          kind: 'clarification',
          phase: 'scope',
          state: 'open',
          toolUseId: 'ask_questions:Round 2',
          questions: [1, 2, 3].map((n) => ({ ...question().questions[0]!, question: `${COLOUR} (${n})` })),
          answers: [{ labels: ['Blue'], ...stamp }, null, { labels: [], other: 'Brand green', ...stamp }],
          askedInTurnId: turn.id,
          askedAt: now,
        },
      });
      await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { status: 'awaiting_answer' } });
      const handOver = (user: { id: string }, inWorkspace = workspaceId) =>
        api()
          .post(
            `/api/v1/workspaces/${inWorkspace}/cloud-agent-runs/${run.id}/questions/${round.requestId}/save-in-part`,
          )
          .set('Authorization', human(user));
      const rules = (workflowAccess: object, workflowResponders: object) =>
        api()
          .put(`${runsBase()}/settings`)
          .set('Authorization', human(ADMIN))
          .send({ workflowAccess, workflowResponders })
          .expect(200);
      const ADMINS = { default: { minRole: 'admin' } };

      await handOver(CONSULTANT).expect(403);
      expect((await handOver(OUTSIDER, otherWorkspaceId).expect(404)).body.code).toBe('RUN_NOT_FOUND');
      // It takes both the access to start the workflow and the access to answer its runs.
      try {
        for (const [access, responders] of [
          [ADMINS, {}],
          [{}, ADMINS],
        ]) {
          await rules(access!, responders!);
          expect((await handOver(MEMBER).expect(403)).body).toMatchObject({
            code: 'WORKFLOW_NOT_ALLOWED',
            message: expect.stringContaining('handing a run of workflow "default" its saved answers'),
          });
        }
      } finally {
        await rules({}, {});
      }
      expect(await detail(run.id)).toMatchObject({ status: 'awaiting_answer', openQuestion: { state: 'open' } });

      const handed = await handOver(MEMBER).expect(200);
      expect(handed.body).toMatchObject({ status: 'running', openQuestion: null });
      expect(handed.body.questions).toEqual([
        expect.objectContaining({
          state: 'answered',
          batch: true,
          label: 'Round 2',
          answeredBy: MEMBER.id,
          slots: [
            expect.objectContaining({ labels: ['Blue'] }),
            null,
            expect.objectContaining({ other: 'Brand green' }),
          ],
        }),
      ]);
      // The turn that asked is still ending, so it queues the resume.
      expect((await pendingTurns(run.id)).map((pending) => pending.id)).toEqual([turn.id]);
      expect((await handOver(MEMBER).expect(409)).body.code).toBe('QUESTION_ALREADY_ANSWERED');

      await complete(turn).expect(200);
      const pending = await pendingTurns(run.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.inputText).toBe(
        [
          'The answers of Round 2 were saved before all its questions were answered. These are the answers saved so far to its 3 questions, in the order of the file:',
          '1. Blue',
          '2.',
          '3. Brand green',
          'A number with nothing after it has no answer yet.',
          'Continue where you stopped.',
        ].join('\n'),
      );
    });

    it('a member of another workspace cannot answer through it', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', question()).expect(200);

      const foreign = await api()
        .post(
          `/api/v1/workspaces/${otherWorkspaceId}/cloud-agent-runs/${run.id}/questions/${reported.body.requestId}/answer`,
        )
        .set('Authorization', human(OUTSIDER))
        .send({ answers: goodAnswers })
        .expect(404);
      expect(foreign.body.code).toBe('RUN_NOT_FOUND');
      expect((await detail(run.id)).status).toBe('awaiting_answer');
    });
  });

  describe('assume policy', () => {
    it('answers at once, keeps the run going and records the assumptions the proposal lists', async () => {
      const run = await startRun({ questionsPolicy: 'assume' });
      const turn = await claimTurn();

      const reported = await turnCall(turn, 'questions', question()).expect(200);
      expect(reported.body).toMatchObject({ state: 'auto_answered', requestId: expect.any(String) });
      expect(reported.body.answers[COLOUR]).toMatch(/No one is available to answer/);
      expect(reported.body.answers[FORMATS]).toMatch(/assumptions/);

      const during = await detail(run.id);
      expect(during).toMatchObject({ status: 'running', openQuestion: null });
      expect(during.questions).toEqual([expect.objectContaining({ state: 'auto_answered', answeredBy: null })]);

      await turnCall(turn, 'propose-scope', proposal({ assumptions: ['The button is blue'] })).expect(200);
      await complete(turn).expect(200);
      expect(await detail(run.id)).toMatchObject({
        status: 'awaiting_scope_acceptance',
        assumptions: [{ phase: 'scope', text: 'The button is blue' }],
      });
    });
  });

  describe('a question about a draft', () => {
    const versions = async (runId: string) =>
      (await api().get(`${runsBase()}/${runId}/specs`).set('Authorization', human(MEMBER)).expect(200)).body
        .versions as Array<{ version: number; status: string; markdown: string }>;
    const review = (runId: string, version: number, action: 'accept' | 'request-changes') =>
      api()
        .post(`${runsBase()}/${runId}/specs/${version}/${action}`)
        .set('Authorization', human(MEMBER))
        .send({ text: 'Please revise.' });

    it('shows the draft its turn saved, as a draft nobody reviews, and keeps it beside the answered question', async () => {
      const run = await startRun();
      const first = await claimTurn();
      await turnCall(first, 'propose-scope', proposal({ specMarkdown: '# Draft\n\nTwo ways forward.' })).expect(200);
      expect(await versions(run.id)).toEqual([]);

      const reported = await turnCall(first, 'questions', question()).expect(200);
      await complete(first).expect(200);
      expect(await detail(run.id)).toMatchObject({
        status: 'awaiting_answer',
        latestSpec: null,
        openQuestion: { requestId: reported.body.requestId, draftVersion: 1 },
      });
      expect(await versions(run.id)).toMatchObject([
        { version: 1, status: 'draft', markdown: '# Draft\n\nTwo ways forward.' },
      ]);
      expect((await review(run.id, 1, 'accept').expect(409)).body.code).toBe('SPEC_VERSION_STALE');
      expect((await review(run.id, 1, 'request-changes').expect(409)).body.code).toBe('SPEC_VERSION_STALE');

      await answer(run.id, reported.body.requestId, goodAnswers).expect(200);
      const second = await claimTurn();
      await turnCall(second, 'propose-scope', proposal()).expect(200);
      await complete(second).expect(200);

      const proposed = await detail(run.id);
      expect(proposed).toMatchObject({
        status: 'awaiting_scope_acceptance',
        latestSpec: { version: 2, status: 'proposed' },
      });
      expect(proposed.questions).toEqual([expect.objectContaining({ state: 'answered', draftVersion: 1 })]);
      expect(await versions(run.id)).toMatchObject([
        { version: 1, status: 'draft' },
        { version: 2, status: 'proposed' },
      ]);
      expect((await review(run.id, 1, 'accept').expect(409)).body.code).toBe('SPEC_VERSION_STALE');
      await review(run.id, 2, 'accept').expect(200);
      expect((await versions(run.id)).map((spec) => spec.status)).toEqual(['draft', 'accepted']);
    });

    it('keeps the draft hidden when the question was answered at once and no person reads it', async () => {
      const run = await startRun({ questionsPolicy: 'assume' });
      const turn = await claimTurn();
      await turnCall(turn, 'propose-scope', proposal()).expect(200);
      await turnCall(turn, 'questions', question()).expect(200);

      expect(await versions(run.id)).toEqual([]);
      expect((await detail(run.id)).questions).toEqual([
        expect.objectContaining({ state: 'auto_answered', draftVersion: null }),
      ]);
    });
  });

  describe('policy per phase', () => {
    it('parks a scope question but answers an implement question at once when only implement assumes', async () => {
      const run = await startRun({ scopeAcceptancePolicy: 'automatic' });
      await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { implementQuestionsPolicy: 'assume' } });

      await complete(await claimTurn()).expect(200);
      const scope = await claimTurn();
      expect(scope.body.run.questionsPolicy).toBe('pause');
      expect(scope.body.turn.inputText).toMatch(/Finish with propose_scope, or ask a person through AskUserQuestion/);
      const parked = await turnCall(scope, 'questions', question()).expect(200);
      expect(parked.body).toMatchObject({ state: 'open' });
      await complete(scope).expect(200);
      await answer(run.id, parked.body.requestId, goodAnswers).expect(200);

      const resumed = await claimTurn();
      await turnCall(resumed, 'propose-scope', proposal()).expect(200);
      await complete(resumed).expect(200);

      const implement = await claimTurn();
      expect(implement.body.turn.kind).toBe('implement');
      expect(implement.body.run.questionsPolicy).toBe('assume');
      const answered = await turnCall(implement, 'questions', question('toolu_ask_2')).expect(200);
      expect(answered.body).toMatchObject({ state: 'auto_answered' });

      await complete(implement).expect(200);
      expect((await claimTurn()).body.turn.inputText).toMatch(/Finish on stated assumptions: call submit_result/);
    });
  });

  describe('outcome-less turns', () => {
    it('get one nudge under pause, and a second in a row fails the run with the agent’s last message', async () => {
      const run = await startRun();
      const first = await claimTurn();
      await complete(first, { lastMessage: 'Reading the PRD.' }).expect(200);

      const nudged = await claimTurn();
      expect(nudged.body.run.sessionId).toBe(first.body.run.sessionId);
      expect(nudged.body.turn.inputText).toMatch(/propose_scope/);
      expect(nudged.body.turn.inputText).toMatch(/AskUserQuestion/);

      await complete(nudged, { lastMessage: 'I am not sure which service owns exports.' }).expect(200);
      expect(await detail(run.id)).toMatchObject({
        status: 'failed',
        failureCode: 'no_outcome',
        failureReason: 'I am not sure which service owns exports.',
        currentTurn: null,
      });
    });

    it('are nudged to finish on stated assumptions under assume', async () => {
      await startRun({ questionsPolicy: 'assume' });
      await complete(await claimTurn()).expect(200);
      expect((await claimTurn()).body.turn.inputText).toMatch(/assumptions/);
    });

    it('a question between two outcome-less turns resets the count', async () => {
      const run = await startRun();
      await complete(await claimTurn()).expect(200);

      const asking = await claimTurn();
      const reported = await turnCall(asking, 'questions', question()).expect(200);
      await complete(asking).expect(200);
      await answer(run.id, reported.body.requestId, goodAnswers).expect(200);

      await complete(await claimTurn()).expect(200);
      expect(await detail(run.id)).toMatchObject({ status: 'running', currentTurn: { state: 'queued' } });
    });
  });

  describe('waiting limit', () => {
    it('fails a run forgotten in awaiting_answer with waiting_expired; elapsed time never answers', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', question()).expect(200);
      await complete(turn).expect(200);

      now = new Date(now.getTime() + 7 * DAY - HOUR);
      await sweep.tick();
      expect((await detail(run.id)).status).toBe('awaiting_answer');

      now = new Date(now.getTime() + 2 * HOUR);
      await sweep.tick();
      const failed = await detail(run.id);
      expect(failed).toMatchObject({ status: 'failed', failureCode: 'waiting_expired', openQuestion: null });
      expect(failed.questions).toEqual([expect.objectContaining({ state: 'cancelled', answers: null })]);
      expect(await pendingTurns(run.id)).toEqual([]);

      const late = await answer(run.id, reported.body.requestId, goodAnswers).expect(409);
      expect(late.body.code).toBe('RUN_TERMINAL');
    });

    it('fails a run whose scope waits for review longer than the limit', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      await turnCall(turn, 'propose-scope', proposal()).expect(200);
      await complete(turn).expect(200);
      expect((await detail(run.id)).status).toBe('awaiting_scope_acceptance');

      now = new Date(now.getTime() + 7 * DAY + HOUR);
      await sweep.tick();
      expect(await detail(run.id)).toMatchObject({ status: 'failed', failureCode: 'waiting_expired' });
    });
  });
  describe('Slack message to the member who started the run', () => {
    const warnings = async (runId: string) =>
      (await prisma.cloudAgentRunEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } }))
        .map((event) => event.payload as { code?: string; text?: string })
        .filter((payload) => payload.code === 'warning')
        .map((payload) => payload.text);

    async function parkQuestion() {
      const run = await startRun();
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', question()).expect(200);
      await complete(turn).expect(200);
      return { run, requestId: reported.body.requestId as string, issueKey: `PROJ-${issueSeed}` };
    }

    it('goes out once per wait, with the issue key and the run link and nothing the agent wrote', async () => {
      const { run, requestId, issueKey } = await parkQuestion();
      await sweep.tick();
      await sweep.tick();

      expect(slack.sent).toHaveLength(1);
      expect(slack.sent[0].userId).toBe('U_MEMBER');
      expect(slack.sent[0].text).toMatch(/has questions and waits for your answers: /);
      expect(slack.sent[0].text).toContain(`${issueKey} `);
      const [line, waiting, ...rest] = slack.sent[0].text.split('\n');
      expect(line!.endsWith(`/w/carq-${RUN}/agent-runs/${run.id}`)).toBe(true);
      expect(waiting).toBe('Questions waiting: 2.');
      expect(rest).toEqual([]);
      expect(slack.sent[0].text).not.toContain(COLOUR);

      await answer(run.id, requestId, goodAnswers).expect(200);
      const next = await claimTurn();
      await turnCall(next, 'propose-scope', proposal()).expect(200);
      await complete(next).expect(200);
      await sweep.tick();

      expect(slack.sent).toHaveLength(2);
      expect(slack.sent[1].text).toMatch(/has a proposal and waits for you to accept it or send it back: /);
      expect(slack.sent[1].text).not.toContain(proposal().title);
      expect(await warnings(run.id)).toEqual([]);
    });

    it('finds the member by their Slack email when an admin set one', async () => {
      const member = { workspaceId_userId: { workspaceId, userId: MEMBER.id } };
      await prisma.workspaceMember.update({ where: member, data: { slackEmail: 'm@slack.example.com' } });
      slack.users = new Map([['m@slack.example.com', 'U_ALIAS']]);
      await parkQuestion();
      await sweep.tick();
      await prisma.workspaceMember.update({ where: member, data: { slackEmail: null } });

      expect(slack.sent.map((sent) => sent.userId)).toEqual(['U_ALIAS']);
    });

    it('is not sent for a run of a workspace the Slack app does not serve', async () => {
      slackNotices.workspaceId = otherWorkspaceId;
      const { run } = await parkQuestion();
      await sweep.tick();

      expect(slack.sent).toEqual([]);
      expect(await warnings(run.id)).toEqual([]);
    });

    it('is not sent for a wait that ended before the sweep, or for a run nobody started', async () => {
      const answered = await parkQuestion();
      await answer(answered.run.id, answered.requestId, goodAnswers).expect(200);
      await claimTurn();

      const unowned = await startRun();
      await prisma.cloudAgentRun.update({ where: { id: unowned.id }, data: { startedBy: null } });
      const turn = await claimTurn();
      await turnCall(turn, 'questions', question()).expect(200);
      await complete(turn).expect(200);

      await sweep.tick();
      expect(slack.sent).toEqual([]);
      expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: unowned.id } })).slackNotice).toBeNull();
    });

    it.each([
      ['Slack does not know the email', () => slack.users.clear(), /Slack has no user with the email/],
      ['Slack refuses the token', () => (slack.failure = new SlackError('token_revoked', false)), /\(token_revoked\)/],
    ])('when %s the run gets one warning and keeps waiting', async (_name, arrange, reason) => {
      const { run } = await parkQuestion();
      arrange();
      await sweep.tick();
      await sweep.tick();

      expect(slack.sent).toEqual([]);
      expect(await warnings(run.id)).toEqual([expect.stringMatching(reason)]);
      expect((await detail(run.id)).status).toBe('awaiting_answer');
    });

    it('leaves a wait that began after its claim to the sweep that claims that wait', async () => {
      await parkQuestion();
      const second = await parkQuestion();
      // The sweep takes runs oldest first; both were created at the same test-clock instant.
      await prisma.cloudAgentRun.update({
        where: { id: second.run.id },
        data: { createdAt: new Date(now.getTime() + 1000) },
      });
      slack.afterPost = () => {
        slack.afterPost = null;
        return prisma.cloudAgentRun.update({
          where: { id: second.run.id },
          data: {
            waitingSince: new Date(now.getTime() + 1000),
            slackNotice: { state: 'pending', attempts: 0, nextAttemptAt: now.toISOString() },
          },
        });
      };

      await sweep.tick();
      expect(slack.sent).toHaveLength(1);
      await sweep.tick();
      expect(slack.sent).toHaveLength(2);
    });

    it('tells that the run ended, with the pull requests recorded for it', async () => {
      const { run } = await parkQuestion();
      await sweep.tick();
      const url = 'https://github.com/acme/api/pull/7';
      await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { pullRequests: [{ url }] } });
      now = new Date(now.getTime() + 7 * DAY + HOUR);
      await sweep.tick();
      await sweep.tick();

      expect(slack.sent).toHaveLength(2);
      expect(slack.sent[1].text).toMatch(/has failed: /);
      expect(slack.sent[1].text).toContain(`/agent-runs/${run.id}\nPull request: ${url}`);
    });

    it('keeps the message of a second end that came while the first one was being sent', async () => {
      const { run } = await parkQuestion();
      now = new Date(now.getTime() + 7 * DAY + HOUR);
      slack.afterPost = () => {
        slack.afterPost = null;
        return prisma.cloudAgentRun.update({
          where: { id: run.id },
          data: { slackNotice: { state: 'pending', attempts: 0, nextAttemptAt: now.toISOString() } },
        });
      };

      await sweep.tick();
      expect(slack.sent).toHaveLength(1);
      await sweep.tick();
      expect(slack.sent).toHaveLength(2);
    });

    it('is retried while Slack cannot be reached, and given up after five attempts', async () => {
      const recovered = await parkQuestion();
      slack.failure = new SlackError('http_503', true);
      await sweep.tick();
      await sweep.tick();
      expect(await warnings(recovered.run.id)).toEqual([]);
      slack.failure = null;
      now = new Date(now.getTime() + 61_000);
      await sweep.tick();
      expect(slack.sent).toHaveLength(1);

      const lost = await parkQuestion();
      slack.failure = new TypeError('fetch failed');
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        expect(await warnings(lost.run.id)).toEqual([]);
        await sweep.tick();
        now = new Date(now.getTime() + 61_000);
      }
      expect(slack.sent).toHaveLength(1);
      expect(await warnings(lost.run.id)).toEqual([expect.stringMatching(/Slack could not be reached/)]);
      expect((await detail(lost.run.id)).status).toBe('awaiting_answer');
    });
  });
});
