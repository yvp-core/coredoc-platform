import { seedMembers } from '../../database/seed-members.test-support.js';
import '../../config/load-env.js';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeliveryKind,
  PhaseGate,
  RepositoryMode,
  RUNNER_LEASE_HEADER,
  RUNNER_PROTOCOL_VERSION,
  type WorkflowShape,
} from '@coredoc/core/agent-runner';
import { AuthService } from '../../auth/auth.service.js';
import { STORAGE_CONFIG, configFromEnv } from '../../config/app-config.js';
import { ControlPlaneService } from '../../database/control-plane.service.js';
import { buildPrismaAdapter } from '../../database/create-prisma-client.js';
import { encrypt } from '../../database/encryption.js';
import { PrismaService } from '../../database/prisma.service.js';
import { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { McpAuthKind } from '../../mcp/mcp-auth-context.js';
import { AgentJiraTools } from '../../mcp/tools/agent-jira.tools.js';
import { GITHUB_CLIENT_FACTORY } from '../delivery/github-importer.service.js';
import { JIRA_CLIENT_FACTORY } from '../delivery/jira-importer.service.js';
import { TokensController } from '../tokens/tokens.controller.js';
import { TokensService } from '../tokens/tokens.service.js';
import { CLOUD_AGENT_RUN_ARCHIVE_STORE } from './cloud-agent-run-archive.store.js';
import { CloudAgentRunIssueReader } from './cloud-agent-run-issue-reader.js';
import { CloudAgentRunSweep } from './cloud-agent-run-sweep.service.js';
import { CloudAgentRunTrigger } from './cloud-agent-run-trigger.service.js';
import { CloudAgentRunnerController } from './cloud-agent-runner.controller.js';
import { CloudAgentRunsController } from './cloud-agent-runs.controller.js';
import {
  CLOUD_AGENT_RUNS_CLOCK,
  CLOUD_AGENT_RUNS_RETRY_DELAY,
  cloudAgentRunsCoreProviders,
} from './cloud-agent-runs.module.js';
import {
  advertising,
  FakeGithubPulls,
  FakeJira,
  InMemoryArchiveStore,
  paragraphDoc,
  setAgentRunsEnabled,
} from './cloud-agent-runs.test-support.js';
import { RUNNER_RATE_LIMIT } from './runner-rate-limit.guard.js';

const TEST_DATABASE_URL = process.env.CLOUD_AGENT_RUNS_TEST_DATABASE_URL ?? '';
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const ADMIN = { id: `${RUN}-admin`, email: 'admin@example.com' };
const MEMBER = { id: `${RUN}-member`, email: 'member@example.com' };

const PHASES = [
  { id: 'find', gate: PhaseGate.Acceptance },
  { id: 'report', gate: PhaseGate.None },
];

/** Starts from a link, with an optional comment; no repositories, nothing delivered. */
const FROM_LINK: WorkflowShape = {
  id: 'from-link',
  title: 'Link to proposal',
  repositories: RepositoryMode.None,
  delivery: DeliveryKind.None,
  tools: { jira: [], google: [], intent: [] },
  phases: PHASES,
  input: {
    fields: [
      { name: 'link', type: 'url', label: 'Source link', required: true },
      { name: 'comment', type: 'text', label: 'Comment', required: false },
    ],
  },
};

/** The same kind of workflow without a declared input: it starts from an issue, as every workflow did. */
const FROM_ISSUE: WorkflowShape = { ...FROM_LINK, id: 'from-issue', title: 'Issue to proposal', input: undefined };

/** One phase, which is both the first and the final one. */
const ONE_PHASE: WorkflowShape = {
  ...FROM_LINK,
  id: 'link-report',
  title: 'Link to report',
  phases: [{ id: 'report', gate: PhaseGate.None }],
};

/** Named by its version, with a choice from a list and a paragraph. */
const RELEASE_NOTES: WorkflowShape = {
  ...FROM_LINK,
  id: 'release-notes',
  title: 'Release notes',
  input: {
    fields: [
      { name: 'version', type: 'text', label: 'Version', required: true, title: true },
      { name: 'channel', type: 'select', label: 'Channel', required: true, options: ['stable', 'beta'] },
      { name: 'highlights', type: 'longtext', label: 'Highlights', required: false },
    ],
  },
};

/** Its input stays the only task source once the run has an issue. */
const INPUT_ONLY: WorkflowShape = { ...FROM_LINK, id: 'input-only', title: 'Input only', prd: false };

const LINK = 'https://docs.example.com/proposal';

interface Runner {
  token: string;
  versions: ReturnType<typeof advertising>;
}
type Turn = { id: string; lease: string; runner: Runner; body: Response['body'] };

describe.skipIf(!TEST_DATABASE_URL)('cloud agent runs: started from an input (PostgreSQL integration)', () => {
  let prisma: PrismaClient;
  let pool: ReturnType<typeof buildPrismaAdapter>;
  let previousDatabaseUrl: string | undefined;
  let previousEncryptionKey: string | undefined;
  let app: INestApplication;
  let sweep: CloudAgentRunSweep;
  let workspaceId: string;
  let runner: Runner;
  let issueSeed = 0;
  let tokenSeed = 0;
  const jira = new FakeJira();
  const github = new FakeGithubPulls();
  const now = new Date();

  async function addJiraConnector(): Promise<void> {
    const connector = await prisma.deliveryConnector.create({
      data: {
        workspaceId,
        provider: 'jira',
        displayName: 'Jira',
        baseUrl: 'https://example.atlassian.net',
        credentialsEncrypted: encrypt(JSON.stringify({ email: 'bot@example.com', apiToken: 'jira-token' })),
        config: { projects: ['PROJ'] },
      },
    });
    await prisma.deliveryStatusMap.createMany({
      data: [
        { workspaceId, connectorId: connector.id, statusRaw: 'To Do', lifecycle: null },
        { workspaceId, connectorId: connector.id, statusRaw: 'In Progress', lifecycle: 'active' },
        { workspaceId, connectorId: connector.id, statusRaw: 'Done', lifecycle: 'completed' },
      ],
    });
  }

  beforeAll(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousEncryptionKey = process.env.SERVER_ENCRYPTION_KEY;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SERVER_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    pool = buildPrismaAdapter();
    prisma = new PrismaClient({ adapter: pool?.adapter } as never);
    await prisma.$connect();

    const workspace = await prisma.workspace.create({
      data: { name: `cari-${RUN}`, slug: `cari-${RUN}`, deliveryEnabled: true },
    });
    workspaceId = workspace.id;
    await seedMembers(prisma, [
      { workspaceId, userId: ADMIN.id, email: ADMIN.email, role: 'admin' },
      { workspaceId, userId: MEMBER.id, email: MEMBER.email, role: 'member' },
    ]);
    await addJiraConnector();
    await prisma.deliveryConnector.create({
      data: {
        workspaceId,
        provider: 'github',
        displayName: 'GitHub',
        credentialsEncrypted: encrypt('ghp_read_only'),
        config: { repos: [] },
      },
    });

    const users = new Map([ADMIN, MEMBER].map((user) => [user.id, user]));
    const storage = configFromEnv().storage;
    const moduleRef = await Test.createTestingModule({
      controllers: [CloudAgentRunsController, CloudAgentRunnerController, TokensController],
      providers: [
        { provide: PrismaService, useValue: prisma as unknown as PrismaService },
        ControlPlaneService,
        TokensService,
        ...cloudAgentRunsCoreProviders,
        { provide: CLOUD_AGENT_RUNS_CLOCK, useValue: () => now },
        { provide: CLOUD_AGENT_RUNS_RETRY_DELAY, useValue: () => 0 },
        { provide: JIRA_CLIENT_FACTORY, useValue: () => jira.client() },
        { provide: GITHUB_CLIENT_FACTORY, useValue: () => github.client() },
        { provide: CLOUD_AGENT_RUN_ARCHIVE_STORE, useValue: new InMemoryArchiveStore() },
        { provide: RUNNER_RATE_LIMIT, useValue: { burst: 10_000, refillPerSec: 100 } },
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

    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    await app.init();
    await app.listen(0, '127.0.0.1');
    sweep = moduleRef.get(CloudAgentRunSweep);

    await setAgentRunsEnabled(prisma, workspaceId);
    // Every status an issue's run would move its issue to, so a Jira call for a run without one would show.
    await api()
      .put(`${runsBase()}/settings`)
      .set('Authorization', human(ADMIN))
      .send({
        takeOverOwnership: true,
        maxStartedRuns: 50,
        startedStatus: 'In Progress',
        failedStatus: 'Blocked',
        cancelledStatus: 'Won’t Do',
      })
      .expect(200);
    runner = await advertise([FROM_LINK, FROM_ISSUE, ONE_PHASE, RELEASE_NOTES, INPUT_ONLY]);
  });

  afterAll(async () => {
    await app?.close();
    if (workspaceId) await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => undefined);
    await prisma.$disconnect();
    if (pool?.pool) await pool.pool.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousEncryptionKey === undefined) delete process.env.SERVER_ENCRYPTION_KEY;
    else process.env.SERVER_ENCRYPTION_KEY = previousEncryptionKey;
  });

  beforeEach(async () => {
    await prisma.cloudAgentRunTurn.updateMany({
      where: { workspaceId, state: { in: ['queued', 'claimed'] } },
      data: { state: 'abandoned' },
    });
    await prisma.cloudAgentRun.updateMany({
      where: { workspaceId, status: { notIn: ['done', 'failed', 'cancelled'] } },
      data: { status: 'cancelled' },
    });
    await sweep.tick();
  });

  const api = () => request(app.getHttpServer());
  const human = (user: { id: string }) => `Bearer jwt:${user.id}`;
  const runsBase = () => `/api/v1/workspaces/${workspaceId}/cloud-agent-runs`;
  const runnerBase = () => `/api/v1/workspaces/${workspaceId}/agent-runner`;

  const claim = (as: Runner) =>
    api()
      .post(`${runnerBase()}/claim`)
      .set('Authorization', `Bearer ${as.token}`)
      .send({ protocolVersion: RUNNER_PROTOCOL_VERSION, versions: as.versions });

  /** A runner token whose first claim, with nothing queued for it, advertises the workflows. */
  async function advertise(workflows: WorkflowShape[]): Promise<Runner> {
    tokenSeed += 1;
    const minted = await api()
      .post(`/api/v1/workspaces/${workspaceId}/tokens`)
      .set('Authorization', human(ADMIN))
      .send({ name: `input-runner-${tokenSeed}`, scope: 'agent-runner' })
      .expect(201);
    const made = { token: minted.body.token as string, versions: advertising({ runner: '0.0.1-test' }, workflows) };
    await claim(made).expect(204);
    return made;
  }

  async function claimTurn(as: Runner = runner): Promise<Turn> {
    const res = await claim(as).expect(200);
    return { id: res.body.turn.id as string, lease: res.body.lease.token as string, runner: as, body: res.body };
  }

  const fail = (turn: Turn) =>
    api()
      .post(`${runnerBase()}/turns/${turn.id}/complete`)
      .set('Authorization', `Bearer ${turn.runner.token}`)
      .set(RUNNER_LEASE_HEADER, turn.lease)
      .send({
        outcome: { kind: 'failed', code: 'agent_error', reason: 'boom' },
        spend: { costUsd: 0.5, sdkTurns: 4 },
        versions: turn.runner.versions,
        repositories: [],
        deliveries: [],
      });

  const complete = (turn: Turn) =>
    api()
      .post(`${runnerBase()}/turns/${turn.id}/complete`)
      .set('Authorization', `Bearer ${turn.runner.token}`)
      .set(RUNNER_LEASE_HEADER, turn.lease)
      .send({
        outcome: { kind: 'ended' },
        spend: { costUsd: 0.5, sdkTurns: 4 },
        versions: turn.runner.versions,
        repositories: [],
        deliveries: [],
      });

  const turnCall = (turn: Turn, action: string, body: Record<string, unknown>) =>
    api()
      .post(`${runnerBase()}/turns/${turn.id}/${action}`)
      .set('Authorization', `Bearer ${turn.runner.token}`)
      .set(RUNNER_LEASE_HEADER, turn.lease)
      .send(body);

  const PROPOSAL = { title: 'Proposal', summary: 'Drafted.', specMarkdown: '# Proposal\n', repositories: [] };

  function newIssue(): string {
    issueSeed += 1;
    return jira.add({
      key: `PROJ-${issueSeed}`,
      summary: `Proposal ${issueSeed}`,
      project: 'PROJ',
      description: paragraphDoc('A proposal to write.'),
    }).key;
  }

  const start = (body: Record<string, unknown>) =>
    api().post(runsBase()).set('Authorization', human(MEMBER)).send(body);

  const act = (runId: string, action: string, body: Record<string, unknown> = {}) =>
    api().post(`${runsBase()}/${runId}/${action}`).set('Authorization', human(MEMBER)).send(body);

  const detail = async (runId: string) =>
    (await api().get(`${runsBase()}/${runId}`).set('Authorization', human(MEMBER)).expect(200)).body;

  const runCount = () => prisma.cloudAgentRun.count({ where: { workspaceId } });

  /** A run of another workspace that carries the same change id, created before every run of a test. */
  async function runElsewhere(sourceId: string): Promise<{ id: string; workspaceId: string }> {
    const name = `cari-${RUN}-b`;
    const elsewhere = await prisma.workspace.create({ data: { name, slug: name } });
    return prisma.cloudAgentRun.create({
      data: {
        ...(await prisma.cloudAgentRun.findUniqueOrThrow({
          where: { id: sourceId },
          select: {
            changeId: true,
            trigger: true,
            runOwnerId: true,
            status: true,
            phase: true,
            scopeQuestionsPolicy: true,
            scopeAcceptancePolicy: true,
            workflow: true,
            maxSpendUsd: true,
            maxActiveSeconds: true,
            waitingLimitSeconds: true,
            maxTurnDurationSeconds: true,
            maxRepositories: true,
          },
        })),
        workspaceId: elsewhere.id,
        jiraIssueId: `${RUN}-elsewhere`,
        issueKey: 'ELSE-1',
        runOrdinal: 1,
        branch: 'coredoc/ELSE-1',
        workflowShape: FROM_ISSUE as never,
        sessionIds: {},
        createdAt: new Date(0),
      },
      select: { id: true, workspaceId: true },
    });
  }

  const document = (
    runId: string,
    version: number,
    status: 'accepted' | 'result',
    title: string,
    markdown: string,
    proposedAt: Date,
    inWorkspace = workspaceId,
  ) =>
    prisma.cloudAgentRunSpecVersion.create({
      data: { workspaceId: inWorkspace, runId, version, status, title, summary: '', markdown, content: {}, proposedAt },
    });

  it('starts a run from the workflow’s input without an issue, and reads no issue for it', async () => {
    const reads = jira.reads;

    const { body: run } = await start({
      workflow: 'from-link',
      input: { link: ` ${LINK} `, comment: '' },
    }).expect(201);

    expect(run).toMatchObject({
      issueKey: null,
      issueUrl: null,
      input: { link: LINK },
      branch: `coredoc/run-${run.id.slice(0, 8)}`,
      status: 'running',
    });
    const row = await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(row).toMatchObject({ jiraIssueId: null, issueKey: null, runOrdinal: 1 });
    expect(row.jiraOutcome).toEqual({});
    expect(jira.reads).toBe(reads);
    const listed = await api().get(runsBase()).set('Authorization', human(MEMBER)).expect(200);
    expect(listed.body.runs.find((row: { id: string }) => row.id === run.id)).toMatchObject({
      issueKey: null,
      input: { link: LINK },
    });
  });

  it('lets two runs without an issue be open at once', async () => {
    const first = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    const second = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);

    expect(second.body.id).not.toBe(first.body.id);
    expect(second.body.branch).not.toBe(first.body.branch);
    expect((await detail(first.body.id)).status).toBe('running');
  });

  it('hands the run to a runner with its input and no PRD', async () => {
    const { body: run } = await start({ workflow: 'from-link', input: { link: LINK, comment: 'Second draft' } }).expect(
      201,
    );

    const turn = await claimTurn();

    expect(turn.body).toMatchObject({
      run: { id: run.id, issueKey: null, input: { link: LINK, comment: 'Second draft' } },
      workflow: { id: 'from-link', input: FROM_LINK.input },
      turn: { kind: 'find' },
      prd: null,
    });
  });

  it('keeps a run without an issue from a runner that advertises its workflow without the input', async () => {
    const { body: run } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    // A runner image from before inputs: the same workflow, no `input` in its shape.
    const { input: _input, ...shapeBeforeInputs } = FROM_LINK;
    const older = await advertise([shapeBeforeInputs]);
    const queued = async (as: Runner) =>
      (await api().get(`${runnerBase()}/queue`).set('Authorization', `Bearer ${as.token}`).expect(200)).body.queued;

    try {
      expect(await queued(older)).toBe(0);
      await claim(older).expect(204);
      expect(await queued(runner)).toBe(1);
      expect((await claimTurn()).body.run.id).toBe(run.id);
    } finally {
      // Two shapes under one id make the workflow not startable, so the older runner goes before the next test.
      await prisma.serviceToken.deleteMany({ where: { workspaceId, name: `input-runner-${tokenSeed}` } });
    }
  });

  it('refuses a select value outside its options, and hands a chosen option and a longtext to the runner as typed', async () => {
    const before = await runCount();
    const refused = await start({ workflow: 'release-notes', input: { version: '4.2', channel: 'nightly' } }).expect(
      400,
    );
    expect(refused.body.message).toBe('input.channel must be one of the field’s options');
    expect(await runCount()).toBe(before);

    const input = { version: '4.2', channel: 'beta', highlights: 'Faster exports.\n\n# Fixes\n- Two' };
    const { body: run } = await start({ workflow: 'release-notes', input }).expect(201);
    expect(run.input).toEqual(input);

    const turn = await claimTurn();
    expect(turn.body).toMatchObject({
      run: { id: run.id, input },
      workflow: { id: 'release-notes', input: RELEASE_NOTES.input },
    });
  });

  it('keeps a run whose workflow has a select from a runner that advertises no field of that type', async () => {
    const { body: run } = await start({ workflow: 'release-notes', input: { version: '4.2', channel: 'beta' } }).expect(
      201,
    );
    // A runner image from before `select` and `longtext` cannot read this run's workflow, and its
    // manifest can declare the workflow only with the field types it knows.
    const older = await advertise([{ ...RELEASE_NOTES, input: FROM_LINK.input }]);

    try {
      await claim(older).expect(204);
      expect((await claimTurn()).body.run.id).toBe(run.id);
    } finally {
      await prisma.serviceToken.deleteMany({ where: { workspaceId, name: `input-runner-${tokenSeed}` } });
    }
  });

  it('names a run after its title field unless a person named it, and keeps that name when the agent sets one', async () => {
    const input = { version: 'Release 4.2', channel: 'stable' };
    const { body: run } = await start({ workflow: 'release-notes', input }).expect(201);
    expect(run.displayTitle).toBe('Release 4.2');

    const first = await claimTurn();
    const set = await turnCall(first, 'title', { title: 'Something else' }).expect(200);
    expect(set.body).toEqual({ accepted: true, title: 'Release 4.2', stop: false });
    expect((await detail(run.id)).displayTitle).toBe('Release 4.2');

    const named = await start({ workflow: 'release-notes', input, displayTitle: 'Spring release' }).expect(201);
    expect(named.body.displayTitle).toBe('Spring release');
  });

  it.each([
    { name: 'without a required field', input: { comment: 'Only a comment' }, message: 'input.link is required' },
    {
      name: 'with a link that is not http(s)',
      input: { link: 'ftp://example.com/a' },
      message: 'input.link must be an http(s) URL',
    },
    {
      name: 'with a field the workflow does not declare',
      input: { link: LINK, other: 'x' },
      message: 'input.other is not a field of this workflow',
    },
    { name: 'with neither an issue nor an input', input: undefined, message: 'input.link is required' },
  ])('refuses a start $name and creates no run', async ({ input, message }) => {
    const before = await runCount();

    const refused = await start({ workflow: 'from-link', input }).expect(400);

    expect(refused.body.message).toBe(message);
    expect(await runCount()).toBe(before);
  });

  it('refuses an input for a workflow that declares none, and still requires its issue', async () => {
    const before = await runCount();

    const withInput = await start({ workflow: 'from-issue', issueKey: newIssue(), input: { link: LINK } }).expect(400);
    const withoutIssue = await start({ workflow: 'from-issue' }).expect(400);

    expect(withInput.body.message).toBe('Workflow "from-issue" takes no input');
    expect(withoutIssue.body.message).toBe('issueKey must be a string');
    expect(await runCount()).toBe(before);
  });

  it('attaches the issue at start when a start names both an issue and an input', async () => {
    const issueKey = newIssue();

    const { body: run } = await start({ workflow: 'from-link', issueKey, input: { link: LINK } }).expect(201);

    expect(run).toMatchObject({ issueKey, input: { link: LINK }, branch: `coredoc/${issueKey}` });
    expect((await claimTurn()).body).toMatchObject({
      run: { issueKey, input: { link: LINK } },
      prd: { markdown: expect.stringContaining('A proposal to write.') },
    });
  });

  it('reads the issue of a workflow that takes no PRD for its checks, but hands the runner no PRD', async () => {
    const issueKey = newIssue();
    const { body: run } = await start({ workflow: 'input-only', issueKey, input: { link: LINK } }).expect(201);
    const reads = jira.reads;

    expect((await claimTurn()).body).toMatchObject({
      run: { id: run.id, issueKey, input: { link: LINK } },
      workflow: { id: 'input-only', prd: false },
      prd: null,
    });
    expect(jira.reads).toBeGreaterThan(reads);
  });

  it('sends the PRD to a run without an input whose workflow gave up the PRD after it started', async () => {
    const issueKey = newIssue();
    const { body: run } = await start({ workflow: 'input-only', issueKey, input: { link: LINK } }).expect(201);
    // As a run started from the issue alone, before the workflow set `prd: false`.
    await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { input: Prisma.DbNull } });

    expect((await claimTurn()).body).toMatchObject({
      run: { id: run.id, issueKey, input: null },
      workflow: { id: 'input-only', prd: false },
      prd: { markdown: expect.stringContaining('A proposal to write.') },
    });
  });

  it('refuses to start a workflow that takes no PRD from an issue alone', async () => {
    const before = await runCount();

    const refused = await start({ workflow: 'input-only', issueKey: newIssue() }).expect(400);

    expect(refused.body.message).toBe('Workflow "input-only" takes no PRD, so it starts from its input');
    expect(await runCount()).toBe(before);
  });

  it('makes no Jira call for a failed or a cancelled run without an issue', async () => {
    const failed = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    await fail(await claimTurn()).expect(200);
    const cancelled = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    await act(cancelled.body.id, 'cancel').expect(200);
    const reads = jira.reads;
    const calls = jira.calls.length;

    await sweep.tick();
    await sweep.tick();

    expect((await detail(failed.body.id)).status).toBe('failed');
    expect((await detail(cancelled.body.id)).status).toBe('cancelled');
    expect((await detail(cancelled.body.id)).jiraOutcome.transitions).toBeUndefined();
    expect(jira.reads).toBe(reads);
    expect(jira.calls.length).toBe(calls);
  });

  it('attaches the issue the first phase found, and is that issue’s run from then on', async () => {
    const issueKey = newIssue();
    const other = newIssue();
    const { body: run } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    const turn = await claimTurn();

    const early = await turnCall(turn, 'propose-scope', PROPOSAL).expect(200);
    expect(early.body).toMatchObject({
      accepted: false,
      errors: ['This run has no issue yet. Attach the issue with attach_issue first, then call again.'],
    });

    const attached = await turnCall(turn, 'attach-issue', { issueKey: issueKey.toLowerCase() }).expect(200);
    expect(attached.body).toEqual({ accepted: true, issueKey, stop: false });
    expect(await detail(run.id)).toMatchObject({
      issueKey,
      issueUrl: `https://example.atlassian.net/browse/${issueKey}`,
      input: { link: LINK },
      branch: run.branch,
    });
    expect(await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      jiraIssueId: jira.issues.get(issueKey)!.id,
      issueTitle: jira.issues.get(issueKey)!.summary,
      runOrdinal: 1,
    });

    const again = await turnCall(turn, 'attach-issue', { issueKey }).expect(200);
    expect(again.body).toEqual({ accepted: true, issueKey, stop: false });
    const changed = await turnCall(turn, 'attach-issue', { issueKey: other }).expect(200);
    expect(changed.body).toMatchObject({
      accepted: false,
      errors: [`This run is attached to ${issueKey}; an attached issue cannot be changed`],
    });

    // The started transition a run of an issue gets at promotion is queued by the attach.
    await sweep.tick();
    expect(jira.appliedOn(issueKey)).toEqual(['41']);
    expect(jira.appliedOn(other)).toEqual([]);

    expect((await turnCall(turn, 'propose-scope', PROPOSAL).expect(200)).body.accepted).toBe(true);
    const second = await start({ workflow: 'from-issue', issueKey }).expect(409);
    expect(second.body.message).toBe(`${issueKey} already has an active agent run`);
  });

  it('attaches no issue that has an open run, or that is outside the configured projects', async () => {
    const taken = newIssue();
    await start({ workflow: 'from-issue', issueKey: taken }).expect(201);
    await claimTurn();
    const outside = jira.add({ key: `OTHER-${issueSeed}`, summary: 'Elsewhere', project: 'OTHER' }).key;
    const { body: run } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    const turn = await claimTurn();

    const busy = await turnCall(turn, 'attach-issue', { issueKey: taken }).expect(200);
    const unreadable = await turnCall(turn, 'attach-issue', { issueKey: outside }).expect(200);

    expect(busy.body).toMatchObject({ accepted: false, errors: [`${taken} already has an active agent run`] });
    expect(unreadable.body).toMatchObject({
      accepted: false,
      errors: [expect.stringContaining('outside its configured projects')],
    });
    expect(await detail(run.id)).toMatchObject({ issueKey: null, status: 'running' });
    await sweep.tick();
    expect(jira.appliedOn(outside)).toEqual([]);
  });

  it('titles a run nobody named, and keeps a title a person gave', async () => {
    const { body: unnamed } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    const first = await claimTurn();

    const set = await turnCall(first, 'title', { title: '  Order exports  ' }).expect(200);
    const repeated = await turnCall(first, 'title', { title: 'Something else' }).expect(200);

    expect(set.body).toEqual({ accepted: true, title: 'Order exports', stop: false });
    expect(repeated.body).toEqual({ accepted: true, title: 'Order exports', stop: false });
    expect((await detail(unnamed.id)).displayTitle).toBe('Order exports');

    const { body: named } = await start({
      workflow: 'from-link',
      input: { link: LINK },
      displayTitle: 'Named by a person',
    }).expect(201);
    const second = await claimTurn();
    const kept = await turnCall(second, 'title', { title: 'Order exports' }).expect(200);
    expect(kept.body).toEqual({ accepted: true, title: 'Named by a person', stop: false });
    expect((await detail(named.id)).displayTitle).toBe('Named by a person');
  });

  it('offers neither call to a run that started from an issue', async () => {
    const issueKey = newIssue();
    const { body: run } = await start({ workflow: 'from-issue', issueKey }).expect(201);
    const turn = await claimTurn();
    const other = newIssue();
    const reads = jira.reads;

    const attach = await turnCall(turn, 'attach-issue', { issueKey: other }).expect(200);
    const title = await turnCall(turn, 'title', { title: 'Order exports' }).expect(200);

    expect(attach.body).toMatchObject({
      accepted: false,
      errors: ['attach_issue is available only in the first phase of a run started from an input.'],
    });
    expect(title.body).toMatchObject({
      accepted: false,
      errors: ['set_run_title is available only in the first phase of a run started from an input.'],
    });
    expect(await detail(run.id)).toMatchObject({ issueKey, displayTitle: null });
    expect(jira.reads).toBe(reads);
  });

  it('refuses an attach from a later phase of a run started from an input, and reads no issue for it', async () => {
    const issueKey = newIssue();
    const other = newIssue();
    const { body: run } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    const find = await claimTurn();
    expect((await turnCall(find, 'attach-issue', { issueKey }).expect(200)).body.accepted).toBe(true);
    expect((await turnCall(find, 'propose-scope', PROPOSAL).expect(200)).body.accepted).toBe(true);
    await complete(find).expect(200);
    await act(run.id, 'specs/1/accept').expect(200);
    const report = await claimTurn();
    expect(report.body).toMatchObject({ run: { id: run.id }, turn: { kind: 'report' } });
    const reads = jira.reads;

    const refused = await turnCall(report, 'attach-issue', { issueKey: other }).expect(200);

    expect(refused.body).toEqual({
      accepted: false,
      errors: ['attach_issue is available only in the first phase of a run started from an input.'],
      stop: false,
    });
    expect(jira.reads).toBe(reads);
    expect((await detail(run.id)).issueKey).toBe(issueKey);
  });

  it('refuses the result of a one-phase workflow until the run has its issue', async () => {
    const issueKey = newIssue();
    const { body: run } = await start({ workflow: 'link-report', input: { link: LINK } }).expect(201);
    const turn = await claimTurn();
    expect(turn.body).toMatchObject({ run: { id: run.id, issueKey: null }, turn: { kind: 'report' } });

    const early = await turnCall(turn, 'submit-result', { summary: 'Reported.' }).expect(200);

    expect(early.body).toEqual({
      accepted: false,
      errors: ['This run has no issue yet. Attach the issue with attach_issue first, then call again.'],
      stop: false,
    });
    expect((await turnCall(turn, 'attach-issue', { issueKey }).expect(200)).body.accepted).toBe(true);
    expect((await turnCall(turn, 'submit-result', { summary: 'Reported.' }).expect(200)).body.accepted).toBe(true);
  });

  it('makes the run the newest of an attached issue that had runs: it is continued, the older ones are not', async () => {
    const issueKey = newIssue();
    const { body: first } = await start({ workflow: 'from-issue', issueKey }).expect(201);
    await fail(await claimTurn()).expect(200);
    const { body: second } = await act(first.id, 'rerun').expect(201);
    await fail(await claimTurn()).expect(200);
    const { body: run } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    const turn = await claimTurn();

    expect((await turnCall(turn, 'attach-issue', { issueKey }).expect(200)).body.accepted).toBe(true);
    expect(await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      runOrdinal: 3,
      branch: run.branch,
    });
    await fail(turn).expect(200);

    for (const older of [first, second]) {
      const refused = await act(older.id, 'continue', { text: 'Try again.' }).expect(409);
      expect(refused.body.code).toBe('RUN_SUPERSEDED');
    }
    await act(run.id, 'continue', { text: 'Try again.' }).expect(200);
    expect((await detail(run.id)).status).toBe('running');
    expect((await claimTurn()).body).toMatchObject({
      run: { id: run.id, issueKey, input: { link: LINK } },
      turn: { kind: 'find' },
      prd: { markdown: expect.stringContaining('A proposal to write.') },
    });
  });

  it('re-runs a run whose issue was attached as the next run of that issue, with the same input', async () => {
    const issueKey = newIssue();
    const { body: run } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    const turn = await claimTurn();
    expect((await turnCall(turn, 'attach-issue', { issueKey }).expect(200)).body.accepted).toBe(true);
    await fail(turn).expect(200);

    const { body: again } = await act(run.id, 'rerun').expect(201);

    expect(again).toMatchObject({
      issueKey,
      input: { link: LINK },
      previousRunId: run.id,
      branch: `coredoc/${issueKey}-2`,
    });
    expect(await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: again.id } })).toMatchObject({ runOrdinal: 2 });
    const refused = await act(run.id, 'continue', { text: 'Try again.' }).expect(409);
    expect(refused.body.code).toBe('ACTIVE_RUN_EXISTS');
  });

  it('re-runs a run without an issue from the same input, beside another open one', async () => {
    const { body: first } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    await fail(await claimTurn()).expect(200);
    await start({ workflow: 'from-link', input: { link: 'https://docs.example.com/other' } }).expect(201);

    const { body: again } = await act(first.id, 'rerun').expect(201);

    expect(again).toMatchObject({
      issueKey: null,
      input: { link: LINK },
      previousRunId: first.id,
      branch: `coredoc/run-${again.id.slice(0, 8)}`,
    });
  });

  it('refuses a second re-run of a run without an issue while the first is open, and numbers the runs of the change', async () => {
    const { body: first } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    await fail(await claimTurn()).expect(200);
    const { body: again } = await act(first.id, 'rerun').expect(201);
    const ordinalOf = async (id: string) =>
      (await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id } })).runOrdinal;
    expect(await ordinalOf(again.id)).toBe(2);
    const runs = await runCount();

    const refused = await act(first.id, 'rerun').expect(409);

    expect(refused.body).toMatchObject({
      code: 'ACTIVE_RUN_EXISTS',
      message: 'This change already has an active agent run',
    });
    expect(await runCount()).toBe(runs);
    await fail(await claimTurn()).expect(200);
    const { body: third } = await act(first.id, 'rerun').expect(201);
    expect(third.changeId).toBe(first.changeId);
    expect(await ordinalOf(third.id)).toBe(3);
  });

  it('creates one run from two re-runs of a run without an issue made at once', async () => {
    const { body: first } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    await fail(await claimTurn()).expect(200);
    const runs = await runCount();

    const answers = await Promise.all([act(first.id, 'rerun'), act(first.id, 'rerun')]);

    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(answers.find(({ status }) => status === 409)?.body.code).toBe('ACTIVE_RUN_EXISTS');
    expect(await runCount()).toBe(runs + 1);
  });

  it('refuses to re-run a run without an issue once its workflow takes no input, and starts nothing', async () => {
    const workflow = { ...FROM_LINK, id: 'input-dropped' };
    const own = await advertise([workflow]);
    const { body: first } = await start({ workflow: workflow.id, input: { link: LINK } }).expect(201);
    await fail(await claimTurn(own)).expect(200);
    own.versions = advertising({ runner: '0.0.1-test' }, [{ ...workflow, input: undefined }]);
    await claim(own).expect(204);
    const runs = await runCount();

    const refused = await act(first.id, 'rerun').expect(400);

    expect(refused.body.message).toBe(
      'Workflow "input-dropped" no longer takes an input, so a run without an issue cannot be re-run; start a new run',
    );
    expect(await runCount()).toBe(runs);
  });

  it('refuses to re-run a run without an issue whose input no longer fits the workflow’s fields', async () => {
    const workflow = { ...FROM_LINK, id: 'input-changed' };
    const own = await advertise([workflow]);
    const { body: first } = await start({ workflow: workflow.id, input: { link: LINK } }).expect(201);
    await fail(await claimTurn(own)).expect(200);
    const fields = [{ name: 'source', type: 'url' as const, label: 'Source', required: true }];
    own.versions = advertising({ runner: '0.0.1-test' }, [{ ...workflow, input: { fields } }]);
    await claim(own).expect(204);
    const runs = await runCount();

    const refused = await act(first.id, 'rerun').expect(400);

    expect(refused.body.message).toBe(
      'This run’s input no longer fits workflow "input-changed" (input.source is required; input.link is not a field of this workflow); start a new run',
    );
    expect(await runCount()).toBe(runs);
  });

  it('re-runs a run that has its issue after its workflow stopped taking an input', async () => {
    const workflow = { ...FROM_LINK, id: 'input-dropped-with-issue' };
    const own = await advertise([workflow]);
    const issueKey = newIssue();
    const { body: first } = await start({ workflow: workflow.id, input: { link: LINK } }).expect(201);
    const turn = await claimTurn(own);
    expect((await turnCall(turn, 'attach-issue', { issueKey }).expect(200)).body.accepted).toBe(true);
    await fail(turn).expect(200);
    own.versions = advertising({ runner: '0.0.1-test' }, [{ ...workflow, input: undefined }]);
    await claim(own).expect(204);

    const { body: again } = await act(first.id, 'rerun').expect(201);

    expect(again).toMatchObject({ issueKey, input: { link: LINK }, previousRunId: first.id });
  });

  describe('the change a run belongs to', () => {
    it('is shared by the runs of one issue, and not with a run of another issue', async () => {
      const issueKey = newIssue();
      const { body: first } = await start({ workflow: 'from-issue', issueKey }).expect(201);
      await fail(await claimTurn()).expect(200);

      const { body: second } = await start({ workflow: 'from-issue', issueKey }).expect(201);
      const { body: other } = await start({ workflow: 'from-issue', issueKey: newIssue() }).expect(201);

      expect(second.changeId).toBe(first.changeId);
      expect(other.changeId).not.toBe(first.changeId);
      expect((await detail(first.id)).changeRuns.map((run: { id: string }) => run.id)).toEqual([second.id]);
      expect(await detail(other.id)).toMatchObject({ changeRuns: [], changeDocuments: [] });
    });

    it('is shared by a run without an issue and its re-run, and not with another such run', async () => {
      const { body: first } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
      await fail(await claimTurn()).expect(200);

      const { body: again } = await act(first.id, 'rerun').expect(201);
      const { body: apart } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);

      expect(again.changeId).toBe(first.changeId);
      expect(apart.changeId).not.toBe(first.changeId);
    });

    it('moves a run that attaches an issue, and the run it repeats, into the change of that issue’s runs, with their documents', async () => {
      const issueKey = newIssue();
      const { body: ofIssue } = await start({ workflow: 'from-issue', issueKey, displayTitle: 'First pass' }).expect(
        201,
      );
      const find = await claimTurn();
      expect((await turnCall(find, 'propose-scope', PROPOSAL).expect(200)).body.accepted).toBe(true);
      await complete(find).expect(200);
      await act(ofIssue.id, 'specs/1/accept').expect(200);
      const report = await claimTurn();
      const result = { summary: 'Reported.', documentMarkdown: '# Report\n', documentTitle: 'Report' };
      expect((await turnCall(report, 'submit-result', result).expect(200)).body.accepted).toBe(true);
      await complete(report).expect(200);
      await vi.waitFor(async () => {
        await sweep.tick();
        expect((await detail(ofIssue.id)).status).toBe('done');
      });
      const { body: apart } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
      await fail(await claimTurn()).expect(200);
      const { body: original } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
      await fail(await claimTurn()).expect(200);
      const { body: rerun } = await act(original.id, 'rerun').expect(201);
      const elsewhere = await runElsewhere(ofIssue.id);
      const untouched = await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: original.id } });

      const turn = await claimTurn();
      expect((await turnCall(turn, 'attach-issue', { issueKey }).expect(200)).body.accepted).toBe(true);

      const attached = await detail(rerun.id);
      expect(attached.changeId).toBe(ofIssue.changeId);
      expect((await detail(original.id)).changeId).toBe(ofIssue.changeId);
      expect((await detail(apart.id)).changeId).toBe(apart.changeId);
      const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
      expect([...attached.changeRuns].sort(byId)).toEqual(
        [
          {
            id: ofIssue.id,
            issueKey,
            displayTitle: 'First pass',
            workflow: { title: 'Issue to proposal' },
            status: 'done',
            failureCode: null,
            createdAt: now.toISOString(),
          },
          {
            id: original.id,
            issueKey: null,
            displayTitle: null,
            workflow: { title: 'Link to proposal' },
            status: 'failed',
            failureCode: 'agent_error',
            createdAt: now.toISOString(),
          },
        ].sort(byId),
      );
      expect([...attached.changeDocuments].sort((a, b) => a.version - b.version)).toEqual([
        { runId: ofIssue.id, version: 1, kind: 'spec', title: 'Proposal', submittedAt: now.toISOString() },
        { runId: ofIssue.id, version: 2, kind: 'result', title: 'Report', submittedAt: now.toISOString() },
      ]);
      // The run's own documents are not repeated, and moving a run does not count as a change to it.
      expect((await detail(ofIssue.id)).changeDocuments).toEqual([]);
      expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: original.id } })).updatedAt).toEqual(
        untouched.updatedAt,
      );
      await prisma.workspace.delete({ where: { id: elsewhere.workspaceId } });
    });

    it('hands a run the accepted proposal and the result document of the earlier runs of its change, and none of a newer run, another change or another workspace', async () => {
      const issueKey = newIssue();
      const { body: first } = await start({ workflow: 'from-issue', issueKey, displayTitle: 'First pass' }).expect(201);
      const find = await claimTurn();
      expect((await turnCall(find, 'propose-scope', PROPOSAL).expect(200)).body.accepted).toBe(true);
      await complete(find).expect(200);
      await act(first.id, 'specs/1/accept').expect(200);
      const report = await claimTurn();
      const result = { summary: 'Reported.', documentMarkdown: '# Report\n', documentTitle: 'Report' };
      expect((await turnCall(report, 'submit-result', result).expect(200)).body.accepted).toBe(true);
      await complete(report).expect(200);
      await vi.waitFor(async () => {
        await sweep.tick();
        expect((await detail(first.id)).status).toBe('done');
      });
      const { body: other } = await start({ workflow: 'from-issue', issueKey: newIssue() }).expect(201);
      await fail(await claimTurn()).expect(200);
      const elsewhere = await runElsewhere(first.id);
      const before = new Date(now.getTime() - 60_000);
      await document(other.id, 1, 'accepted', 'Of another change', '# Other\n', before);
      await document(
        elsewhere.id,
        1,
        'accepted',
        'Of another workspace',
        '# Elsewhere\n',
        before,
        elsewhere.workspaceId,
      );
      const { body: second } = await start({ workflow: 'from-issue', issueKey }).expect(201);
      const createdAt = (at: Date) =>
        prisma.cloudAgentRun.updateMany({ where: { id: { in: [first.id, other.id] } }, data: { createdAt: at } });

      await createdAt(new Date(now.getTime() + 60_000));
      const whileNewer = await claimTurn();
      expect((await turnCall(whileNewer, 'propose-scope', PROPOSAL).expect(200)).body.accepted).toBe(true);
      await complete(whileNewer).expect(200);
      await act(second.id, 'specs/1/accept').expect(200);
      await createdAt(before);
      const whenEarlier = await claimTurn();

      expect(report.body.changeDocuments).toBeNull();
      expect(whileNewer.body.changeDocuments).toBeNull();
      const from = {
        workflowTitle: 'Issue to proposal',
        runName: 'First pass',
        submittedAt: now.toISOString(),
        relation: 'change',
      };
      expect(whenEarlier.body.changeDocuments.omitted).toEqual([]);
      expect(
        [...whenEarlier.body.changeDocuments.documents].sort(
          (a: { version: number }, b: { version: number }) => a.version - b.version,
        ),
      ).toEqual([
        { ...from, kind: 'spec', version: 1, title: 'Proposal', markdown: '# Proposal\n' },
        { ...from, kind: 'result', version: 2, title: 'Report', markdown: '# Report\n' },
      ]);
      await prisma.workspace.delete({ where: { id: elsewhere.workspaceId } });
    });

    it('sends the newest of the earlier documents that fit a turn whole, and names the rest', async () => {
      const issueKey = newIssue();
      const KIB = 1024;
      // Newest first: the third is over what is left of 512 KiB, the last two over ten documents.
      const sizes = [256 * KIB, 200 * KIB, 100 * KIB, 50 * KIB, 1, 1, 1, 1, 1, 1, 1, 1];
      for (let run = 0; run < sizes.length / 2; run += 1) {
        const { body: earlier } = await start({ workflow: 'from-issue', issueKey }).expect(201);
        await fail(await claimTurn()).expect(200);
        await prisma.cloudAgentRun.update({
          where: { id: earlier.id },
          data: { createdAt: new Date(now.getTime() - 60_000) },
        });
        for (const [version, status] of [
          [2, 'accepted'],
          [3, 'result'],
        ] as const) {
          const place = run * 2 + version - 2;
          const at = new Date(now.getTime() - 1000 * (place + 1));
          await document(earlier.id, version, status, `Document ${place}`, 'x'.repeat(sizes[place]!), at);
        }
        // A result that a later one of the same run replaced: never sent, never named.
        if (run === 0) await document(earlier.id, 1, 'result', 'Replaced', '# Old\n', now);
      }
      await start({ workflow: 'from-issue', issueKey }).expect(201);

      const { changeDocuments } = (await claimTurn()).body;

      const titles = (documents: Array<{ title: string }>) => documents.map(({ title }) => title);
      expect(titles(changeDocuments.documents)).toEqual(
        [0, 1, 3, 4, 5, 6, 7, 8, 9].map((place) => `Document ${place}`),
      );
      expect(changeDocuments.documents.map((sent: { markdown: string }) => sent.markdown.length)).toEqual(
        [0, 1, 3, 4, 5, 6, 7, 8, 9].map((place) => sizes[place]),
      );
      expect(titles(changeDocuments.omitted)).toEqual(['Document 2', 'Document 10', 'Document 11']);
      expect(changeDocuments.omitted[0]).not.toHaveProperty('markdown');
    });
  });

  it('lets jira_create_issue calls made at the same time create two issues between them, each recorded', async () => {
    const workflow = { ...FROM_LINK, id: 'link-creates', tools: { ...FROM_LINK.tools, jira: ['read', 'write'] } };
    const own = await advertise([workflow as WorkflowShape]);
    const { body: run } = await start({ workflow: workflow.id, input: { link: LINK } }).expect(201);
    const turn = await claimTurn(own);
    const tools = new AgentJiraTools(app.get(CloudAgentRunIssueReader), prisma as unknown as PrismaService);
    const agent = {
      workspaceId,
      user: { id: 'agent' },
      mcpAuthKind: McpAuthKind.ServiceToken,
      serviceTokenPermissions: ['jira:read'],
      serviceTokenTurnId: turn.id,
    } as never;
    const story = { projectKey: 'PROJ', issueType: 'Story', summary: 'Export orders' };

    const answers = await Promise.all([1, 2, 3].map(() => tools.jiraCreateIssue(story, {} as never, agent)));

    const made = answers.filter((answer) => !answer.isError);
    expect(made).toHaveLength(2);
    const events = await prisma.cloudAgentRunEvent.findMany({
      where: { runId: run.id, type: 'run_event', payload: { path: ['code'], string_starts_with: 'issue_create' } },
      orderBy: { seq: 'asc' },
    });
    const payloads = events.map((event) => event.payload as { code: string; issueKey?: string; attempt?: number });
    expect(payloads.filter(({ code }) => code === 'issue_create_started')).toHaveLength(2);
    expect(
      payloads
        .filter(({ code }) => code === 'issue_created')
        .map(({ issueKey }) => `Created ${issueKey}.`)
        .sort(),
    ).toEqual(made.map((answer) => answer.content[0]!.text.split('\n')[0]).sort());
    const fourth = await tools.jiraCreateIssue(story, {} as never, agent);
    expect(fourth.content[0]!.text).toMatch(/^This run has already created PROJ-\d+ and PROJ-\d+, and a run creates/);
  });

  it('continues a failed run without an issue while other such runs exist, newer ones included', async () => {
    const { body: run } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    await fail(await claimTurn()).expect(200);
    await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    await fail(await claimTurn()).expect(200);
    const { body: open } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);

    await act(run.id, 'continue', { text: 'Try again.' }).expect(200);

    expect((await detail(run.id)).status).toBe('running');
    expect((await detail(open.id)).status).toBe('running');
    const turns = [await claimTurn(), await claimTurn()];
    expect(turns.find((turn) => turn.body.run.id === run.id)?.body).toMatchObject({
      run: { issueKey: null, input: { link: LINK } },
      prd: null,
    });
  });

  it('refuses to continue a failed run without an issue that was re-run: while the re-run is open, and after it', async () => {
    const { body: run } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
    await fail(await claimTurn()).expect(200);
    await act(run.id, 'rerun').expect(201);

    const beside = await act(run.id, 'continue', { text: 'Try again.' }).expect(409);
    expect(beside.body.code).toBe('ACTIVE_RUN_EXISTS');
    await fail(await claimTurn()).expect(200);
    const superseded = await act(run.id, 'continue', { text: 'Try again.' }).expect(409);

    expect(superseded.body).toMatchObject({
      code: 'RUN_SUPERSEDED',
      message: 'This change has a newer run; continue that one instead',
    });
    expect((await detail(run.id)).status).toBe('failed');
  });

  it('starts a workflow without an input from its issue as before', async () => {
    const issueKey = newIssue();

    const { body: run } = await start({ workflow: 'from-issue', issueKey }).expect(201);

    expect(run).toMatchObject({ issueKey, input: null, branch: `coredoc/${issueKey}` });
    expect(run.issueUrl).toBe(`https://example.atlassian.net/browse/${issueKey}`);
    const turn = await claimTurn();
    expect(turn.body).toMatchObject({
      run: { id: run.id, issueKey, input: null },
      prd: { markdown: expect.stringContaining('A proposal to write.') },
    });
    expect(turn.body.workflow).not.toHaveProperty('input');
    const second = await start({ workflow: 'from-issue', issueKey }).expect(409);
    expect(second.body.message).toBe(`${issueKey} already has an active agent run`);
    await sweep.tick();
    expect(jira.appliedOn(issueKey)).toEqual(['41']);
  });

  it('runs a workflow without repositories in a workspace that has no GitHub connector, and refuses one with repositories for GitHub', async () => {
    const withRepositories: WorkflowShape = {
      ...FROM_ISSUE,
      id: 'with-repositories',
      title: 'Issue to pull requests',
      repositories: RepositoryMode.Write,
      delivery: DeliveryKind.PullRequest,
    };
    await advertise([withRepositories]);
    const workflows = async () =>
      (await api().get(`${runsBase()}/workflows`).set('Authorization', human(MEMBER)).expect(200)).body
        .workflows as Array<{ id: string; startable: boolean; reason: string | null }>;
    const github = await prisma.deliveryConnector.findFirstOrThrow({ where: { workspaceId, provider: 'github' } });
    await prisma.deliveryConnector.delete({ where: { id: github.id } });
    try {
      const needsGithub = 'This workflow uses repositories, which need GitHub: No GitHub connector is configured.';
      expect((await workflows()).filter(({ id }) => id === 'from-link' || id === withRepositories.id)).toEqual([
        expect.objectContaining({ id: 'from-link', startable: true, reason: null }),
        expect.objectContaining({ id: withRepositories.id, startable: false, reason: needsGithub }),
      ]);

      const { body: run } = await start({ workflow: 'from-link', input: { link: LINK } }).expect(201);
      expect(run.status).toBe('running');
      const turn = await claimTurn();
      expect(turn.body).toMatchObject({ run: { id: run.id }, repositories: [], branchScan: null });
      await complete(turn).expect(200);
      expect((await detail(run.id)).failureCode).toBeNull();

      const refused = await start({ workflow: withRepositories.id, issueKey: newIssue() }).expect(400);
      expect(refused.body).toMatchObject({ code: 'AGENT_RUNS_UNAVAILABLE', message: needsGithub });
    } finally {
      await prisma.deliveryConnector.create({
        data: {
          workspaceId,
          provider: 'github',
          displayName: 'GitHub',
          credentialsEncrypted: encrypt('ghp_read_only'),
          config: { repos: [] },
        },
      });
    }
    const connected = await start({ workflow: withRepositories.id, issueKey: newIssue() }).expect(201);
    expect(connected.body.status).toBe('running');
  });

  describe('a workflow that needs no issue', () => {
    const NO_ISSUE: WorkflowShape = {
      ...ONE_PHASE,
      id: 'report-without-issue',
      title: 'Report without an issue',
      issue: false,
    };
    const INPUT = { link: LINK };
    let own: Runner;

    beforeAll(async () => {
      own = await advertise([NO_ISSUE]);
    });

    const setMaxStartedRuns = (maxStartedRuns: number) =>
      api().put(`${runsBase()}/settings`).set('Authorization', human(ADMIN)).send({ maxStartedRuns }).expect(200);

    it('runs to done in a workspace without Jira, where a workflow that needs an issue is refused and its queued run waits', async () => {
      await setMaxStartedRuns(1);
      const { body: first } = await start({ workflow: NO_ISSUE.id, input: INPUT }).expect(201);
      const { body: waiting } = await start({ workflow: ONE_PHASE.id, input: INPUT }).expect(201);
      expect(waiting.status).toBe('queued');
      await prisma.deliveryConnector.deleteMany({ where: { workspaceId, provider: 'jira' } });
      await prisma.workspace.update({ where: { id: workspaceId }, data: { deliveryEnabled: false } });
      try {
        const view = await api().get(`${runsBase()}/settings`).set('Authorization', human(ADMIN)).expect(200);
        expect(view.body.availability).toEqual({
          available: true,
          reasons: [],
          repositoryReasons: [],
          issueReasons: [
            expect.objectContaining({ code: 'delivery_disabled' }),
            expect.objectContaining({ code: 'jira_connector_missing' }),
          ],
        });
        expect(view.body.trigger.ready).toBe(false);

        const refused = await start({ workflow: ONE_PHASE.id, input: INPUT }).expect(400);
        expect(refused.body).toMatchObject({
          code: 'AGENT_RUNS_UNAVAILABLE',
          message:
            'Runs of this workflow need a Jira issue: Delivery analytics is not enabled; the Jira connector is managed there. No Jira connector is configured.',
        });
        const { body: second } = await start({ workflow: NO_ISSUE.id, input: INPUT }).expect(201);
        expect(second.status).toBe('queued');
        const reads = jira.reads;
        const calls = jira.calls.length;

        const turn = await claimTurn(own);
        expect(turn.body).toMatchObject({ run: { id: first.id, issueKey: null }, prd: null });
        const result = { summary: 'Reported.', documentMarkdown: '# Report\n' };
        expect((await turnCall(turn, 'submit-result', result).expect(200)).body.accepted).toBe(true);
        await complete(turn).expect(200);

        const done = await detail(first.id);
        expect(done).toMatchObject({ status: 'done', issueKey: null, failureCode: null });
        expect(done.jiraOutcome.done).toBeUndefined();

        await app.get(CloudAgentRunTrigger).tick(workspaceId);
        await sweep.tick();
        expect((await detail(waiting.id)).status).toBe('queued');
        expect((await detail(second.id)).status).toBe('running');
        expect(jira.reads).toBe(reads);
        expect(jira.calls.length).toBe(calls);
      } finally {
        await prisma.workspace.update({ where: { id: workspaceId }, data: { deliveryEnabled: true } });
        await addJiraConnector();
        await setMaxStartedRuns(50);
      }
    });

    it('gives its final phase no permission to propose intent, with an issue attached or not; a workflow that needs its issue keeps it', async () => {
      const permissions = async (turn: Turn) =>
        (await prisma.serviceToken.findFirstOrThrow({ where: { owningTurnId: turn.id } })).permissions;
      await start({ workflow: NO_ISSUE.id, input: INPUT }).expect(201);
      const turn = await claimTurn(own);
      expect(await permissions(turn)).not.toContain('intent:propose');
      expect((await turnCall(turn, 'attach-issue', { issueKey: newIssue() }).expect(200)).body.accepted).toBe(true);
      await fail(turn).expect(200);
      await act(turn.body.run.id, 'continue', { text: 'Try again.' }).expect(200);
      expect(await permissions(await claimTurn(own))).not.toContain('intent:propose');

      await start({ workflow: ONE_PHASE.id, input: INPUT }).expect(201);
      expect(await permissions(await claimTurn())).toContain('intent:propose');
    });

    it('ends a run that attached an issue as a run of that issue: with the done comment', async () => {
      const issueKey = newIssue();
      const { body: run } = await start({ workflow: NO_ISSUE.id, input: INPUT }).expect(201);
      const turn = await claimTurn(own);
      expect((await turnCall(turn, 'attach-issue', { issueKey }).expect(200)).body.accepted).toBe(true);
      expect((await turnCall(turn, 'submit-result', { summary: 'Reported.' }).expect(200)).body.accepted).toBe(true);
      await complete(turn).expect(200);
      expect((await detail(run.id)).status).toBe('delivering');

      await vi.waitFor(async () => {
        await sweep.tick();
        expect((await detail(run.id)).status).toBe('done');
      });
      expect(jira.commentsOn(issueKey)).toHaveLength(1);
    });
  });
});
