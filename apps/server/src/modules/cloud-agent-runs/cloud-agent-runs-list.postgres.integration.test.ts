import { seedMembers } from '../../database/seed-members.test-support.js';
import '../../config/load-env.js';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeliveryKind, PhaseGate, RepositoryMode, type WorkflowShape } from '@coredoc/core/agent-runner';
import { AuthService } from '../../auth/auth.service.js';
import { STORAGE_CONFIG, configFromEnv } from '../../config/app-config.js';
import { ControlPlaneService } from '../../database/control-plane.service.js';
import { buildPrismaAdapter } from '../../database/create-prisma-client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { PrismaClient } from '../../generated/prisma/client.js';
import { JIRA_CLIENT_FACTORY } from '../delivery/jira-importer.service.js';
import { CLOUD_AGENT_RUN_ARCHIVE_STORE } from './cloud-agent-run-archive.store.js';
import { CloudAgentRunsController } from './cloud-agent-runs.controller.js';
import { cloudAgentRunsCoreProviders } from './cloud-agent-runs.module.js';
import { DEFAULT_WORKFLOW, FakeJira, InMemoryArchiveStore } from './cloud-agent-runs.test-support.js';

const TEST_DATABASE_URL = process.env.CLOUD_AGENT_RUNS_TEST_DATABASE_URL ?? '';
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const ALICE = { id: `${RUN}-alice`, email: 'alice@example.test' };
const BOB = { id: `${RUN}-bob`, email: 'bob@example.test' };

const REVIEW: WorkflowShape = {
  id: 'review',
  title: 'Review',
  repositories: RepositoryMode.None,
  delivery: DeliveryKind.None,
  phases: [
    { id: 'questions', gate: PhaseGate.Acceptance },
    { id: 'report', gate: PhaseGate.None },
  ],
};

describe.skipIf(!TEST_DATABASE_URL)('cloud agent runs list filters (PostgreSQL integration)', () => {
  let prisma: PrismaClient;
  let pool: ReturnType<typeof buildPrismaAdapter>;
  let previousDatabaseUrl: string | undefined;
  let app: INestApplication;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let seed = 0;
  const base = new Date('2026-11-01T10:00:00.000Z');

  /** Each run a minute after the previous, so the list's newest-first order is the reverse of creation. */
  async function createRun(fields: {
    issueKey?: string | null;
    issueTitle?: string | null;
    displayTitle?: string | null;
    status?: string;
    shape?: WorkflowShape;
    startedBy?: string | null;
    inWorkspace?: string;
  }) {
    seed += 1;
    const shape = fields.shape ?? DEFAULT_WORKFLOW;
    const issueKey = fields.issueKey === undefined ? `ACME-${seed}` : fields.issueKey;
    return prisma.cloudAgentRun.create({
      data: {
        workspaceId: fields.inWorkspace ?? workspaceId,
        jiraIssueId: issueKey ? `${RUN}-${seed}` : null,
        issueKey,
        issueTitle: fields.issueTitle ?? null,
        displayTitle: fields.displayTitle ?? null,
        trigger: fields.startedBy === null ? 'jira_label' : 'manual',
        startedBy: fields.startedBy === undefined ? ALICE.id : fields.startedBy,
        runOwnerId: ALICE.id,
        status: fields.status ?? 'done',
        phase: shape.phases[0]!.id,
        scopeQuestionsPolicy: 'pause',
        scopeAcceptancePolicy: 'required',
        runOrdinal: 1,
        branch: `coredoc/run-${seed}`,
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
    await seedMembers(prisma, [
      { workspaceId, userId: ALICE.id, email: ALICE.email, role: 'member' },
      { workspaceId, userId: BOB.id, email: BOB.email, role: 'member' },
      { workspaceId: otherWorkspaceId, userId: ALICE.id, email: ALICE.email, role: 'member' },
    ]);

    const users = new Map([ALICE, BOB].map((user) => [user.id, user]));
    const storage = configFromEnv().storage;
    const jira = new FakeJira();
    const moduleRef = await Test.createTestingModule({
      controllers: [CloudAgentRunsController],
      providers: [
        { provide: PrismaService, useValue: prisma as unknown as PrismaService },
        ControlPlaneService,
        ...cloudAgentRunsCoreProviders,
        { provide: JIRA_CLIENT_FACTORY, useValue: () => jira.client() },
        { provide: CLOUD_AGENT_RUN_ARCHIVE_STORE, useValue: new InMemoryArchiveStore() },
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
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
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

  const list = (query: string, as = ALICE, inWorkspace = workspaceId) =>
    request(app.getHttpServer())
      .get(`/api/v1/workspaces/${inWorkspace}/cloud-agent-runs?${query}`)
      .set('Authorization', `Bearer jwt:${as.id}`);
  const ids = (body: { runs: Array<{ id: string }> }) => body.runs.map((run) => run.id);

  it('filters by workflow, status, author and search, alone and combined, in the database query', async () => {
    const failedDefault = await createRun({ status: 'failed', issueTitle: 'Export orders' });
    const waitingReview = await createRun({
      status: 'awaiting_answer',
      shape: REVIEW,
      issueKey: null,
      displayTitle: 'Quarterly report',
      startedBy: BOB.id,
    });
    const doneReview = await createRun({ shape: REVIEW, issueKey: 'PROJ-120', issueTitle: 'Import customers' });
    const fromJira = await createRun({ status: 'failed', issueKey: 'PROJ-7', startedBy: null });
    await createRun({ status: 'failed', inWorkspace: otherWorkspaceId, issueTitle: 'Export orders' });

    expect(ids((await list('workflow=review').expect(200)).body)).toEqual([doneReview.id, waitingReview.id]);
    expect(ids((await list('status=failed').expect(200)).body)).toEqual([fromJira.id, failedDefault.id]);
    expect(ids((await list('status=awaiting_answer,done&workflow=review').expect(200)).body)).toEqual([
      doneReview.id,
      waitingReview.id,
    ]);
    expect(ids((await list(`author=${BOB.id}`).expect(200)).body)).toEqual([waitingReview.id]);
    // A run the Jira trigger started has no author, so no author filter matches it.
    expect(ids((await list(`author=${ALICE.id}&status=failed`).expect(200)).body)).toEqual([failedDefault.id]);

    // The issue key, case-insensitively and anywhere in it; the run's and the issue's titles.
    expect(ids((await list('q=proj-12').expect(200)).body)).toEqual([doneReview.id]);
    expect(ids((await list('q=ROJ').expect(200)).body)).toEqual([fromJira.id, doneReview.id]);
    expect(ids((await list('q=quarterly').expect(200)).body)).toEqual([waitingReview.id]);
    expect(ids((await list('q=export&status=failed').expect(200)).body)).toEqual([failedDefault.id]);
    expect((await list('q=export&workflow=review').expect(200)).body).toEqual({ runs: [], nextOffset: null });
  });

  it('matches % and _ in a search as themselves', async () => {
    const percent = await createRun({ displayTitle: 'Coverage at 100% for imports' });
    const underscore = await createRun({ displayTitle: 'Rename user_id' });
    await createRun({ displayTitle: 'Rename userXid' });

    expect(ids((await list(`q=${encodeURIComponent('100%')}`).expect(200)).body)).toEqual([percent.id]);
    expect(ids((await list('q=user_id').expect(200)).body)).toEqual([underscore.id]);
    expect((await list(`q=${encodeURIComponent('%')}&workflow=review`).expect(200)).body.runs).toEqual([]);
    expect((await list(`q=${encodeURIComponent('\\')}`).expect(200)).body.runs).toEqual([]);
  });

  it('pages the filtered runs: the next offset counts only the runs that match', async () => {
    const queued = [];
    for (let index = 0; index < 3; index += 1) {
      queued.push(await createRun({ status: 'queued', displayTitle: `Paged ${index}` }));
      await createRun({ status: 'done', displayTitle: `Paged other ${index}` });
    }
    const first = await list('status=queued&limit=2').expect(200);
    expect(first.body).toMatchObject({ nextOffset: 2 });
    expect(ids(first.body)).toEqual([queued[2]!.id, queued[1]!.id]);
    const second = await list('status=queued&limit=2&offset=2').expect(200);
    expect(second.body).toMatchObject({ nextOffset: null });
    expect(ids(second.body)).toEqual([queued[0]!.id]);
  });

  it('lists only the workspace’s own runs, whatever the filters', async () => {
    const elsewhere = await createRun({ inWorkspace: otherWorkspaceId, displayTitle: 'Only elsewhere' });
    expect((await list('q=only%20elsewhere').expect(200)).body.runs).toEqual([]);
    expect(ids((await list('q=only%20elsewhere', ALICE, otherWorkspaceId).expect(200)).body)).toEqual([elsewhere.id]);
    await list('q=only%20elsewhere', BOB, otherWorkspaceId).expect(403);
  });

  it('refuses a filter it cannot apply', async () => {
    const res = await list('status=paused').expect(400);
    expect(res.body.message).toContain('status must be among');
    await list(`q=${'x'.repeat(101)}`).expect(400);
  });
});
