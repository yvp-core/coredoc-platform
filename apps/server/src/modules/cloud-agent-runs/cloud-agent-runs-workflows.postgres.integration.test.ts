import { seedMembers } from '../../database/seed-members.test-support.js';
import '../../config/load-env.js';
import { createHash, randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeliveryKind,
  MAX_DOCUMENT_IMAGE_BYTES,
  PhaseGate,
  type ProposeScopeRequest,
  RepositoryMode,
  type RepositoryReport,
  RUNNER_LEASE_HEADER,
  RUNNER_PROTOCOL_VERSION,
  ScopeAcceptancePolicy,
  ToolAccess,
  type WorkflowShape,
} from '@coredoc/core/agent-runner';
import { AuthService } from '../../auth/auth.service.js';
import { STORAGE_CONFIG, configFromEnv } from '../../config/app-config.js';
import { ControlPlaneService } from '../../database/control-plane.service.js';
import { buildPrismaAdapter } from '../../database/create-prisma-client.js';
import { encrypt } from '../../database/encryption.js';
import { PrismaService } from '../../database/prisma.service.js';
import { PrismaClient } from '../../generated/prisma/client.js';
import { AGENT_DOCUMENT_IMAGE_BODY_LIMIT, DEFAULT_BODY_LIMIT } from '../../libs/body-limits.js';
import { GITHUB_CLIENT_FACTORY } from '../delivery/github-importer.service.js';
import { JIRA_CLIENT_FACTORY } from '../delivery/jira-importer.service.js';
import { graphRepoHashOf } from '../repos/repo-intent-identity.js';
import { TokensController } from '../tokens/tokens.controller.js';
import { TokensService } from '../tokens/tokens.service.js';
import { CLOUD_AGENT_RUN_ARCHIVE_STORE, documentImageKey } from './cloud-agent-run-archive.store.js';
import { IntentReviewService } from '../intent/intent-review.service.js';
import { CloudAgentRunService } from './cloud-agent-run.service.js';
import { CloudAgentRunSweep } from './cloud-agent-run-sweep.service.js';
import { intentReviewInput } from './run-intent-review.js';
import { RunnerSeenAction } from './run-states.js';
import { recordRunnerSeen } from './runner-seen.js';
import { CloudAgentRunWorkflows } from './cloud-agent-run-workflows.service.js';
import { CloudAgentRunnerController } from './cloud-agent-runner.controller.js';
import { CloudAgentRunsController } from './cloud-agent-runs.controller.js';
import { CloudAgentRunsConsultantController } from './cloud-agent-runs-consultant.controller.js';
import {
  CLOUD_AGENT_RUNS_CLOCK,
  CLOUD_AGENT_RUNS_RETRY_DELAY,
  cloudAgentRunsCoreProviders,
} from './cloud-agent-runs.module.js';
import {
  advertising,
  DEFAULT_WORKFLOW,
  DONE_STATUS,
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
const CONSULTANT = { id: `${RUN}-consultant`, email: 'consultant@example.com' };
const OWNER = { id: `${RUN}-owner`, email: 'owner@example.com' };
const PRODUCT = { id: `${RUN}-product`, email: 'product@example.com' };
const SECOND_CONSULTANT = { id: `${RUN}-consultant-2`, email: 'consultant-2@example.com' };
/** A consultant whose role the tests change. */
const CHANGING = { id: `${RUN}-consultant-3`, email: 'consultant-3@example.com' };

const workflow = (
  id: string,
  shape: Partial<WorkflowShape> & Pick<WorkflowShape, 'phases'>,
  title = `Workflow ${id}`,
): WorkflowShape => ({
  id,
  title,
  repositories: RepositoryMode.Write,
  delivery: DeliveryKind.PullRequest,
  ...shape,
});

/** No repositories, nothing delivered: one gated phase, then the result. */
const X = workflow('x', {
  repositories: RepositoryMode.None,
  delivery: DeliveryKind.None,
  phases: [
    { id: 'questions', gate: PhaseGate.Acceptance },
    { id: 'report', gate: PhaseGate.None },
  ],
});

/** No repositories, and the grant to propose product intent and list review decisions on it. */
const RULES = workflow('rules', {
  repositories: RepositoryMode.None,
  delivery: DeliveryKind.None,
  tools: { jira: [], google: [], intent: [ToolAccess.Read, ToolAccess.Write] },
  phases: [
    { id: 'decide', gate: PhaseGate.Acceptance },
    { id: 'record', gate: PhaseGate.None },
  ],
});

/** The default pipeline's shape with one more gated phase and none of its phase ids. */
const THREE = workflow('three', {
  phases: [
    { id: 'outline', gate: PhaseGate.Acceptance },
    { id: 'draft', gate: PhaseGate.Acceptance },
    { id: 'publish', gate: PhaseGate.None },
  ],
});

const proposal: ProposeScopeRequest = {
  title: 'Order exports',
  summary: 'Adds CSV exports.',
  specMarkdown: '# Spec\n\nExport orders as CSV.\n',
  repositories: [{ key: 'orders-api', reason: 'Owns the order records', changes: 'New export endpoint' }],
};

const pushed = (key: string): RepositoryReport => ({
  key,
  pushedHead: 'a'.repeat(40),
  withheldPaths: [],
  workflowDiff: null,
  binaryPaths: [],
});

interface Runner {
  token: string;
  versions: ReturnType<typeof advertising>;
}
type Turn = { id: string; lease: string; runner: Runner; body: Response['body'] };

describe.skipIf(!TEST_DATABASE_URL)('cloud agent runs: workflows (PostgreSQL integration)', () => {
  let prisma: PrismaClient;
  let pool: ReturnType<typeof buildPrismaAdapter>;
  let previousDatabaseUrl: string | undefined;
  let previousEncryptionKey: string | undefined;
  let app: INestApplication;
  let sweep: CloudAgentRunSweep;
  let workspaceId: string;
  /** Advertises `default`, `x` and `three`; every scenario that names no other runner uses it. */
  let runner: Runner;
  let issueSeed = 0;
  let tokenSeed = 0;
  const jira = new FakeJira();
  const github = new FakeGithubPulls();
  const archives = new InMemoryArchiveStore();
  const now = new Date();

  beforeAll(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousEncryptionKey = process.env.SERVER_ENCRYPTION_KEY;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SERVER_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    pool = buildPrismaAdapter();
    prisma = new PrismaClient({ adapter: pool?.adapter } as never);
    await prisma.$connect();

    const workspace = await prisma.workspace.create({
      data: { name: `carw-${RUN}`, slug: `carw-${RUN}`, deliveryEnabled: true },
    });
    workspaceId = workspace.id;
    await seedMembers(prisma, [
      { workspaceId, userId: ADMIN.id, email: ADMIN.email, role: 'admin' },
      { workspaceId, userId: MEMBER.id, email: MEMBER.email, role: 'member' },
      { workspaceId, userId: CONSULTANT.id, email: CONSULTANT.email, role: 'consultant' },
      { workspaceId, userId: OWNER.id, email: OWNER.email, role: 'owner' },
      { workspaceId, userId: PRODUCT.id, email: PRODUCT.email, role: 'product' },
      { workspaceId, userId: SECOND_CONSULTANT.id, email: SECOND_CONSULTANT.email, role: 'consultant' },
      { workspaceId, userId: CHANGING.id, email: CHANGING.email, role: 'consultant' },
    ]);
    const jiraConnector = await prisma.deliveryConnector.create({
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
    await prisma.deliveryStatusMap.createMany({
      data: [
        { workspaceId, connectorId: jiraConnector.id, statusRaw: 'To Do', lifecycle: null },
        { workspaceId, connectorId: jiraConnector.id, statusRaw: 'In Progress', lifecycle: 'active' },
        { workspaceId, connectorId: jiraConnector.id, statusRaw: 'Done', lifecycle: 'completed' },
      ],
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

    const users = new Map(
      [ADMIN, MEMBER, CONSULTANT, OWNER, PRODUCT, SECOND_CONSULTANT, CHANGING].map((user) => [user.id, user]),
    );
    const storage = configFromEnv().storage;
    const moduleRef = await Test.createTestingModule({
      controllers: [
        CloudAgentRunsController,
        CloudAgentRunsConsultantController,
        CloudAgentRunnerController,
        TokensController,
      ],
      providers: [
        { provide: PrismaService, useValue: prisma as unknown as PrismaService },
        ControlPlaneService,
        TokensService,
        ...cloudAgentRunsCoreProviders,
        { provide: CLOUD_AGENT_RUNS_CLOCK, useValue: () => now },
        { provide: CLOUD_AGENT_RUNS_RETRY_DELAY, useValue: () => 0 },
        { provide: JIRA_CLIENT_FACTORY, useValue: () => jira.client() },
        { provide: GITHUB_CLIENT_FACTORY, useValue: () => github.client() },
        { provide: CLOUD_AGENT_RUN_ARCHIVE_STORE, useValue: archives },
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
    // The server's limit for these routes, so a document over the size cap reaches the check that names it.
    (app as NestExpressApplication).useBodyParser('json', { limit: DEFAULT_BODY_LIMIT });
    (app as NestExpressApplication).useBodyParser('raw', {
      type: 'application/octet-stream',
      limit: AGENT_DOCUMENT_IMAGE_BODY_LIMIT,
    });
    app.setGlobalPrefix('api/v1');
    await app.init();
    await app.listen(0, '127.0.0.1');
    sweep = moduleRef.get(CloudAgentRunSweep);

    await setAgentRunsEnabled(prisma, workspaceId);
    await saveSettings({ takeOverOwnership: true, maxStartedRuns: 50, doneStatus: DONE_STATUS.name }).expect(200);
    runner = await advertise([DEFAULT_WORKFLOW, X, THREE]);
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
    await saveSettings({ workflowAccess: {}, workflowResponders: {} }).expect(200);
  });

  const api = () => request(app.getHttpServer());
  const human = (user: { id: string }) => `Bearer jwt:${user.id}`;
  const runsBase = () => `/api/v1/workspaces/${workspaceId}/cloud-agent-runs`;
  const runnerBase = () => `/api/v1/workspaces/${workspaceId}/agent-runner`;

  const saveSettings = (body: Record<string, unknown>) =>
    api().put(`${runsBase()}/settings`).set('Authorization', human(ADMIN)).send(body);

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
      .send({ name: `workflows-runner-${tokenSeed}`, scope: 'agent-runner' })
      .expect(201);
    const made = { token: minted.body.token as string, versions: advertising({ runner: '0.0.1-test' }, workflows) };
    await claim(made).expect(204);
    return made;
  }

  async function claimTurn(as: Runner = runner): Promise<Turn> {
    const res = await claim(as).expect(200);
    return { id: res.body.turn.id as string, lease: res.body.lease.token as string, runner: as, body: res.body };
  }

  const turnCall = (turn: Turn, path: string, body: unknown) =>
    api()
      .post(`${runnerBase()}/turns/${turn.id}/${path}`)
      .set('Authorization', `Bearer ${turn.runner.token}`)
      .set(RUNNER_LEASE_HEADER, turn.lease)
      .send(body as object);

  const complete = (turn: Turn, body: { outcome?: unknown; repositories?: RepositoryReport[] } = {}) =>
    turnCall(turn, 'complete', {
      outcome: body.outcome ?? { kind: 'ended' },
      spend: { costUsd: 0.5, sdkTurns: 4 },
      versions: turn.runner.versions,
      repositories: body.repositories ?? [],
      deliveries: [],
    });

  function newIssue(): string {
    issueSeed += 1;
    return jira.add({
      key: `PROJ-${issueSeed}`,
      summary: `Review ${issueSeed}`,
      project: 'PROJ',
      description: paragraphDoc('A specification to review.'),
    }).key;
  }

  const start = (body: Record<string, unknown>, user = MEMBER) =>
    api()
      .post(runsBase())
      .set('Authorization', human(user))
      .send({ issueKey: newIssue(), ...body });

  const act = (runId: string, action: string, user = MEMBER, body: Record<string, unknown> = {}) =>
    api().post(`${runsBase()}/${runId}/${action}`).set('Authorization', human(user)).send(body);

  const detail = async (runId: string) =>
    (await api().get(`${runsBase()}/${runId}`).set('Authorization', human(MEMBER)).expect(200)).body;

  const workflows = async (user = MEMBER) =>
    (await api().get(`${runsBase()}/workflows`).set('Authorization', human(user)).expect(200)).body.workflows as Array<
      WorkflowShape & { startable: boolean; reason: string | null }
    >;

  const assignConsultant = (runId: string, userId: string, user: { id: string } = ADMIN) =>
    api().put(`${runsBase()}/${runId}/consultants/${userId}`).set('Authorization', human(user));
  const unassignConsultant = (runId: string, userId: string, user: { id: string } = ADMIN) =>
    api().delete(`${runsBase()}/${runId}/consultants/${userId}`).set('Authorization', human(user));
  const rename = (runId: string, body: object, user: { id: string } = ADMIN) =>
    api().put(`${runsBase()}/${runId}/title`).set('Authorization', human(user)).send(body);

  const turnsOf = (runId: string, kind: string) => prisma.cloudAgentRunTurn.count({ where: { runId, kind } });

  /** A run of the workflow whose first turn a runner failed: it can be continued and re-run. */
  async function failedRun(workflowId: string, user = MEMBER): Promise<string> {
    const { body: run } = await start({ workflow: workflowId }, user).expect(201);
    await complete(await claimTurn(), { outcome: { kind: 'failed', code: 'agent_error', reason: 'boom' } }).expect(200);
    expect((await detail(run.id)).status).toBe('failed');
    return run.id as string;
  }

  it('a runner’s claim lists every workflow of its manifest with its title and phases', async () => {
    const alpha = workflow('alpha', { phases: [{ id: 'only', gate: PhaseGate.None }] }, 'Alpha review');
    const beta = workflow('beta', { ...X, id: 'beta' }, 'Beta review');
    expect((await workflows()).map(({ id }) => id)).not.toEqual(expect.arrayContaining(['alpha', 'beta']));

    await advertise([alpha, beta]);

    const listed = await workflows();
    expect(listed.find(({ id }) => id === 'alpha')).toMatchObject({ ...alpha, startable: true });
    expect(listed.find(({ id }) => id === 'beta')).toMatchObject({ ...beta, startable: true });
  });

  it('runners advertising different shapes under one id make it not startable, and a start is refused', async () => {
    await advertise([workflow('clash', { phases: [{ id: 'only', gate: PhaseGate.None }] })]);
    await advertise([workflow('clash', { phases: THREE.phases })]);

    const clash = (await workflows()).find(({ id }) => id === 'clash');
    expect(clash).toMatchObject({ startable: false, reason: expect.any(String) });

    const before = await prisma.cloudAgentRun.count({ where: { workspaceId } });
    const refused = await start({ workflow: 'clash' }).expect(400);
    expect(refused.body.code).toBe('UNKNOWN_WORKFLOW');
    expect(await prisma.cloudAgentRun.count({ where: { workspaceId } })).toBe(before);
  });

  it.each([
    { name: 'without a workflow', body: {} },
    { name: 'naming a workflow no runner advertises', body: { workflow: 'ghost' }, code: 'UNKNOWN_WORKFLOW' },
  ])('a start $name is refused and creates no run', async ({ body, code }) => {
    const before = await prisma.cloudAgentRun.count({ where: { workspaceId } });
    const refused = await start(body).expect(400);
    if (code) expect(refused.body.code).toBe(code);
    expect(await prisma.cloudAgentRun.count({ where: { workspaceId } })).toBe(before);
  });

  it('a queued turn is handed to, and counted for, only a runner that advertises its workflow', async () => {
    const onlyDefault = await advertise([DEFAULT_WORKFLOW]);
    const onlyX = await advertise([X]);
    const queued = async (as: Runner) =>
      (await api().get(`${runnerBase()}/queue`).set('Authorization', `Bearer ${as.token}`).expect(200)).body.queued;

    const { body: run } = await start({ workflow: 'x' }).expect(201);

    expect(await queued(onlyDefault)).toBe(0);
    expect(await queued(onlyX)).toBe(1);
    await claim(onlyDefault).expect(204);
    const turn = await claimTurn(onlyX);
    expect(turn.body).toMatchObject({ run: { id: run.id }, workflow: { id: 'x' }, turn: { kind: 'questions' } });
  });

  it('a queued turn counts for a runner token whose last report predates workflows', async () => {
    tokenSeed += 1;
    const name = `workflows-runner-${tokenSeed}`;
    const minted = await api()
      .post(`/api/v1/workspaces/${workspaceId}/tokens`)
      .set('Authorization', human(ADMIN))
      .send({ name, scope: 'agent-runner' })
      .expect(201);
    const token = await prisma.serviceToken.findFirstOrThrow({ where: { workspaceId, name } });
    await prisma.agentRunnerSeen.create({
      data: {
        serviceTokenId: token.id,
        workspaceId,
        lastSeenAt: new Date(),
        lastAction: 'claim',
        protocolVersion: 1,
        versions: { runner: '0.0.1-old', manifest: { digest: 'sha256:old', models: {}, plugins: [] } },
      },
    });
    const queued = async () =>
      (await api().get(`${runnerBase()}/queue`).set('Authorization', `Bearer ${minted.body.token}`).expect(200)).body
        .queued as number;
    const before = await queued();

    await start({ workflow: 'x' }).expect(201);

    expect(await queued()).toBe(before + 1);
  });

  it('a workspace whose runners have advertised nothing has the default workflow', async () => {
    const bare = await prisma.workspace.create({ data: { name: `wf-bare-${RUN}`, slug: `wf-bare-${RUN}` } });
    try {
      const registry = new CloudAgentRunWorkflows(prisma as unknown as PrismaService);
      expect((await registry.advertised(bare.id)).map(({ shape }) => shape.id)).toEqual(['default']);
    } finally {
      await prisma.workspace.delete({ where: { id: bare.id } });
    }
  });

  it('a continued run and a re-run keep the workflow', async () => {
    const runId = await failedRun('x');

    await act(runId, 'continue', MEMBER, { text: 'Try again.' }).expect(200);
    expect(await detail(runId)).toMatchObject({
      status: 'running',
      workflow: { id: 'x' },
      currentTurn: { kind: 'questions', state: 'queued' },
    });

    await act(runId, 'cancel').expect(200);
    const rerun = await act(runId, 'rerun').expect(201);
    expect(rerun.body).toMatchObject({
      previousRunId: runId,
      workflow: { id: 'x' },
      currentTurn: { kind: 'questions', state: 'queued' },
    });
  });

  it('a three-phase workflow runs proposal, acceptance, changes and result in order, one session per phase', async () => {
    const { body: run } = await start({ workflow: 'three' }).expect(201);
    const at = async () => {
      const { status, phase } = await detail(run.id);
      return { status, phase };
    };
    const propose = async (turn: Turn) => {
      expect((await turnCall(turn, 'propose-scope', proposal).expect(200)).body.accepted).toBe(true);
      await complete(turn).expect(200);
    };
    const review = (version: number, action: string, body = {}) =>
      act(run.id, `specs/${version}/${action}`, MEMBER, body).expect(200);
    const result = { summary: 'Published.', repositories: [{ key: 'orders-api', summary: 'Export endpoint' }] };
    expect(await at()).toEqual({ status: 'running', phase: 'outline' });

    const outline = await claimTurn();
    expect(outline.body).toMatchObject({ workflow: { id: 'three' }, turn: { kind: 'outline' } });
    expect((await turnCall(outline, 'submit-result', result).expect(200)).body.accepted).toBe(false);
    await propose(outline);
    expect(await at()).toEqual({ status: 'awaiting_scope_acceptance', phase: 'outline' });
    await review(1, 'accept');
    expect(await at()).toEqual({ status: 'running', phase: 'draft' });

    const draft = await claimTurn();
    expect(draft.body.turn.kind).toBe('draft');
    await propose(draft);
    expect(await at()).toEqual({ status: 'awaiting_scope_acceptance', phase: 'draft' });
    await review(2, 'request-changes', { text: 'Name the columns.' });
    expect(await at()).toEqual({ status: 'running', phase: 'draft' });

    const redraft = await claimTurn();
    expect(redraft.body.turn).toMatchObject({ kind: 'draft', inputText: expect.stringContaining('Name the columns.') });
    await propose(redraft);
    await review(3, 'accept');
    expect(await at()).toEqual({ status: 'running', phase: 'publish' });

    const publish = await claimTurn();
    expect(publish.body.turn.kind).toBe('publish');
    expect((await turnCall(publish, 'propose-scope', proposal).expect(200)).body.accepted).toBe(false);
    expect((await turnCall(publish, 'submit-result', result).expect(200)).body.accepted).toBe(true);
    await turnCall(publish, 'branches', { repository: 'orders-api' }).expect(200);
    await complete(publish, { repositories: [pushed('orders-api')] }).expect(200);
    expect(await detail(run.id)).toMatchObject({ status: 'delivering', currentTurn: { kind: 'delivery' } });
    expect((await claimTurn()).body).toMatchObject({
      turn: { kind: 'delivery' },
      repositories: [{ key: 'orders-api' }],
      delivery: { pullRequests: [{ key: 'orders-api' }] },
    });

    const sessions = [outline, draft, redraft, publish].map((turn) => turn.body.run.sessionId as string);
    expect(sessions[2]).toBe(sessions[1]);
    expect(new Set(sessions).size).toBe(3);
  });

  it('a workflow that declares its acceptance goes by it, not by the workspace setting; a start that names a policy still wins', async () => {
    const auto = await advertise([
      workflow('auto', { phases: THREE.phases, acceptance: ScopeAcceptancePolicy.Automatic }),
    ]);
    const proposed = async (body: Record<string, unknown>) => {
      const { body: run } = await start({ workflow: 'auto', ...body }).expect(201);
      const turn = await claimTurn(auto);
      expect((await turnCall(turn, 'propose-scope', proposal).expect(200)).body.accepted).toBe(true);
      await complete(turn).expect(200);
      const { status, phase, scopeAcceptancePolicy } = await detail(run.id);
      return { status, phase, scopeAcceptancePolicy };
    };

    // The waiting run first: an accepted one queues its next turn, which the next claim would take.
    expect(await proposed({ scopeAcceptancePolicy: 'required' })).toEqual({
      status: 'awaiting_scope_acceptance',
      phase: 'outline',
      scopeAcceptancePolicy: 'required',
    });
    expect(await proposed({})).toEqual({ status: 'running', phase: 'draft', scopeAcceptancePolicy: 'automatic' });
  });

  it('a workflow that ends on an accepted proposal is done once a person accepts it, with no further turn', async () => {
    const plan = workflow('plan', {
      delivery: DeliveryKind.None,
      phases: [{ id: 'plan', gate: PhaseGate.Acceptance }],
    });
    const planner = await advertise([plan]);
    const { body: run } = await start({ workflow: 'plan' }).expect(201);
    const turn = await claimTurn(planner);
    expect((await turnCall(turn, 'propose-scope', proposal).expect(200)).body.accepted).toBe(true);
    await complete(turn).expect(200);
    await act(run.id, 'specs/1/accept').expect(200);

    await sweep.tick();
    await sweep.tick();
    expect(await detail(run.id)).toMatchObject({ status: 'done', currentTurn: null });
    expect(await prisma.cloudAgentRunTurn.count({ where: { runId: run.id } })).toBe(1);
  });

  describe('a workflow without repositories or delivery', () => {
    /** Its gated phase accepted and its final turn claimed. */
    async function reporting() {
      const { body: run } = await start({ workflow: 'x' }).expect(201);
      const questions = await claimTurn();
      const withRepositories = await turnCall(questions, 'propose-scope', proposal).expect(200);
      expect(withRepositories.body.accepted).toBe(false);
      const proposed = await turnCall(questions, 'propose-scope', { ...proposal, repositories: [] }).expect(200);
      expect(proposed.body).toMatchObject({ accepted: true });
      await complete(questions).expect(200);
      await act(run.id, 'specs/1/accept').expect(200);
      return { runId: run.id as string, questions, report: await claimTurn() };
    }

    it('keeps the issue title, cut to the column length', async () => {
      const issueKey = jira.add({ key: 'PROJ-9001', summary: `A${'\u{1F600}'.repeat(300)}`, project: 'PROJ' }).key;
      const { body: run } = await start({ workflow: 'x', issueKey }).expect(201);

      const row = await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(row.issueTitle).toBe(`A${'\u{1F600}'.repeat(254)}`);
    });

    it('hands out no repositories and no branch scan in any phase', async () => {
      const { questions, report } = await reporting();
      for (const turn of [questions, report]) {
        expect(turn.body.repositories).toEqual([]);
        expect(turn.body.branchScan).toBeNull();
      }
    });

    it.each([
      { name: 'a complete result ends done once Jira has the outcome', result: {}, ends: { status: 'done' } },
      {
        name: 'a partial result ends incomplete_result',
        result: { status: 'partial', unmetCriteria: ['Section 3 was not reviewed'] },
        ends: { status: 'failed', failureCode: 'incomplete_result' },
      },
    ])('$name, with no delivery turn', async ({ result, ends }) => {
      const { runId, report } = await reporting();
      const submitted = await turnCall(report, 'submit-result', { summary: 'Reviewed.', ...result }).expect(200);
      expect(submitted.body.accepted).toBe(true);
      await complete(report).expect(200);

      await sweep.tick();
      await sweep.tick();
      expect(await detail(runId)).toMatchObject({ ...ends, currentTurn: null });
      expect(await turnsOf(runId, 'delivery')).toBe(0);
    });

    it('a run a status started tells the issue’s assignee in Jira each time it waits for a person, once per wait; a run a person started does not', async () => {
      const assignee = { accountId: 'acc-pm', displayName: 'Pat Manager' };
      const waiting = async (trigger: string) => {
        const issue = jira.issues.get(newIssue())!;
        issue.assignee = assignee;
        const { body: run } = await start({ workflow: 'x', issueKey: issue.key }).expect(201);
        await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { trigger } });
        const turn = await claimTurn();
        const asked = await turnCall(turn, 'questions', {
          toolUseId: `toolu_${trigger}`,
          questions: [
            {
              question: 'Which layout?',
              header: 'Layout',
              options: [
                { label: 'A', description: 'a' },
                { label: 'B', description: 'b' },
              ],
              multiSelect: false,
            },
          ],
        }).expect(200);
        await complete(turn).expect(200);
        return { runId: run.id as string, issueId: issue.id, requestId: asked.body.requestId as string };
      };
      const bodies = (issueId: string) =>
        (jira.comments.get(issueId) ?? []).map((comment) => JSON.stringify(comment.body));

      const manual = await waiting('manual');
      const triggered = await waiting('jira_status');
      /** Sweeps until the issue has this many comments, then once more: a later sweep adds none. */
      const swept = async (comments: number) => {
        await vi.waitFor(async () => {
          await sweep.tick();
          expect(bodies(triggered.issueId)).toHaveLength(comments);
        });
        await sweep.tick();
      };
      await swept(1);

      expect(bodies(manual.issueId)).toEqual([]);
      const [question, ...more] = bodies(triggered.issueId);
      expect(more).toEqual([]);
      expect(question).toContain('"type":"mention","attrs":{"id":"acc-pm","text":"@Pat Manager"}');
      expect(question).toContain('has questions and waits for the answers');
      expect(question).toContain(`/agent-runs/${triggered.runId}`);

      await act(triggered.runId, `questions/${triggered.requestId}/answer`, MEMBER, {
        answers: [{ labels: ['A'] }],
      }).expect(200);
      const resumed = await claimTurn();
      await turnCall(resumed, 'propose-scope', { ...proposal, repositories: [] }).expect(200);
      await complete(resumed).expect(200);
      await swept(2);

      const [, acceptance, ...rest] = bodies(triggered.issueId);
      expect(rest).toEqual([]);
      expect(acceptance).toContain('has a proposal and waits for it to be accepted or sent back');
    });

    it('continuing a run that failed after its result goes back to the final phase, never to a delivery turn', async () => {
      const { runId, report } = await reporting();
      await turnCall(report, 'submit-result', { summary: 'Reviewed.' }).expect(200);
      await complete(report).expect(200);
      expect(await detail(runId)).toMatchObject({ status: 'delivering', phase: 'delivery' });
      await prisma.cloudAgentRun.update({
        where: { id: runId },
        data: { status: 'failed', failureCode: 'delivery_failed', finishedAt: new Date(), jiraOutcome: {} },
      });

      await act(runId, 'continue').expect(200);

      expect(await detail(runId)).toMatchObject({ phase: 'report', currentTurn: { kind: 'report' } });
      expect(await turnsOf(runId, 'delivery')).toBe(0);
    });

    it('keeps the document a result hands in as a version that is no proposal, and one more for each later result that has one', async () => {
      const { runId, report } = await reporting();
      const result = { summary: 'Reviewed.' };
      const submit = async (turn: Turn, body: Record<string, unknown>) =>
        (await turnCall(turn, 'submit-result', { ...result, ...body }).expect(200)).body;
      const documents = async () =>
        prisma.cloudAgentRunSpecVersion.findMany({
          where: { runId, status: 'result' },
          orderBy: { version: 'asc' },
          select: { version: true, phase: true, markdown: true },
        });
      const continued = async () => {
        await vi.waitFor(async () => {
          await sweep.tick();
          expect((await detail(runId)).status).toBe('done');
        });
        await act(runId, 'continue', MEMBER, { text: 'Look at section 3 again.' }).expect(200);
        return claimTurn();
      };

      // Under the character cap, over the byte cap.
      expect(await submit(report, { documentMarkdown: 'é'.repeat(200_000) })).toEqual({
        accepted: false,
        errors: ['The result document is larger than 256 KiB; shorten it.'],
        stop: false,
      });
      expect((await submit(report, { documentMarkdown: '# First draft\n' })).accepted).toBe(true);
      expect((await submit(report, { documentMarkdown: '# Review\n\nSection 3 is unclear.\n' })).accepted).toBe(true);
      expect(await documents()).toEqual([]);
      await complete(report).expect(200);

      const first = { version: 2, phase: 'report', markdown: '# Review\n\nSection 3 is unclear.\n' };
      expect(await documents()).toEqual([first]);
      const withText = async () =>
        (await api().get(`${runsBase()}/${runId}/result-documents`).set('Authorization', human(MEMBER)).expect(200))
          .body.versions;
      const firstCard = {
        version: 2,
        phase: 'report',
        title: expect.stringMatching(/^Review \d+$/),
        submittedAt: now.toISOString(),
      };
      const delivered = await detail(runId);
      // The detail is polled, so it lists a document without its text; the text has its own route.
      expect(delivered.resultDocuments).toEqual([firstCard]);
      expect(await withText()).toEqual([{ ...firstCard, markdown: first.markdown }]);
      expect(delivered.latestSpec).toMatchObject({ version: 1, status: 'accepted' });
      expect(delivered.result).not.toHaveProperty('documentMarkdown');
      const listed = await api().get(`${runsBase()}/${runId}/specs`).set('Authorization', human(MEMBER)).expect(200);
      expect(listed.body.versions.map((spec: { version: number }) => spec.version)).toEqual([1]);
      // The run still waits for Jira here, so the refusal is the version's and not a finished run's.
      expect((await act(runId, 'specs/2/accept').expect(409)).body.code).toBe('SPEC_VERSION_STALE');
      expect((await act(runId, 'specs/2/request-changes', MEMBER, { text: 'Shorter.' }).expect(409)).body.code).toBe(
        'SPEC_VERSION_STALE',
      );

      const withoutDocument = await continued();
      expect((await submit(withoutDocument, {})).accepted).toBe(true);
      await complete(withoutDocument).expect(200);
      expect(await documents()).toEqual([first]);

      const again = await continued();
      expect(
        (await submit(again, { documentMarkdown: '# Review, second pass\n', documentTitle: 'Second pass' })).accepted,
      ).toBe(true);
      await complete(again).expect(200);
      const second = { version: 3, phase: 'report', title: 'Second pass', submittedAt: now.toISOString() };
      expect((await detail(runId)).resultDocuments).toEqual([firstCard, second]);
      expect(await withText()).toEqual([
        { ...firstCard, markdown: first.markdown },
        { ...second, markdown: '# Review, second pass\n' },
      ]);
    });

    describe('the images a result document shows', () => {
      const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const png = (rest: string) => Buffer.concat([PNG, Buffer.from(rest)]);
      const hashOf = (body: Buffer) => createHash('sha256').update(body).digest('hex');
      const upload = (turn: Turn, body: Buffer, sha256 = hashOf(body), lease = turn.lease) =>
        api()
          .put(`${runnerBase()}/turns/${turn.id}/images/${sha256}`)
          .set('Authorization', `Bearer ${turn.runner.token}`)
          .set(RUNNER_LEASE_HEADER, lease)
          .set('Content-Type', 'application/octet-stream')
          .send(body);
      const listed = (path: string, body: Buffer) => ({
        path,
        sha256: hashOf(body),
        contentType: 'image/png',
        bytes: body.length,
      });
      const submit = async (turn: Turn, documentImages: unknown[]) =>
        (
          await turnCall(turn, 'submit-result', {
            summary: 'Reviewed.',
            documentMarkdown: '# Review\n\n![Login](evidence/login.png)\n',
            documentImages,
          }).expect(200)
        ).body;
      const image = (runId: string, version: number, sha256: string, user = MEMBER) =>
        api()
          .get(`${runsBase()}/${runId}/result-documents/${version}/images/${sha256}`)
          .set('Authorization', human(user));

      it('takes an image only under the live lease and only as what its bytes are', async () => {
        const { runId, report } = await reporting();
        const login = png('login');
        const held = () => [...archives.objects].filter(([key]) => key.includes(runId)).map(([, body]) => body);

        expect((await upload(report, login, hashOf(login), 'another-lease').expect(409)).body.code).toBe('LEASE_LOST');
        // Named as an image, with the hash of what was sent: the bytes decide.
        const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
        expect((await upload(report, svg).expect(400)).body.message).toContain('PNG, a JPEG or a WebP');
        const large = Buffer.concat([PNG, Buffer.alloc(MAX_DOCUMENT_IMAGE_BYTES)]);
        expect((await upload(report, large).expect(400)).body.message).toContain(`${MAX_DOCUMENT_IMAGE_BYTES} bytes`);
        expect((await upload(report, login, hashOf(png('another'))).expect(400)).body.message).toContain('hash');
        expect(held()).toEqual([]);

        await upload(report, login).expect(200);
        // A retried turn sends it again.
        await upload(report, login).expect(200);
        expect(held()).toEqual([login]);
      });

      it('keeps with the document only images it holds for the run, and serves them to who can read the document', async () => {
        const { runId, report } = await reporting();
        const login = png('login');
        const unused = png('uploaded, then left out of the document');
        await upload(report, login).expect(200);
        await upload(report, unused).expect(200);

        const refusal = (path: string) => ({
          accepted: false,
          errors: [`Image ${path} was not uploaded for this run with that hash, type and size.`],
          stop: false,
        });
        expect(await submit(report, [listed('evidence/login.png', png('never uploaded'))])).toEqual(
          refusal('evidence/login.png'),
        );
        expect(await submit(report, [{ ...listed('evidence/login.png', login), bytes: 1 }])).toEqual(
          refusal('evidence/login.png'),
        );
        expect(await submit(report, [{ ...listed('evidence/login.png', login), contentType: 'image/jpeg' }])).toEqual(
          refusal('evidence/login.png'),
        );
        const kept = listed('evidence/login.png', login);
        expect((await submit(report, [kept])).accepted).toBe(true);
        await complete(report).expect(200);

        const documents = await api()
          .get(`${runsBase()}/${runId}/result-documents`)
          .set('Authorization', human(MEMBER))
          .expect(200);
        expect(documents.body.versions).toMatchObject([{ version: 2, images: [kept] }]);

        const served = await image(runId, 2, kept.sha256).buffer(true).expect(200);
        expect(served.body).toEqual(login);
        expect(served.headers).toMatchObject({
          'content-type': 'image/png',
          'x-content-type-options': 'nosniff',
          'cache-control': expect.stringContaining('private'),
        });
        // Held for the run, but no image of this document; and the proposal is no result document.
        await image(runId, 2, hashOf(unused)).expect(404);
        await image(runId, 1, kept.sha256).expect(404);
        await image(runId, 2, kept.sha256, CONSULTANT).expect(403);
      });

      it('deletes with the run’s machine data the images no document shows, and keeps the ones a document does', async () => {
        const { runId, report } = await reporting();
        const login = png('login');
        const unused = png('uploaded, then left out of the document');
        await upload(report, login).expect(200);
        await upload(report, unused).expect(200);
        const kept = listed('evidence/login.png', login);
        expect((await submit(report, [kept])).accepted).toBe(true);
        await complete(report).expect(200);
        await vi.waitFor(async () => {
          await sweep.tick();
          expect((await detail(runId)).status).toBe('done');
        });
        const key = (body: Buffer) => documentImageKey(workspaceId, runId, hashOf(body));
        expect(archives.objects.has(key(unused))).toBe(true);

        const started = now.getTime();
        try {
          now.setTime(started + 31 * 86_400_000);
          await sweep.tick();
        } finally {
          now.setTime(started);
        }

        expect(await prisma.cloudAgentRunTurn.count({ where: { runId } })).toBe(0);
        expect(archives.objects.has(key(unused))).toBe(false);
        expect(archives.objects.has(key(login))).toBe(true);
        expect((await image(runId, 2, kept.sha256).buffer(true).expect(200)).body).toEqual(login);
      });
    });

    describe('a last-phase question that carries the document', () => {
      const draft = '# Review\n\nTwo orders are possible.\n';
      const ask = (turn: Turn) =>
        turnCall(turn, 'questions', {
          toolUseId: 'toolu_document',
          questions: [
            {
              question: 'Which clause goes first?',
              header: 'Order',
              options: [
                { label: 'A', description: 'a' },
                { label: 'B', description: 'b' },
              ],
              multiSelect: false,
            },
          ],
          documentMarkdown: draft,
        }).expect(200);
      const versions = async (runId: string) =>
        (
          await prisma.cloudAgentRunSpecVersion.findMany({
            where: { runId },
            orderBy: { version: 'asc' },
            select: { version: true, status: true, markdown: true },
          })
        ).slice(1);

      it('shows it as a draft beside the question, and keeps the result that follows as its own version', async () => {
        const { runId, report } = await reporting();
        const asked = await ask(report);
        expect(asked.body.state).toBe('open');
        await complete(report).expect(200);

        expect(await detail(runId)).toMatchObject({
          status: 'awaiting_answer',
          latestSpec: { version: 1, status: 'accepted' },
          openQuestion: { requestId: asked.body.requestId, draftVersion: 2 },
        });
        const listed = await api().get(`${runsBase()}/${runId}/specs`).set('Authorization', human(MEMBER)).expect(200);
        expect(listed.body.versions).toMatchObject([
          { version: 1, status: 'accepted' },
          { version: 2, status: 'draft', markdown: draft, repositories: [] },
        ]);
        expect((await act(runId, 'specs/2/accept').expect(409)).body.code).toBe('SPEC_VERSION_STALE');

        await act(runId, `questions/${asked.body.requestId}/answer`, MEMBER, { answers: [{ labels: ['A'] }] }).expect(
          200,
        );
        const resumed = await claimTurn();
        const result = { summary: 'Reviewed.', documentMarkdown: '# Review\n\nClause A goes first.\n' };
        expect((await turnCall(resumed, 'submit-result', result).expect(200)).body.accepted).toBe(true);
        await complete(resumed).expect(200);

        expect(await versions(runId)).toEqual([
          { version: 2, status: 'draft', markdown: draft },
          { version: 3, status: 'result', markdown: result.documentMarkdown },
        ]);
        const delivered = await detail(runId);
        expect(delivered.resultDocuments).toMatchObject([{ version: 3 }]);
        expect(delivered.questions).toEqual([expect.objectContaining({ state: 'answered', draftVersion: 2 })]);
      });

      it('keeps no draft when the question was answered at once and no person reads it', async () => {
        const { runId, report } = await reporting();
        await prisma.cloudAgentRun.update({ where: { id: runId }, data: { implementQuestionsPolicy: 'assume' } });

        expect((await ask(report)).body.state).toBe('auto_answered');

        expect(await versions(runId)).toEqual([]);
        expect((await detail(runId)).questions).toEqual([expect.objectContaining({ draftVersion: null })]);
      });
    });
  });

  /** The runs waiting on the user, by id, each with whether it is theirs. */
  const waitingOn = async (user: { id: string }, role: string, mine = false): Promise<Record<string, boolean>> => {
    const { runs } = await app.get(CloudAgentRunService).waitingOn(workspaceId, { id: user.id, role }, 100, 0, mine);
    return Object.fromEntries(runs.map((run) => [run.id, run.yours]));
  };

  describe('workflow access', () => {
    it.each([
      { name: 'a minimum role of admin', access: { minRole: 'admin' }, allowed: ADMIN, refused: MEMBER },
      { name: 'named members', access: { members: [MEMBER.id] }, allowed: MEMBER, refused: ADMIN },
    ])('$name limits who starts, re-runs and continues the workflow', async ({ access, allowed, refused }) => {
      const runId = await failedRun('x');
      await saveSettings({ workflowAccess: { x: access } }).expect(200);

      const before = await prisma.cloudAgentRun.count({ where: { workspaceId } });
      for (const attempt of [
        start({ workflow: 'x' }, refused),
        act(runId, 'continue', refused, { text: 'Again.' }),
        act(runId, 'rerun', refused),
      ]) {
        const res = await attempt.expect(403);
        expect(res.body.code).toBe('WORKFLOW_NOT_ALLOWED');
      }
      expect(await prisma.cloudAgentRun.count({ where: { workspaceId } })).toBe(before);
      expect((await detail(runId)).status).toBe('failed');

      await act(runId, 'continue', allowed, { text: 'Again.' }).expect(200);
      await act(runId, 'cancel').expect(200);
      await act(runId, 'rerun', allowed).expect(201);
      await start({ workflow: 'x' }, allowed).expect(201);
      await start({ workflow: 'default' }, MEMBER).expect(201);
    });

    it('responders limited to the product role: a member neither answers nor approves, a product member and an admin do, and anyone still starts', async () => {
      await saveSettings({ workflowResponders: { x: { roles: ['product'] } } }).expect(200);
      const { body: run } = await start({ workflow: 'x' }, MEMBER).expect(201);
      const turn = await claimTurn();
      const asked = await turnCall(turn, 'questions', {
        toolUseId: 'toolu_responders',
        questions: [
          {
            question: 'Which one?',
            header: 'Pick',
            options: [
              { label: 'A', description: 'a' },
              { label: 'B', description: 'b' },
            ],
            multiSelect: false,
          },
        ],
      }).expect(200);
      await complete(turn).expect(200);
      const answer = (user: { id: string }) =>
        act(run.id, `questions/${asked.body.requestId}/answer`, user, { answers: [{ labels: ['A'] }] });

      expect((await answer(MEMBER).expect(403)).body.code).toBe('WORKFLOW_NOT_ALLOWED');
      await api()
        .put(`${runsBase()}/${run.id}/questions/${asked.body.requestId}/answers/0`)
        .set('Authorization', human(MEMBER))
        .send({ labels: ['A'], final: true })
        .expect(403);
      // Handing the question to a consultant decides who answers it: not this member's call either.
      await api()
        .put(`${runsBase()}/${run.id}/questions/${asked.body.requestId}/audience/0`)
        .set('Authorization', human(MEMBER))
        .send({ audience: 'consultant' })
        .expect(403);
      expect((await detail(run.id)).status).toBe('awaiting_answer');
      // The run waits on who may respond, and is theirs only when they own it.
      expect(await waitingOn(MEMBER, 'member')).not.toHaveProperty(run.id);
      expect(await waitingOn(PRODUCT, 'product')).toMatchObject({ [run.id]: false });
      expect(await waitingOn(PRODUCT, 'product', true)).not.toHaveProperty(run.id);
      await answer(PRODUCT).expect(200);
      expect(await waitingOn(PRODUCT, 'product')).not.toHaveProperty(run.id);

      const resumed = await claimTurn();
      await turnCall(resumed, 'propose-scope', { ...proposal, repositories: [] }).expect(200);
      await complete(resumed).expect(200);
      await act(run.id, 'specs/1/accept', MEMBER).expect(403);
      await act(run.id, 'specs/1/revise', MEMBER, { markdown: '# Mine' }).expect(403);
      await act(run.id, 'specs/1/request-changes', MEMBER, { text: 'No.' }).expect(403);
      expect((await detail(run.id)).status).toBe('awaiting_scope_acceptance');
      expect(await waitingOn(PRODUCT, 'product')).toHaveProperty(run.id);
      await act(run.id, 'specs/1/request-changes', PRODUCT, { text: 'Name the columns.' }).expect(200);

      const again = await claimTurn();
      await turnCall(again, 'propose-scope', { ...proposal, repositories: [] }).expect(200);
      await complete(again).expect(200);
      await act(run.id, 'specs/2/accept', ADMIN).expect(200);

      // The run page names who sent back and who accepted each version.
      const specs = await api().get(`${runsBase()}/${run.id}/specs`).set('Authorization', human(MEMBER)).expect(200);
      expect(specs.body.versions.map((spec: { reviewedByEmail: string }) => spec.reviewedByEmail)).toEqual([
        PRODUCT.email,
        ADMIN.email,
      ]);
    });

    it('refuses to name a user who is not a member of the workspace', async () => {
      await saveSettings({ workflowAccess: { x: { members: [MEMBER.id, `${RUN}-outsider`] } } }).expect(400);
      const settings = await api().get(`${runsBase()}/settings`).set('Authorization', human(ADMIN)).expect(200);
      expect(settings.body.workflowAccess).toEqual({});
    });

    it('takes only the role rule the settings form can show', async () => {
      await saveSettings({ workflowResponders: { x: { roles: ['member'] } } }).expect(400);
      await saveSettings({ workflowResponders: { x: { roles: ['product', 'member'] } } }).expect(400);
    });
  });

  describe('a proposal that lists review decisions on product intent', () => {
    const source = { kind: 'issue', ref: 'jira:PROJ-1', localId: 'US-1' };
    const candidate = async (id: string) => {
      await prisma.intentItem.create({
        data: {
          workspaceId,
          id,
          kind: 'business_rule',
          title: `Rule ${id}`,
          statement: `The rule ${id} states something bounded.`,
          body: ['- Except on weekends.'],
          appliesWhen: [{ text: 'Only for trial accounts' }],
          createdBy: OWNER.id,
          updatedBy: OWNER.id,
        },
      });
      return id;
    };
    const authorityOf = async (id: string) =>
      (await prisma.intentItem.findUniqueOrThrow({ where: { workspaceId_id: { workspaceId, id } } })).authority;
    const decision = (itemId: string, action: string, expectedVersion = 1) => ({
      itemId,
      expectedVersion,
      action,
      reason: 'As the release review found.',
    });

    afterAll(async () => {
      await prisma.intentAuthorityTransition.deleteMany({ where: { workspaceId } });
      await prisma.intentItem.deleteMany({ where: { workspaceId } });
      await prisma.intentDomain.deleteMany({ where: { workspaceId } });
      await prisma.intentAuditEvent.deleteMany({ where: { workspaceId } });
      await prisma.intentMutationRequest.deleteMany({ where: { workspaceId } });
      await prisma.workspace.update({ where: { id: workspaceId }, data: { intentEnabled: false } });
    });

    it('is refused for a workflow that does not grant intent write, and for decisions an intent review would not take', async () => {
      const rules = await advertise([DEFAULT_WORKFLOW, X, THREE, RULES]);
      const intentReview = { authorizingSource: source, decisions: [decision('br-x', 'accept')] };

      const { body: ungranted } = await start({ workflow: 'x' }).expect(201);
      const plain = await claimTurn(rules);
      const refused = await turnCall(plain, 'propose-scope', { ...proposal, repositories: [], intentReview }).expect(
        200,
      );
      expect(refused.body).toMatchObject({ accepted: false, errors: [expect.stringContaining('intent write')] });
      // Ended here, so the next claim is the next run's turn and not this one's again.
      await act(ungranted.id, 'cancel').expect(200);

      await start({ workflow: 'rules' }).expect(201);
      const turn = await claimTurn(rules);
      const malformed = await turnCall(turn, 'propose-scope', {
        ...proposal,
        repositories: [],
        intentReview: { authorizingSource: source, decisions: [{ itemId: 'br-x', action: 'supersede' }] },
      }).expect(200);
      expect(malformed.body.accepted).toBe(false);
      expect(malformed.body.errors.join(' ')).toContain('intentReview.decisions.0');

      // A decision is held to the rule as the server has it: an unknown rule and another version are refused.
      const known = await candidate(`br-known-${RUN}`);
      const unread = await turnCall(turn, 'propose-scope', {
        ...proposal,
        repositories: [],
        intentReview: {
          authorizingSource: source,
          decisions: [decision(`br-none-${RUN}`, 'accept'), decision(known, 'accept', 4)],
        },
      }).expect(200);
      expect(unread.body.accepted).toBe(false);
      expect(unread.body.errors).toEqual([
        expect.stringContaining(`no intent item "br-none-${RUN}"`),
        expect.stringContaining(`"${known}" is at version 1, not 4`),
      ]);
    });

    it('the person who accepts it makes the decisions, in their own name; no token of the run can, and nothing accepts it automatically', async () => {
      const rules = await advertise([DEFAULT_WORKFLOW, X, THREE, RULES]);
      const [fresh, stale] = [await candidate(`br-fresh-${RUN}`), await candidate(`br-stale-${RUN}`)];
      const { body: run } = await start({ workflow: 'rules', scopeAcceptancePolicy: 'automatic' }).expect(201);
      const turn = await claimTurn(rules);
      // The gated phase of a workflow that grants intent write proposes candidates, and holds nothing more.
      const token = await prisma.serviceToken.findFirstOrThrow({ where: { owningTurnId: turn.body.turn.id } });
      expect([...token.permissions].sort()).toEqual(['intent:propose', 'intent:read', 'jira:read']);
      await turnCall(turn, 'propose-scope', {
        ...proposal,
        repositories: [],
        intentReview: {
          authorizingSource: source,
          decisions: [decision(fresh, 'accept'), decision(stale, 'accept')],
        },
      }).expect(200);
      await complete(turn).expect(200);
      const waiting = await detail(run.id);
      expect(waiting).toMatchObject({ status: 'awaiting_scope_acceptance', phase: 'decide' });
      // Intent is off for the workspace: a reader gets which rules are named, never their wording.
      expect(waiting.latestSpec.intentReview.subjects).toEqual(expect.arrayContaining([{ id: fresh, version: 1 }]));
      // The rule changes after the proposal showed it (the run's own token can re-propose a candidate):
      // the person never saw this wording, so their acceptance does not reach it.
      await prisma.intentItem.update({
        where: { workspaceId_id: { workspaceId, id: stale } },
        data: { statement: 'Something nobody was shown.', version: 2 },
      });

      // Intent is off for the workspace: the acceptance is refused whole and the proposal still waits.
      await act(run.id, 'specs/1/accept', MEMBER).expect(403);
      expect(await authorityOf(fresh)).toBe('candidate');
      expect((await detail(run.id)).status).toBe('awaiting_scope_acceptance');

      await prisma.workspace.update({ where: { id: workspaceId }, data: { intentEnabled: true } });
      // With intent on, the page shows each rule's wording as the server read it when the proposal was
      // made, not as the agent described it.
      expect((await detail(run.id)).latestSpec.intentReview.subjects).toEqual(
        expect.arrayContaining([
          // The whole rule, not its first line: an acceptance approves its exceptions and conditions too.
          expect.objectContaining({
            id: fresh,
            version: 1,
            statement: `The rule ${fresh} states something bounded.`,
            body: ['- Except on weekends.'],
            appliesWhen: [{ text: 'Only for trial accounts' }],
          }),
          expect.objectContaining({ id: stale, version: 1, statement: `The rule ${stale} states something bounded.` }),
        ]),
      );
      await act(run.id, 'specs/1/accept', MEMBER).expect(200);

      expect(await authorityOf(fresh)).toBe('accepted');
      expect(await authorityOf(stale)).toBe('candidate');
      const [made] = await prisma.intentAuthorityTransition.findMany({ where: { workspaceId, itemId: fresh } });
      expect(made).toMatchObject({ actorId: MEMBER.id });
      const { latestSpec, status, phase } = await detail(run.id);
      expect({ status, phase }).toEqual({ status: 'running', phase: 'record' });
      expect(latestSpec.intentReviewResult).toMatchObject({
        decisions: [
          { itemId: fresh, outcome: 'accepted' },
          { itemId: stale, outcome: 'refused' },
        ],
      });
    });

    it('an acceptance lost after its review was made is finished by the next one: nothing is decided twice, and the rule keeps who decided it', async () => {
      const rules = await advertise([DEFAULT_WORKFLOW, X, THREE, RULES]);
      await prisma.cloudAgentRun.updateMany({
        where: { workspaceId, status: { notIn: ['done', 'failed', 'cancelled'] } },
        data: { status: 'cancelled' },
      });
      const rule = await candidate(`br-replayed-${RUN}`);
      const intentReview = { authorizingSource: source, decisions: [decision(rule, 'accept')] };
      const { body: run } = await start({ workflow: 'rules' }).expect(201);
      const turn = await claimTurn(rules);
      await turnCall(turn, 'propose-scope', { ...proposal, repositories: [], intentReview }).expect(200);
      await complete(turn).expect(200);

      // A member's acceptance made the review and was lost before the run moved on.
      const waiting = await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } });
      await app
        .get(IntentReviewService)
        .review(workspaceId, { id: MEMBER.id, role: 'member' }, intentReviewInput(waiting, 1, intentReview as never));
      expect(await authorityOf(rule)).toBe('accepted');

      await act(run.id, 'specs/1/accept', ADMIN).expect(200);

      const made = await prisma.intentAuthorityTransition.findMany({ where: { workspaceId, itemId: rule } });
      expect(made.map((transition) => transition.actorId)).toEqual([MEMBER.id]);
      const { latestSpec, status } = await detail(run.id);
      expect(status).toBe('running');
      expect(latestSpec.intentReviewResult).toEqual({
        decisions: [expect.objectContaining({ itemId: rule, outcome: 'accepted' })],
      });
    });

    it('a reviewer who edits it makes its decisions once, under the key of the version they read, and their version records them', async () => {
      const rules = await advertise([DEFAULT_WORKFLOW, X, THREE, RULES]);
      await prisma.cloudAgentRun.updateMany({
        where: { workspaceId, status: { notIn: ['done', 'failed', 'cancelled'] } },
        data: { status: 'cancelled' },
      });
      const rule = await candidate(`br-edited-${RUN}`);
      const intentReview = { authorizingSource: source, decisions: [decision(rule, 'accept')] };
      const { body: run } = await start({ workflow: 'rules' }).expect(201);
      const turn = await claimTurn(rules);
      await turnCall(turn, 'propose-scope', { ...proposal, repositories: [], intentReview }).expect(200);
      await complete(turn).expect(200);

      await act(run.id, 'specs/1/revise', MEMBER, { markdown: '# Spec\n\nReworded by a reviewer.' }).expect(200);

      const made = await prisma.intentAuthorityTransition.findMany({ where: { workspaceId, itemId: rule } });
      expect(made.map((transition) => transition.actorId)).toEqual([MEMBER.id]);
      // The key an accept of version 1 would use: an edit lost after its review is finished by either.
      const keys = await prisma.intentMutationRequest.findMany({
        where: { workspaceId, idempotencyKey: { startsWith: `agent-run:${run.id}:` } },
      });
      expect(keys.map((key) => key.idempotencyKey)).toEqual([`agent-run:${run.id}:proposal-1`]);
      const { versions } = (await api().get(`${runsBase()}/${run.id}/specs`).set('Authorization', human(MEMBER))).body;
      expect(versions).toMatchObject([
        { version: 1, status: 'superseded', intentReviewResult: null },
        {
          version: 2,
          status: 'accepted',
          authoredBy: MEMBER.email,
          intentReview: { decisions: [{ itemId: rule }] },
          intentReviewResult: { decisions: [{ itemId: rule, outcome: 'accepted' }] },
        },
      ]);
      expect((await detail(run.id)).status).toBe('running');
    });

    it('a rule of a restricted domain is neither shown to nor decided by a member the domain is withheld from', async () => {
      const rules = await advertise([DEFAULT_WORKFLOW, X, THREE, RULES]);
      const audit = { createdBy: OWNER.id, updatedBy: OWNER.id };
      const domain = `payouts-${RUN}`;
      await prisma.intentDomain.create({
        data: { workspaceId, id: domain, title: 'Payouts', statement: 'Payouts', restricted: true, ...audit },
      });
      const guarded = await candidate(`br-guarded-${RUN}`);
      await prisma.intentItem.update({
        where: { workspaceId_id: { workspaceId, id: guarded } },
        data: { domainId: domain },
      });
      await prisma.cloudAgentRun.updateMany({
        where: { workspaceId, status: { notIn: ['done', 'failed', 'cancelled'] } },
        data: { status: 'cancelled' },
      });
      const { body: run } = await start({ workflow: 'rules' }).expect(201);
      const turn = await claimTurn(rules);
      await turnCall(turn, 'propose-scope', {
        ...proposal,
        repositories: [],
        intentReview: { authorizingSource: source, decisions: [decision(guarded, 'accept')] },
      }).expect(200);
      await complete(turn).expect(200);
      const subjectsFor = async (user: { id: string }) =>
        (await api().get(`${runsBase()}/${run.id}`).set('Authorization', human(user)).expect(200)).body.latestSpec
          .intentReview.subjects;

      expect(await subjectsFor(MEMBER)).toEqual([{ id: guarded, version: 1 }]);
      expect(await subjectsFor(ADMIN)).toEqual([
        expect.objectContaining({ id: guarded, statement: `The rule ${guarded} states something bounded.` }),
      ]);

      await act(run.id, 'specs/1/accept', MEMBER).expect(403);
      expect(await authorityOf(guarded)).toBe('candidate');
      expect((await detail(run.id)).status).toBe('awaiting_scope_acceptance');

      await act(run.id, 'specs/1/accept', ADMIN).expect(200);
      expect(await authorityOf(guarded)).toBe('accepted');
    });
  });

  describe('questions split between the team and a consultant', () => {
    const LAYOUT = 'Which layout applies?  [Consultant]';
    const FORMATS = 'Which formats apply?';
    const MIDDLE = 'Is [consultant] a word here?';
    const options = [
      { label: 'Compact', description: 'One line per item' },
      { label: 'Detailed', description: 'One section per item' },
    ];

    /** An X run waiting on one record: the first question tagged for the consultant, the others not. */
    async function asked() {
      const { body: run } = await start({ workflow: 'x' }).expect(201);
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', {
        toolUseId: 'toolu_split',
        questions: [
          { question: LAYOUT, header: 'Layout', options, multiSelect: false },
          { question: FORMATS, header: 'Formats', options, multiSelect: true },
          { question: MIDDLE, header: 'Word', options, multiSelect: false },
        ],
      }).expect(200);
      expect(reported.body.state).toBe('open');
      await complete(turn).expect(200);
      await assignConsultant(run.id, CONSULTANT.id).expect(200);
      return { runId: run.id as string, requestId: reported.body.requestId as string, turn };
    }

    const team = (runId: string, requestId: string, path: string, body: object, user: { id: string } = MEMBER) =>
      api().put(`${runsBase()}/${runId}/questions/${requestId}/${path}`).set('Authorization', human(user)).send(body);
    const consultant = (runId: string, requestId: string, index: number, body: object) =>
      api()
        .put(`/api/v1/workspaces/${workspaceId}/consultant-runs/${runId}/questions/${requestId}/answers/${index}`)
        .set('Authorization', human(CONSULTANT))
        .send(body);
    const consultantRecord = async (runId: string) =>
      (
        await api()
          .get(`/api/v1/workspaces/${workspaceId}/consultant-runs/${runId}/questions`)
          .set('Authorization', human(CONSULTANT))
          .expect(200)
      ).body.records;
    const stored = (requestId: string) => prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { requestId } });

    it('waits on the team only while a question of theirs is unanswered', async () => {
      const { runId, requestId } = await asked();
      expect(await waitingOn(MEMBER, 'member')).toHaveProperty(runId);
      await team(runId, requestId, 'answers/1', { labels: ['Compact'], final: false }).expect(200);
      await team(runId, requestId, 'answers/2', { labels: ['Compact'], final: false }).expect(200);
      expect(await waitingOn(MEMBER, 'member')).not.toHaveProperty(runId);
    });

    it('a responders rule limits the team, not the consultant a manager assigned: they still answer the question handed to them', async () => {
      await saveSettings({ workflowResponders: { x: { roles: ['product'] } } }).expect(200);
      const { runId, requestId } = await asked();

      await team(runId, requestId, 'answers/1', { labels: ['Compact'], final: false }, MEMBER).expect(403);
      await consultant(runId, requestId, 0, { labels: ['Compact'], final: false }).expect(200);
      expect(((await stored(requestId)).answers as Array<{ answeredBy?: string } | null>)[0]).toMatchObject({
        answeredBy: CONSULTANT.id,
      });
    });

    it('stores the asked text, gives only a question ending with the tag to the consultant, and shows it untagged', async () => {
      const { runId, requestId } = await asked();

      expect(((await stored(requestId)).questions as Array<{ question: string }>).map((q) => q.question)).toEqual([
        LAYOUT,
        FORMATS,
        MIDDLE,
      ]);
      const open = (await detail(runId)).openQuestion;
      expect(open.questions.map((q: { question: string; audience: string }) => [q.question, q.audience])).toEqual([
        ['Which layout applies?', 'consultant'],
        [FORMATS, 'team'],
        [MIDDLE, 'team'],
      ]);
      expect(open.slots).toBeNull();
      expect(await consultantRecord(runId)).toEqual([
        expect.objectContaining({
          questions: [expect.objectContaining({ index: 0, question: 'Which layout applies?' })],
          otherOpen: 1,
        }),
      ]);
    });

    it('leaves the tag as plain text on a run that works on repositories, so the team answers it', async () => {
      const { body: run } = await start({ workflow: 'default' }).expect(201);
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', {
        toolUseId: 'toolu_repository_tag',
        questions: [{ question: LAYOUT, header: 'Layout', options, multiSelect: false }],
      }).expect(200);
      await complete(turn).expect(200);

      const open = (await detail(run.id)).openQuestion;
      expect(open.questions[0]).toMatchObject({ question: 'Which layout applies?', audience: 'team' });
      await act(run.id, `questions/${reported.body.requestId}/answer`, MEMBER, {
        answers: [{ labels: ['Compact'] }],
      }).expect(200);
      expect((await stored(reported.body.requestId)).state).toBe('answered');
    });

    it('hands a question over and takes it back while its slot is unsaved; refuses once saved or closed', async () => {
      const { runId, requestId } = await asked();

      const handed = await team(runId, requestId, 'audience/1', { audience: 'consultant' }).expect(200);
      expect(handed.body.openQuestion.questions[1]).toMatchObject({ question: FORMATS, audience: 'consultant' });
      expect((await consultantRecord(runId))[0].questions.map((q: { index: number }) => q.index)).toEqual([0, 1]);
      await team(runId, requestId, 'audience/1', { audience: null }).expect(200);
      expect((await consultantRecord(runId))[0].questions.map((q: { index: number }) => q.index)).toEqual([0]);

      await consultant(runId, requestId, 0, { labels: ['Compact'], final: false }).expect(200);
      const saved = await team(runId, requestId, 'audience/0', { audience: null }).expect(409);
      expect(saved.body.code).toBe('QUESTION_SLOT_SAVED');
      await team(runId, requestId, 'audience/7', { audience: 'consultant' }).expect(400);
      await team(runId, requestId, 'audience/1', { audience: 'everyone' }).expect(400);

      await act(runId, 'cancel').expect(200);
      const closed = await team(runId, requestId, 'audience/1', { audience: 'consultant' }).expect(409);
      expect(closed.body.code).toBe('RUN_TERMINAL');
    });

    it('the team saves its slots, sees who saved each, and the last save resumes the run with the answers keyed as asked', async () => {
      const { runId, requestId, turn } = await asked();
      await consultant(runId, requestId, 0, { labels: ['Detailed'], final: false }).expect(200);

      const first = await team(runId, requestId, 'answers/1', { labels: ['Compact'], final: false }).expect(200);
      expect(first.body.openQuestion.slots).toEqual([
        {
          labels: ['Detailed'],
          answeredBy: { userId: CONSULTANT.id, email: CONSULTANT.email },
          answeredAt: expect.any(String),
        },
        {
          labels: ['Compact'],
          answeredBy: { userId: MEMBER.id, email: MEMBER.email },
          answeredAt: expect.any(String),
        },
        null,
      ]);
      expect((await consultantRecord(runId))[0]).toMatchObject({ answers: [{ labels: ['Detailed'] }], otherOpen: 1 });
      expect(JSON.stringify(await consultantRecord(runId))).not.toContain(MEMBER.id);
      const mismatch = await team(runId, requestId, 'answers/2', { labels: ['Compact'], final: false }).expect(409);
      expect(mismatch.body.code).toBe('QUESTION_SLOTS_CHANGED');

      const last = await team(runId, requestId, 'answers/2', { labels: ['Compact'], final: true }).expect(200);
      expect(last.body).toMatchObject({ status: 'running', openQuestion: null });
      await team(runId, requestId, 'answers/2', { labels: ['Detailed'], final: true }).expect(409);

      const resumed = await claimTurn();
      expect(resumed.body.run.sessionId).toBe(turn.body.run.sessionId);
      expect(resumed.body.answer).toEqual({
        requestId,
        toolUseId: 'toolu_split',
        answers: { [LAYOUT]: 'Detailed', [FORMATS]: 'Compact', [MIDDLE]: 'Compact' },
      });
      expect(resumed.body.turn.inputText).toBe(
        [
          'A person answered your question in Coredoc:',
          `- ${LAYOUT} Detailed`,
          `- ${FORMATS} Compact`,
          `- ${MIDDLE} Compact`,
          '',
          'Continue where you stopped.',
        ].join('\n'),
      );
    });

    it('refuses to change the audience of a question in a run that works on repositories', async () => {
      const { body: run } = await start({ workflow: 'default' }).expect(201);
      const turn = await claimTurn();
      const reported = await turnCall(turn, 'questions', {
        toolUseId: 'toolu_repository_run',
        questions: [{ question: FORMATS, header: 'Formats', options, multiSelect: false }],
      }).expect(200);
      await complete(turn).expect(200);

      for (const audience of ['consultant', null]) {
        const refused = await team(run.id, reported.body.requestId, 'audience/0', { audience }).expect(409);
        expect(refused.body).toMatchObject({
          code: 'RUN_USES_REPOSITORIES',
          message: 'Only questions of a run that works on no repository can go to a consultant.',
        });
      }
      const row = await stored(reported.body.requestId);
      expect(row.questions).toEqual([{ question: FORMATS, header: 'Formats', options, multiSelect: false }]);
    });

    describe('the whole-record answer', () => {
      const whole = (runId: string, requestId: string, labels: string[][]) =>
        act(runId, `questions/${requestId}/answer`, MEMBER, { answers: labels.map((chosen) => ({ labels: chosen })) });

      /** A record of two team questions, asked by an X run. */
      async function plain() {
        const { body: run } = await start({ workflow: 'x' }).expect(201);
        const turn = await claimTurn();
        const reported = await turnCall(turn, 'questions', {
          toolUseId: 'toolu_plain',
          questions: [
            { question: FORMATS, header: 'Formats', options, multiSelect: true },
            { question: MIDDLE, header: 'Word', options, multiSelect: false },
          ],
        }).expect(200);
        await complete(turn).expect(200);
        return { runId: run.id as string, requestId: reported.body.requestId as string };
      }

      it('still answers a record with nothing saved and no question for the consultant', async () => {
        const { runId, requestId } = await plain();

        const answered = await whole(runId, requestId, [['Compact'], ['Detailed']]).expect(200);

        expect(answered.body).toMatchObject({ status: 'running', openQuestion: null });
        expect((await stored(requestId)).state).toBe('answered');
      });

      it('refuses a record with a saved slot, keeping the slot', async () => {
        const { runId, requestId } = await plain();
        await team(runId, requestId, 'answers/0', { labels: ['Compact'], final: false }).expect(200);

        const refused = await whole(runId, requestId, [['Detailed'], ['Detailed']]).expect(409);

        expect(refused.body).toMatchObject({
          code: 'QUESTION_ANSWER_BY_SLOT',
          message: 'Part of this question is answered or is for a consultant; answer it question by question.',
        });
        const row = await stored(requestId);
        expect(row.state).toBe('open');
        expect(row.answers).toEqual([expect.objectContaining({ labels: ['Compact'] }), null]);
      });

      it('refuses a record with a question for the consultant, even with nothing saved', async () => {
        const { runId, requestId } = await asked();

        const refused = await whole(runId, requestId, [['Compact'], ['Compact'], ['Compact']]).expect(409);

        expect(refused.body.code).toBe('QUESTION_ANSWER_BY_SLOT');
        expect(await stored(requestId)).toMatchObject({ state: 'open', answers: null });
      });
    });

    it('a consultant reaches none of the team routes', async () => {
      const { runId, requestId } = await asked();

      for (const [path, body] of [
        ['answers/0', { labels: ['Compact'], final: false }],
        ['audience/1', { audience: 'consultant' }],
      ] as const) {
        await team(runId, requestId, path, body, CONSULTANT).expect(403);
      }
      await api().get(`${runsBase()}/${runId}`).set('Authorization', human(CONSULTANT)).expect(403);
      expect((await stored(requestId)).answers).toBeNull();
    });
  });
  describe('consultants assigned to a run', () => {
    const consultantRuns = async (user: { id: string }) =>
      (
        await api().get(`/api/v1/workspaces/${workspaceId}/consultant-runs?limit=100`).set('Authorization', human(user))
      ).body.runs.map((run: { id: string }) => run.id) as string[];

    /** A run of X with one answered question for a consultant, so the consultant list can show it. */
    async function reviewRun() {
      const { body: run } = await start({ workflow: 'x' }).expect(201);
      await prisma.cloudAgentRunQuestion.create({
        data: {
          workspaceId,
          runId: run.id,
          kind: 'clarification',
          phase: 'questions',
          state: 'answered',
          questions: [
            {
              question: 'Which layout applies?',
              header: 'Layout',
              options: [],
              multiSelect: false,
              audience: 'consultant',
            },
          ],
          answers: [{ labels: [], other: 'Compact' }],
          askedAt: now,
          answeredAt: now,
        },
      });
      return run.id as string;
    }

    it('an admin or owner assigns and removes consultants; the run detail lists them; assigning twice changes nothing', async () => {
      const runId = await reviewRun();
      expect((await detail(runId)).consultants).toEqual([]);
      expect(await consultantRuns(CONSULTANT)).not.toContain(runId);

      const first = await assignConsultant(runId, CONSULTANT.id).expect(200);
      expect(first.body).toEqual({ consultants: [{ userId: CONSULTANT.id, email: CONSULTANT.email }] });
      await assignConsultant(runId, CONSULTANT.id, OWNER).expect(200);
      const both = await assignConsultant(runId, SECOND_CONSULTANT.id, OWNER).expect(200);
      // Ordered by email.
      expect(both.body.consultants).toEqual([
        { userId: SECOND_CONSULTANT.id, email: SECOND_CONSULTANT.email },
        { userId: CONSULTANT.id, email: CONSULTANT.email },
      ]);
      expect(
        await prisma.accessBinding.count({
          where: { resourceType: 'agent_run', resourceId: runId, userId: CONSULTANT.id },
        }),
      ).toBe(1);
      expect((await detail(runId)).consultants).toEqual(both.body.consultants);
      const listed = await api()
        .get(`${runsBase()}/${runId}/consultants`)
        .set('Authorization', human(OWNER))
        .expect(200);
      expect(listed.body).toEqual(both.body);
      expect(await consultantRuns(CONSULTANT)).toContain(runId);

      const removed = await unassignConsultant(runId, CONSULTANT.id).expect(200);
      expect(removed.body.consultants).toEqual([{ userId: SECOND_CONSULTANT.id, email: SECOND_CONSULTANT.email }]);
      await unassignConsultant(runId, CONSULTANT.id).expect(200);
      expect(await consultantRuns(CONSULTANT)).not.toContain(runId);
      expect(await consultantRuns(SECOND_CONSULTANT)).toContain(runId);
    });

    it('a responder of the workflow assigns and removes; a member outside the rule and a consultant are refused', async () => {
      await saveSettings({ workflowResponders: { x: { roles: ['product'] } } }).expect(200);
      const runId = await reviewRun();
      for (const user of [MEMBER, CONSULTANT]) {
        await assignConsultant(runId, CONSULTANT.id, user).expect(403);
        await unassignConsultant(runId, CONSULTANT.id, user).expect(403);
        await api().get(`${runsBase()}/${runId}/consultants`).set('Authorization', human(user)).expect(403);
      }
      expect(await prisma.accessBinding.count({ where: { resourceType: 'agent_run', resourceId: runId } })).toBe(0);

      await assignConsultant(runId, CONSULTANT.id, PRODUCT).expect(200);
      expect(await consultantRuns(CONSULTANT)).toContain(runId);
      const removed = await unassignConsultant(runId, CONSULTANT.id, PRODUCT).expect(200);
      expect(removed.body.consultants).toEqual([]);
    });

    it('refuses a member whose role is not consultant, a user of no member, and a run on repositories', async () => {
      const runId = await reviewRun();

      const notConsultant = await assignConsultant(runId, MEMBER.id).expect(400);
      expect(notConsultant.body.code).toBe('NOT_A_CONSULTANT');
      const admin = await assignConsultant(runId, ADMIN.id).expect(400);
      expect(admin.body.code).toBe('NOT_A_CONSULTANT');
      const stranger = await assignConsultant(runId, `${RUN}-stranger`).expect(404);
      expect(stranger.body.code).toBe('MEMBER_NOT_FOUND');

      const { body: onRepositories } = await start({ workflow: 'default' }).expect(201);
      const refused = await assignConsultant(onRepositories.id, CONSULTANT.id).expect(409);
      expect(refused.body.code).toBe('RUN_USES_REPOSITORIES');
      expect((await detail(onRepositories.id)).consultants).toEqual([]);
      expect(
        await prisma.accessBinding.count({
          where: { resourceType: 'agent_run', resourceId: { in: [runId, onRepositories.id] } },
        }),
      ).toBe(0);
    });

    it('a role change away from consultant drops its runs: made consultant again, it sees none and is not listed', async () => {
      const runId = await reviewRun();
      await assignConsultant(runId, CHANGING.id).expect(200);
      expect(await consultantRuns(CHANGING)).toContain(runId);
      const members = app.get(ControlPlaneService);

      await members.updateMemberRole(workspaceId, CHANGING.id, 'member');
      expect(await prisma.accessBinding.count({ where: { userId: CHANGING.id, resourceType: 'agent_run' } })).toBe(0);
      expect((await detail(runId)).consultants).toEqual([]);
      await members.updateMemberRole(workspaceId, CHANGING.id, 'consultant');

      expect(await consultantRuns(CHANGING)).not.toContain(runId);
      await api()
        .get(`/api/v1/workspaces/${workspaceId}/consultant-runs/${runId}/questions`)
        .set('Authorization', human(CHANGING))
        .expect(404);
      expect((await detail(runId)).consultants).toEqual([]);
    });

    it('a consultant unassigned through the route can neither read the run nor save in it', async () => {
      const runId = await reviewRun();
      const { requestId } = await prisma.cloudAgentRunQuestion.create({
        data: {
          workspaceId,
          runId,
          kind: 'clarification',
          phase: 'questions',
          state: 'open',
          questions: [
            {
              question: 'Which layout applies? [consultant]',
              header: 'Layout',
              options: [
                { label: 'Compact', description: 'One line per item' },
                { label: 'Detailed', description: 'One section per item' },
              ],
              multiSelect: false,
              audience: 'consultant',
            },
          ],
          askedAt: now,
        },
      });
      await assignConsultant(runId, CONSULTANT.id).expect(200);
      const consultantBase = `/api/v1/workspaces/${workspaceId}/consultant-runs`;
      const missing = await api()
        .get(`${consultantBase}/00000000-0000-4000-8000-000000000000/questions`)
        .set('Authorization', human(CONSULTANT))
        .expect(404);

      await unassignConsultant(runId, CONSULTANT.id).expect(200);

      const read = await api()
        .get(`${consultantBase}/${runId}/questions`)
        .set('Authorization', human(CONSULTANT))
        .expect(404);
      const saved = await api()
        .put(`${consultantBase}/${runId}/questions/${requestId}/answers/0`)
        .set('Authorization', human(CONSULTANT))
        .send({ labels: ['Compact'], final: true })
        .expect(404);
      expect(read.body).toEqual(missing.body);
      expect(saved.body).toEqual(missing.body);
      expect((await prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { requestId } })).answers).toBeNull();
    });

    it("refuses another workspace's run and another workspace's consultant", async () => {
      const runId = await reviewRun();
      const other = await prisma.workspace.create({ data: { name: `carw-other-${RUN}`, slug: `carw-other-${RUN}` } });
      try {
        const outsider = { id: `${RUN}-outside-consultant`, email: 'outside-consultant@example.com' };
        await seedMembers(prisma, [
          { workspaceId: other.id, userId: outsider.id, email: outsider.email, role: 'consultant' },
        ]);
        const foreignRun = await prisma.cloudAgentRun.create({
          data: {
            ...(await prisma.cloudAgentRun.findUniqueOrThrow({
              where: { id: runId },
              select: {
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
            workspaceId: other.id,
            jiraIssueId: `${RUN}-foreign`,
            issueKey: 'ACME-1',
            runOrdinal: 1,
            branch: 'coredoc/ACME-1',
            workflowShape: X as never,
            sessionIds: {},
          },
        });

        const member = await assignConsultant(runId, outsider.id).expect(404);
        expect(member.body.code).toBe('MEMBER_NOT_FOUND');
        const run = await assignConsultant(foreignRun.id, CONSULTANT.id).expect(404);
        expect(run.body.code).toBe('RUN_NOT_FOUND');
        await unassignConsultant(foreignRun.id, CONSULTANT.id).expect(404);
        await api().get(`${runsBase()}/${foreignRun.id}/consultants`).set('Authorization', human(ADMIN)).expect(404);
      } finally {
        await prisma.workspace.delete({ where: { id: other.id } });
      }
    });
  });

  describe('the name a run is shown under', () => {
    const row = (runId: string) => prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: runId } });

    it('a start keeps a trimmed title, a blank or missing one is null, and the list and detail show it', async () => {
      const { body: titled } = await start({ workflow: 'x', displayTitle: '  Acme report review  ' }).expect(201);
      const { body: blank } = await start({ workflow: 'x', displayTitle: '   ' }).expect(201);
      const { body: none } = await start({ workflow: 'x' }).expect(201);

      expect(titled.displayTitle).toBe('Acme report review');
      expect((await row(titled.id)).displayTitle).toBe('Acme report review');
      expect((await row(blank.id)).displayTitle).toBeNull();
      expect((await detail(none.id)).displayTitle).toBeNull();
      const list = await api().get(`${runsBase()}?limit=100`).set('Authorization', human(MEMBER)).expect(200);
      expect(list.body.runs.find((run: { id: string }) => run.id === titled.id).displayTitle).toBe(
        'Acme report review',
      );
    });

    it.each([
      { name: 'longer than 255 characters', displayTitle: 'A'.repeat(256) },
      { name: 'not a string', displayTitle: 42 },
    ])('refuses a start whose title is $name, creating no run', async ({ displayTitle }) => {
      const before = await prisma.cloudAgentRun.count({ where: { workspaceId } });
      const refused = await start({ workflow: 'x', displayTitle }).expect(400);
      expect(refused.body.message).toEqual(expect.stringContaining('displayTitle'));
      expect(await prisma.cloudAgentRun.count({ where: { workspaceId } })).toBe(before);
    });

    it('accepts a title of exactly 255 characters', async () => {
      const { body: run } = await start({ workflow: 'x', displayTitle: 'A'.repeat(255) }).expect(201);
      expect((await row(run.id)).displayTitle).toHaveLength(255);
    });

    it('a re-run copies the title; a continued run keeps it', async () => {
      const runId = await failedRun('x');
      await rename(runId, { displayTitle: 'Acme report review' }).expect(200);

      await act(runId, 'continue', MEMBER, { text: 'Again.' }).expect(200);
      expect((await detail(runId)).displayTitle).toBe('Acme report review');
      await act(runId, 'cancel').expect(200);
      const rerun = await act(runId, 'rerun').expect(201);
      expect(rerun.body.displayTitle).toBe('Acme report review');
    });

    it.each([
      ['a NUL character', 'Report\u0000layout'],
      ['a line break', 'Report\nlayout'],
      ['an escape character', 'Report\u001blayout'],
    ])('refuses a title with %s on start and on rename', async (_name, displayTitle) => {
      const before = await prisma.cloudAgentRun.count({ where: { workspaceId } });
      const started = await start({ workflow: 'x', displayTitle }).expect(400);
      expect(started.body.message).toEqual(expect.stringContaining('control characters'));
      expect(await prisma.cloudAgentRun.count({ where: { workspaceId } })).toBe(before);

      const { body: run } = await start({ workflow: 'x', displayTitle: 'Report layout' }).expect(201);
      await rename(run.id, { displayTitle }).expect(400);
      expect((await row(run.id)).displayTitle).toBe('Report layout');
    });

    it('a rename leaves the time the run last changed as it was', async () => {
      const { body: run } = await start({ workflow: 'x' }).expect(201);
      const before = (await row(run.id)).updatedAt;

      await rename(run.id, { displayTitle: 'Report layout' }).expect(200);

      const after = await row(run.id);
      expect(after.displayTitle).toBe('Report layout');
      expect(after.updatedAt).toEqual(before);
    });

    it('an admin or owner renames and clears it in any state; a member and a consultant are refused', async () => {
      const { body: run } = await start({ workflow: 'x' }).expect(201);

      const renamed = await rename(run.id, { displayTitle: '  Report layout ' }).expect(200);
      expect(renamed.body.displayTitle).toBe('Report layout');
      await act(run.id, 'cancel').expect(200);
      await rename(run.id, { displayTitle: 'Export schedule' }, OWNER).expect(200);
      expect((await row(run.id)).displayTitle).toBe('Export schedule');

      for (const user of [MEMBER, CONSULTANT]) {
        await rename(run.id, { displayTitle: 'Other' }, user).expect(403);
      }
      for (const body of [{}, { displayTitle: 'A'.repeat(256) }, { displayTitle: 'Ok', extra: true }]) {
        await rename(run.id, body).expect(400);
      }
      expect((await row(run.id)).displayTitle).toBe('Export schedule');

      expect((await rename(run.id, { displayTitle: '' }).expect(200)).body.displayTitle).toBeNull();
      await rename(run.id, { displayTitle: 'Again' }).expect(200);
      expect((await rename(run.id, { displayTitle: null }).expect(200)).body.displayTitle).toBeNull();
      await rename('00000000-0000-4000-8000-000000000000', { displayTitle: 'Missing' }).expect(404);
    });
  });

  it('keeps what one runner process read of a key when others report at the same moment', async () => {
    const token = await prisma.serviceToken.create({
      data: {
        workspaceId,
        name: `keys-${randomBytes(4).toString('hex')}`,
        tokenHash: randomBytes(32).toString('hex'),
        permissions: [],
        createdBy: 'test',
      },
    });
    const key = { label: 'alpha', active: true, exhaustedUntil: null, fiveHour: null, sevenDay: null, checkedAt: null };
    const read = {
      ...key,
      exhaustedUntil: new Date(Date.now() + 3_600_000).toISOString(),
      fiveHour: { utilization: 100, resetsAt: null },
      checkedAt: new Date().toISOString(),
    };
    // One process that read the key, among processes that have just started; the row does not exist yet.
    await Promise.all(
      [key, key, key, read, key, key, key].map((status) =>
        recordRunnerSeen(
          app.get(PrismaService),
          { workspaceId, tokenId: token.id },
          RunnerSeenAction.Claim,
          { protocolVersion: 1, versions: { runner: '0.0.1-test', subscriptionKeys: [status] }, refusedReason: null },
          new Date(),
        ),
      ),
    );
    const seen = await prisma.agentRunnerSeen.findUniqueOrThrow({ where: { serviceTokenId: token.id } });
    expect((seen.versions as { subscriptionKeys: unknown[] }).subscriptionKeys).toEqual([
      { ...read, limitSeenAt: read.checkedAt },
    ]);
  });
});
