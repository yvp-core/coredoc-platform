import { seedMembers } from '../../database/seed-members.test-support.js';
import '../../config/load-env.js';
import { createHash, randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DeliveryKind,
  MAX_STATE_ARCHIVE_BYTES,
  PhaseGate,
  type ProposeScopeRequest,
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
import { PrismaClient } from '../../generated/prisma/client.js';
import { JIRA_CLIENT_FACTORY } from '../delivery/jira-importer.service.js';
import { graphRepoHashOf } from '../repos/repo-intent-identity.js';
import { TokensController } from '../tokens/tokens.controller.js';
import { TokensService } from '../tokens/tokens.service.js';
import { CLOUD_AGENT_RUN_ARCHIVE_STORE } from './cloud-agent-run-archive.store.js';
import { CloudAgentRunnerController } from './cloud-agent-runner.controller.js';
import { CloudAgentRunsController } from './cloud-agent-runs.controller.js';
import { CLOUD_AGENT_RUNS_CLOCK, cloudAgentRunsCoreProviders } from './cloud-agent-runs.module.js';
import {
  advertiseWorkflows,
  advertising,
  DEFAULT_WORKFLOW,
  FakeGithubPulls,
  FakeJira,
  InMemoryArchiveStore,
  paragraphDoc,
  setAgentRunsEnabled,
} from './cloud-agent-runs.test-support.js';
import { GITHUB_CLIENT_FACTORY } from '../delivery/github-importer.service.js';

const TEST_DATABASE_URL = process.env.CLOUD_AGENT_RUNS_TEST_DATABASE_URL ?? '';
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const ADMIN = { id: `${RUN}-admin`, email: 'admin@example.com' };
const MEMBER = { id: `${RUN}-member`, email: 'member@example.com' };
const OUTSIDER = { id: `${RUN}-outsider`, email: 'outsider@example.com' };
const PLAN: WorkflowShape = {
  id: 'plan',
  title: 'Epic plan',
  repositories: RepositoryMode.Write,
  delivery: DeliveryKind.None,
  tools: { jira: [], google: [], intent: [] },
  phases: [{ id: 'plan', gate: PhaseGate.Acceptance }],
};
const VERSIONS = advertising({ runner: '0.0.1-test', sdk: '0.3.285' }, [DEFAULT_WORKFLOW, PLAN]);

const proposal = (overrides: Partial<ProposeScopeRequest> = {}): ProposeScopeRequest => ({
  title: 'Order exports',
  summary: 'Adds CSV exports to the orders service.',
  specMarkdown: '# Spec\n\nExport orders as CSV.\n\n![diagram](https://example.com/x.png)',
  repositories: [{ key: 'orders-api', reason: 'Owns the order records', changes: 'New export endpoint' }],
  risks: ['Large exports may time out'],
  assumptions: ['Exports are CSV only'],
  ...overrides,
});

describe.skipIf(!TEST_DATABASE_URL)('cloud agent runs: scope phase (PostgreSQL integration)', () => {
  let prisma: PrismaClient;
  let pool: ReturnType<typeof buildPrismaAdapter>;
  let previousDatabaseUrl: string | undefined;
  let previousEncryptionKey: string | undefined;
  let app: INestApplication;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let githubConnectorId: string;
  let runnerToken: string;
  let otherRunnerToken: string;
  let issueSeed = 0;
  const jira = new FakeJira();
  const githubApi = new FakeGithubPulls();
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
      data: { name: `cars-${RUN}`, slug: `cars-${RUN}`, deliveryEnabled: true },
    });
    workspaceId = workspace.id;
    await seedMembers(prisma, [
      { workspaceId, userId: ADMIN.id, email: ADMIN.email, role: 'admin' },
      { workspaceId, userId: MEMBER.id, email: MEMBER.email, role: 'member' },
    ]);
    const other = await prisma.workspace.create({ data: { name: `cars-other-${RUN}`, slug: `cars-other-${RUN}` } });
    otherWorkspaceId = other.id;
    await seedMembers(prisma, [
      { workspaceId: otherWorkspaceId, userId: ADMIN.id, email: ADMIN.email, role: 'admin' },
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
    const github = await prisma.deliveryConnector.create({
      data: {
        workspaceId,
        provider: 'github',
        displayName: 'GitHub',
        credentialsEncrypted: encrypt('ghp_read_only'),
        config: { repos: [] },
      },
    });
    githubConnectorId = github.id;
    await prisma.workspaceRepo.createMany({
      data: [
        { key: 'orders-api', remote: 'github.com/example-org/orders-api' },
        { key: 'billing-api', remote: 'github.com/example-org/billing-api' },
        { key: 'legacy-tool', remote: null },
      ].map(({ key, remote }) => ({
        workspaceId,
        repoKey: graphRepoHashOf(key),
        repoName: key,
        intentRepoKey: key,
        normalizedGitRemote: remote,
      })),
    });

    const users = new Map([ADMIN, MEMBER, OUTSIDER].map((user) => [user.id, user]));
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
        { provide: GITHUB_CLIENT_FACTORY, useValue: () => githubApi.client() },
        { provide: CLOUD_AGENT_RUN_ARCHIVE_STORE, useValue: archives },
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
    (app as NestExpressApplication).useBodyParser('raw', {
      limit: MAX_STATE_ARCHIVE_BYTES + 1024 * 1024,
      type: 'application/octet-stream',
    });
    app.setGlobalPrefix('api/v1');
    await app.init();
    await app.listen(0, '127.0.0.1');

    // Scenarios leave runs open; the concurrency queue has its own suite.
    await setAgentRunsEnabled(prisma, workspaceId);
    await advertiseWorkflows(prisma, workspaceId, [DEFAULT_WORKFLOW, PLAN]);
    await api()
      .put(`${runsBase()}/settings`)
      .set('Authorization', human(ADMIN))
      .send({ takeOverOwnership: true, maxStartedRuns: 50 })
      .expect(200);
    const minted = await api()
      .post(`/api/v1/workspaces/${workspaceId}/tokens`)
      .set('Authorization', human(ADMIN))
      .send({ name: 'scope-runner', scope: 'agent-runner' })
      .expect(201);
    runnerToken = minted.body.token as string;
    const otherMinted = await api()
      .post(`/api/v1/workspaces/${otherWorkspaceId}/tokens`)
      .set('Authorization', human(OUTSIDER))
      .send({ name: 'other-runner', scope: 'agent-runner' })
      .expect(201);
    otherRunnerToken = otherMinted.body.token as string;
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
    // Every scenario starts with nothing claimable.
    await prisma.cloudAgentRunTurn.updateMany({
      where: { workspaceId, state: { in: ['queued', 'claimed'] } },
      data: { state: 'abandoned' },
    });
  });

  const api = () => request(app.getHttpServer());
  const human = (user: { id: string }) => `Bearer jwt:${user.id}`;
  const runsBase = () => `/api/v1/workspaces/${workspaceId}/cloud-agent-runs`;
  const runnerBase = () => `/api/v1/workspaces/${workspaceId}/agent-runner`;

  function newIssue(
    description = 'Customers need order exports.',
    extra: Partial<Parameters<FakeJira['add']>[0]> = {},
  ) {
    issueSeed += 1;
    return jira.add({
      key: `PROJ-${issueSeed}`,
      summary: `Export orders ${issueSeed}`,
      project: 'PROJ',
      labels: ['coredoc-agent'],
      description: paragraphDoc(description),
      ...extra,
    });
  }

  async function startRun(body: Record<string, unknown> = {}) {
    const issue = newIssue();
    const res = await api()
      .post(runsBase())
      .set('Authorization', human(MEMBER))
      .send({ workflow: 'default', issueKey: issue.key, ...body })
      .expect(201);
    return res.body as { id: string; issueKey: string };
  }

  function claim() {
    return api()
      .post(`${runnerBase()}/claim`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .send({ protocolVersion: RUNNER_PROTOCOL_VERSION, versions: VERSIONS });
  }

  function turnCall(turn: { id: string; lease: string }, path: string, body: unknown) {
    return api()
      .post(`${runnerBase()}/turns/${turn.id}/${path}`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .set(RUNNER_LEASE_HEADER, turn.lease)
      .send(body as object);
  }

  async function claimTurn() {
    const res = await claim().expect(200);
    return { id: res.body.turn.id as string, lease: res.body.lease.token as string, body: res.body };
  }

  const complete = (turn: { id: string; lease: string }, outcome: unknown = { kind: 'ended' }) =>
    turnCall(turn, 'complete', { outcome, spend: { costUsd: 0.5, sdkTurns: 4 }, versions: VERSIONS });

  const detail = async (runId: string) =>
    (await api().get(`${runsBase()}/${runId}`).set('Authorization', human(MEMBER)).expect(200)).body;

  it('a scope turn carries the PRD read from Jira, the seeds and a per-turn MCP token that ends with the turn', async () => {
    const run = await startRun();
    await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { seeds: ['billing-api'] } });

    const turn = await claimTurn();
    expect(turn.body.prd.markdown).toContain(`# ${run.issueKey}: Export orders`);
    expect(turn.body.prd.markdown).toContain(`https://example.atlassian.net/browse/${run.issueKey}`);
    expect(turn.body.prd.markdown).toContain('Customers need order exports.');
    expect(turn.body.run).toMatchObject({ seeds: ['billing-api'], priorSessionSpendUsd: 0 });
    expect(turn.body.hasStateArchive).toBe(false);
    expect(turn.body.mcp.path).toBe(`/api/v1/workspaces/${workspaceId}/mcp`);
    expect(turn.body.branchScan).toEqual({
      epicKey: null,
      maxReads: expect.any(Number),
      repositories: [
        { key: 'billing-api', cloneUrl: 'https://github.com/example-org/billing-api.git' },
        { key: 'orders-api', cloneUrl: 'https://github.com/example-org/orders-api.git' },
      ],
      siblings: [],
    });

    const tokenRow = await prisma.serviceToken.findFirst({ where: { owningTurnId: turn.id } });
    expect(tokenRow).toMatchObject({
      permissions: ['intent:read', 'jira:read'],
      createdBy: MEMBER.id,
      tokenEncrypted: null,
    });
    // MCP-only: the per-turn token is refused on REST.
    await api().get(runsBase()).set('Authorization', `Bearer ${turn.body.mcp.token}`).expect(403);

    await complete(turn).expect(200);
    expect(await prisma.serviceToken.count({ where: { owningTurnId: turn.id } })).toBe(0);
  });

  it('an epic’s PRD carries its child issues in configured projects only', async () => {
    const epic = newIssue('Shared decisions for exports.', { issueType: 'Epic' });
    jira.add({
      key: 'PROJ-900',
      summary: 'Request an export',
      project: 'PROJ',
      parent: epic.key,
      description: paragraphDoc('Child story text.'),
    });
    jira.add({
      key: 'OTHER-1',
      summary: 'Elsewhere',
      project: 'OTHER',
      parent: epic.key,
      description: paragraphDoc('Foreign text.'),
    });
    await api()
      .post(runsBase())
      .set('Authorization', human(MEMBER))
      .send({ workflow: 'default', issueKey: epic.key })
      .expect(201);

    const turn = await claimTurn();
    expect(turn.body.prd.markdown).toContain('### PROJ-900: Request an export');
    expect(turn.body.prd.markdown).toContain('Child story text.');
    expect(turn.body.prd.markdown).not.toContain('Foreign text.');
    expect(turn.body.branchScan.epicKey).toBe(epic.key);
  });

  it('a story under an epic is scanned for branches named after the epic', async () => {
    const epic = newIssue('Shared decisions for exports.', { issueType: 'Epic' });
    const story = newIssue('Export the invoices.', { parent: epic.key });
    await api()
      .post(runsBase())
      .set('Authorization', human(MEMBER))
      .send({ workflow: 'default', issueKey: story.key })
      .expect(201);
    const turn = await claimTurn();
    expect(turn.body.branchScan.epicKey).toBe(epic.key);
  });

  it('a sub-task of a story under an epic is scanned for branches named after that epic', async () => {
    const epic = newIssue('Shared decisions for exports.', { issueType: 'Epic' });
    const story = newIssue('Export the invoices.', { parent: epic.key });
    const subTask = newIssue('Export the invoices: backend.', { issueType: 'Sub-task', parent: story.key });
    await api()
      .post(runsBase())
      .set('Authorization', human(MEMBER))
      .send({ workflow: 'default', issueKey: subTask.key })
      .expect(201);
    const turn = await claimTurn();
    expect(turn.body.branchScan.epicKey).toBe(epic.key);
  });

  it('a proposal’s base branches must be valid and exist; an accepted one reaches the implement turn', async () => {
    githubApi.branches.add('example-org/orders-api:feat/PROJ-1-exports');
    const run = await startRun();
    const turn = await claimTurn();
    const withBase = (baseBranch: string) =>
      proposal({
        repositories: [{ key: 'orders-api', reason: 'Builds on the unmerged engine', changes: 'Export', baseBranch }],
      });

    for (const [baseBranch, error] of [
      ['feat/missing', /orders-api.*feat\/missing/],
      ['--upload-pack=x', /orders-api.*not a valid branch name/],
      ['a..b', /orders-api.*does not exist/],
      [run.branch, /orders-api.*this run's own branch/],
    ] as const) {
      const refused = await turnCall(turn, 'propose-scope', withBase(baseBranch)).expect(200);
      expect(refused.body.accepted).toBe(false);
      expect(refused.body.errors.join('\n')).toMatch(error);
    }
    const accepted = await turnCall(turn, 'propose-scope', withBase('feat/PROJ-1-exports')).expect(200);
    expect(accepted.body.accepted).toBe(true);
    await complete(turn).expect(200);

    const spec = (await api().get(`${runsBase()}/${run.id}`).set('Authorization', human(MEMBER)).expect(200)).body
      .latestSpec;
    expect(spec.repositories).toEqual([
      expect.objectContaining({ key: 'orders-api', baseBranch: 'feat/PROJ-1-exports' }),
    ]);
    await api().post(`${runsBase()}/${run.id}/specs/1/accept`).set('Authorization', human(MEMBER)).expect(200);
    const implement = await claimTurn();
    expect(implement.body.repositories).toEqual([
      expect.objectContaining({ key: 'orders-api', baseBranch: 'feat/PROJ-1-exports' }),
    ]);
  });

  it('a manual start for a missing, forbidden or out-of-project issue is refused', async () => {
    jira.add({ key: 'OTHER-7', summary: 'Elsewhere', project: 'OTHER' });
    jira.add({ key: 'PROJ-403', summary: 'Hidden', project: 'PROJ' });
    jira.forbidden.add('PROJ-403');
    for (const issueKey of ['OTHER-7', 'PROJ-404404', 'PROJ-403']) {
      const res = await api()
        .post(runsBase())
        .set('Authorization', human(MEMBER))
        .send({ workflow: 'default', issueKey })
        .expect(400);
      expect(res.body.code).toBe('ISSUE_NOT_READABLE');
    }
  });

  it('a manual start while Jira keeps failing is refused as unavailable, and creates no run', async () => {
    const issue = jira.add({ key: 'PROJ-503', summary: 'Flaky', project: 'PROJ' });
    jira.rateLimitedReads = 10;
    const res = await api()
      .post(runsBase())
      .set('Authorization', human(MEMBER))
      .send({ workflow: 'default', issueKey: issue.key })
      .expect(503);
    jira.rateLimitedReads = 0;
    expect(res.body.code).toBe('JIRA_UNAVAILABLE');
    expect(await prisma.cloudAgentRun.count({ where: { workspaceId, issueKey: issue.key } })).toBe(0);
  });

  it('an issue that left the configured projects fails the run at claim instead of handing out the turn', async () => {
    const run = await startRun();
    jira.issues.get(run.issueKey)!.project = 'OTHER';

    await claim().expect(204);
    expect(await detail(run.id)).toMatchObject({ status: 'failed', failureCode: 'issue_not_readable' });
  });

  it('rate-limited Jira reads are retried in process before the turn is handed out', async () => {
    await startRun();
    jira.rateLimitedReads = 2;
    const turn = await claimTurn();
    expect(turn.body.prd.markdown).toContain('Customers need order exports.');
  });

  it('propose_scope errors go back to the agent; a valid proposal is published as proposed at completion', async () => {
    const run = await startRun();
    await prisma.cloudAgentRun.update({ where: { id: run.id }, data: { seeds: ['billing-api'] } });
    const turn = await claimTurn();

    const invalid = await turnCall(
      turn,
      'propose-scope',
      proposal({
        repositories: [
          { key: 'legacy-tool', reason: 'Old exporter', changes: 'Remove' },
          { key: 'nope-api', reason: 'Unknown', changes: 'None' },
        ],
      }),
    ).expect(200);
    expect(invalid.body.accepted).toBe(false);
    expect(invalid.body.errors.join('\n')).toMatch(/legacy-tool/);
    expect(invalid.body.errors.join('\n')).toMatch(/nope-api/);
    expect(invalid.body.errors.join('\n')).toMatch(/billing-api/);

    const empty = await turnCall(turn, 'propose-scope', proposal({ repositories: [] })).expect(200);
    expect(empty.body.errors.join('\n')).toMatch(/at least one repository/i);

    const valid = await turnCall(
      turn,
      'propose-scope',
      proposal({ droppedSeeds: [{ key: 'billing-api', reason: 'Billing is not affected' }] }),
    ).expect(200);
    expect(valid.body).toEqual({ accepted: true, version: 1, stop: false });

    // A draft is not visible before the turn completes.
    const specsBefore = await api()
      .get(`${runsBase()}/${run.id}/specs`)
      .set('Authorization', human(MEMBER))
      .expect(200);
    expect(specsBefore.body.versions).toEqual([]);

    await complete(turn).expect(200);
    const after = await detail(run.id);
    expect(after).toMatchObject({
      status: 'awaiting_scope_acceptance',
      latestSpec: {
        version: 1,
        status: 'proposed',
        title: 'Order exports',
        repositories: [{ key: 'orders-api', reason: 'Owns the order records', eligible: true, mergeOrder: 0 }],
        droppedSeeds: [{ key: 'billing-api', reason: 'Billing is not affected' }],
      },
    });
  });

  it('a proposal that changes no repository lists none, and accepting it ends the run without an implement phase', async () => {
    const run = await startRun();
    const turn = await claimTurn();

    const both = await turnCall(turn, 'propose-scope', proposal({ noCodeChange: true })).expect(200);
    expect(both.body.errors.join('\n')).toMatch(/list no repositories/);

    await turnCall(turn, 'propose-scope', proposal({ noCodeChange: true, repositories: [] })).expect(200);
    await complete(turn).expect(200);
    expect(await detail(run.id)).toMatchObject({
      status: 'awaiting_scope_acceptance',
      latestSpec: { version: 1, status: 'proposed', repositories: [] },
    });

    await api().post(`${runsBase()}/${run.id}/specs/1/accept`).set('Authorization', human(MEMBER)).expect(200);
    const accepted = await detail(run.id);
    expect(accepted).toMatchObject({ status: 'delivering', latestSpec: { version: 1, status: 'accepted' } });
    expect(await prisma.cloudAgentRunTurn.count({ where: { runId: run.id, state: 'queued' } })).toBe(0);
  });

  it('change requests resume the scope session; a stale version is refused; accepting starts implementation', async () => {
    const run = await startRun();
    const first = await claimTurn();
    await turnCall(first, 'propose-scope', proposal()).expect(200);
    await complete(first).expect(200);

    await api()
      .post(`${runsBase()}/${run.id}/specs/1/request-changes`)
      .set('Authorization', human(MEMBER))
      .send({ text: 'Also cover billing exports.' })
      .expect(200);
    expect((await detail(run.id)).status).toBe('running');

    const second = await claimTurn();
    expect(second.body.turn.inputText).toContain('Also cover billing exports.');
    expect(second.body.run.sessionId).toBe(first.body.run.sessionId);
    expect(second.body.run.priorSessionSpendUsd).toBe(0.5);
    await turnCall(
      second,
      'propose-scope',
      proposal({
        repositories: [
          { key: 'orders-api', reason: 'Owns orders', changes: 'Export endpoint' },
          { key: 'billing-api', reason: 'Owns invoices', changes: 'Export endpoint' },
        ],
        mergeOrder: ['billing-api', 'orders-api'],
      }),
    ).expect(200);
    await complete(second).expect(200);

    const stale = await api()
      .post(`${runsBase()}/${run.id}/specs/1/accept`)
      .set('Authorization', human(MEMBER))
      .expect(409);
    expect(stale.body.code).toBe('SPEC_VERSION_STALE');

    const specs = await api().get(`${runsBase()}/${run.id}/specs`).set('Authorization', human(MEMBER)).expect(200);
    expect(specs.body.versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([
      [1, 'changes_requested'],
      [2, 'proposed'],
    ]);
    expect(specs.body.versions[0].reviewText).toBe('Also cover billing exports.');

    await api().post(`${runsBase()}/${run.id}/specs/2/accept`).set('Authorization', human(MEMBER)).expect(200);
    const accepted = await detail(run.id);
    expect(accepted).toMatchObject({
      status: 'running',
      phase: 'implement',
      latestSpec: { version: 2, status: 'accepted', reviewedBy: MEMBER.id },
      currentTurn: { kind: 'implement', state: 'queued' },
    });
    expect(accepted.repositories.map((r: { key: string; mergeOrder: number }) => [r.key, r.mergeOrder])).toEqual([
      ['billing-api', 0],
      ['orders-api', 1],
    ]);

    const implement = await claimTurn();
    expect(implement.body.run.sessionId).not.toBe(first.body.run.sessionId);
    expect(implement.body.prd.markdown).toMatch(/^# PROJ-/);
    const implementToken = await prisma.serviceToken.findFirst({ where: { owningTurnId: implement.id } });
    expect(implementToken?.permissions.sort()).toEqual(['intent:propose', 'intent:read', 'jira:read']);
  });

  it('a reviewer’s edit supersedes the proposal and is accepted as their version; implementation gets their text', async () => {
    const run = await startRun();
    const first = await claimTurn();
    await turnCall(first, 'propose-scope', proposal()).expect(200);
    await complete(first).expect(200);
    const revise = (version: number, markdown: string, user = MEMBER) =>
      api()
        .post(`${runsBase()}/${run.id}/specs/${version}/revise`)
        .set('Authorization', human(user))
        .send({ markdown });
    const edited = '# Spec\n\nExport orders as CSV, newest first.';

    // Only the line endings differ: that is an acceptance, not an edit.
    const unchanged = await revise(1, proposal().specMarkdown.replaceAll('\n', '\r\n')).expect(409);
    expect(unchanged.body.code).toBe('SPEC_UNCHANGED');
    expect((await revise(2, edited).expect(409)).body.code).toBe('SPEC_VERSION_STALE');
    await revise(1, edited, OUTSIDER).expect(403);
    expect((await detail(run.id)).latestSpec).toMatchObject({ version: 1, status: 'proposed' });

    const accepted = (await revise(1, edited).expect(200)).body;
    expect(accepted).toMatchObject({
      status: 'running',
      phase: 'implement',
      latestSpec: { version: 2, status: 'accepted', markdown: edited },
      currentTurn: { kind: 'implement', state: 'queued' },
    });
    expect(accepted.repositories.map((r: { key: string }) => r.key)).toEqual(['orders-api']);
    const specs = await api().get(`${runsBase()}/${run.id}/specs`).set('Authorization', human(MEMBER)).expect(200);
    const [agents, persons] = specs.body.versions;
    expect(agents).toMatchObject({
      version: 1,
      status: 'superseded',
      markdown: proposal().specMarkdown,
      reviewedBy: MEMBER.id,
      authoredBy: null,
    });
    expect(persons).toMatchObject({
      version: 2,
      status: 'accepted',
      reviewedBy: MEMBER.id,
      authoredBy: MEMBER.email,
      title: agents.title,
      summary: agents.summary,
      repositories: agents.repositories,
      risks: agents.risks,
    });
    const events = await prisma.cloudAgentRunEvent.findMany({
      where: { runId: run.id, type: 'run_event', payload: { path: ['code'], equals: 'scope_accepted' } },
    });
    expect(events.map((event) => event.payload)).toEqual([
      { code: 'scope_accepted', text: 'Scope version 2 written by a reviewer from version 1 and accepted', version: 2 },
    ]);

    const implement = await claimTurn();
    expect(implement.body.acceptedSpec).toMatchObject({
      version: 2,
      markdown: edited,
      acceptedBy: MEMBER.email,
      digest: createHash('sha256').update(edited).digest('hex'),
    });
    // The edit is the reviewer's acceptance: a second one finds nothing to review.
    expect((await revise(2, '# Again').expect(409)).body.code).toBe('SPEC_VERSION_STALE');
  });

  describe('automatic acceptance', () => {
    it('accepts at completion when every repository is eligible and no candidate is open', async () => {
      const run = await startRun({ scopeAcceptancePolicy: 'automatic' });
      const turn = await claimTurn();
      await turnCall(turn, 'propose-scope', proposal()).expect(200);
      await complete(turn).expect(200);
      expect(await detail(run.id)).toMatchObject({
        status: 'running',
        latestSpec: { status: 'accepted', autoAccepted: true, reviewedBy: null },
      });
    });

    it('waits for a person while a candidate for the PRD is open', async () => {
      const run = await startRun({ scopeAcceptancePolicy: 'automatic' });
      const turn = await claimTurn();
      await turnCall(
        turn,
        'propose-scope',
        proposal({ candidates: [{ question: 'Should exports include refunds?', blocks: 'The export columns' }] }),
      ).expect(200);
      await complete(turn).expect(200);
      expect(await detail(run.id)).toMatchObject({
        status: 'awaiting_scope_acceptance',
        latestSpec: { status: 'proposed', candidates: [{ question: 'Should exports include refunds?' }] },
      });
    });

    it('waits for a person when a repository stopped being eligible before completion', async () => {
      const run = await startRun({ scopeAcceptancePolicy: 'automatic' });
      const turn = await claimTurn();
      await turnCall(turn, 'propose-scope', proposal()).expect(200);
      await prisma.deliveryConnector.update({ where: { id: githubConnectorId }, data: { status: 'paused' } });
      try {
        await complete(turn).expect(200);
      } finally {
        await prisma.deliveryConnector.update({ where: { id: githubConnectorId }, data: { status: 'active' } });
      }
      expect(await detail(run.id)).toMatchObject({
        status: 'awaiting_scope_acceptance',
        latestSpec: { repositories: [{ key: 'orders-api', eligible: false }] },
      });
    });
  });

  describe('workspace isolation', () => {
    async function proposedRun() {
      const run = await startRun();
      const turn = await claimTurn();
      await turnCall(turn, 'propose-scope', proposal()).expect(200);
      await complete(turn).expect(200);
      return run;
    }

    it('a member of another workspace cannot read, accept or send back a run through that workspace', async () => {
      const run = await proposedRun();
      const foreign = `/api/v1/workspaces/${otherWorkspaceId}/cloud-agent-runs/${run.id}`;

      for (const user of [ADMIN, OUTSIDER]) {
        await api().get(foreign).set('Authorization', human(user)).expect(404);
        await api().get(`${foreign}/specs`).set('Authorization', human(user)).expect(404);
        const accept = await api().post(`${foreign}/specs/1/accept`).set('Authorization', human(user)).expect(404);
        expect(accept.body.code).toBe('RUN_NOT_FOUND');
        await api()
          .post(`${foreign}/specs/1/request-changes`)
          .set('Authorization', human(user))
          .send({ text: 'Widen it.' })
          .expect(404);
      }
      // Not a member of the run's workspace: refused before any lookup.
      await api().post(`${runsBase()}/${run.id}/specs/1/accept`).set('Authorization', human(OUTSIDER)).expect(403);

      expect(await detail(run.id)).toMatchObject({
        status: 'awaiting_scope_acceptance',
        latestSpec: { version: 1, status: 'proposed', reviewedBy: null },
      });
    });

    it('requesting changes on a version other than the latest proposed one is refused', async () => {
      const run = await proposedRun();
      for (const version of [0, 2]) {
        const res = await api()
          .post(`${runsBase()}/${run.id}/specs/${version}/request-changes`)
          .set('Authorization', human(MEMBER))
          .send({ text: 'Widen it.' })
          .expect(409);
        expect(res.body.code).toBe('SPEC_VERSION_STALE');
      }
      expect((await detail(run.id)).status).toBe('awaiting_scope_acceptance');
    });

    it('a runner of another workspace cannot propose, upload or complete on this workspace’s turn', async () => {
      const run = await startRun();
      const turn = await claimTurn();
      const foreignTurn = (path: string) =>
        `/api/v1/workspaces/${otherWorkspaceId}/agent-runner/turns/${turn.id}/${path}`;

      const proposed = await api()
        .post(foreignTurn('propose-scope'))
        .set('Authorization', `Bearer ${otherRunnerToken}`)
        .set(RUNNER_LEASE_HEADER, turn.lease)
        .send(proposal())
        .expect(409);
      expect(proposed.body.code).toBe('LEASE_LOST');
      await api()
        .put(foreignTurn('archive'))
        .set('Authorization', `Bearer ${otherRunnerToken}`)
        .set(RUNNER_LEASE_HEADER, turn.lease)
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('foreign'))
        .expect(409);
      await api()
        .post(foreignTurn('complete'))
        .set('Authorization', `Bearer ${otherRunnerToken}`)
        .set(RUNNER_LEASE_HEADER, turn.lease)
        .send({ outcome: { kind: 'failed', code: 'agent_error', reason: 'forged' }, spend: null, versions: VERSIONS })
        .expect(409);
      // Its own workspace's path with this workspace's turn is refused by the token's workspace binding.
      await api()
        .post(`${runnerBase()}/turns/${turn.id}/propose-scope`)
        .set('Authorization', `Bearer ${otherRunnerToken}`)
        .set(RUNNER_LEASE_HEADER, turn.lease)
        .send(proposal())
        .expect(403);

      expect(await prisma.cloudAgentRunSpecVersion.count({ where: { runId: run.id } })).toBe(0);
      expect(await detail(run.id)).toMatchObject({ status: 'running', failureCode: null });
      await turnCall(turn, 'propose-scope', proposal()).expect(200);
      await complete(turn).expect(200);
      expect((await detail(run.id)).latestSpec).toMatchObject({ version: 1, status: 'proposed' });
    });
  });

  it.each([
    ['agent_error', 'The model API refused the key'],
    ['budget_exhausted', 'No spend remains for this run (remaining: 0 USD).'],
  ])('a %s failure the runner reports fails the run with its code and reason', async (code, reason) => {
    const run = await startRun();
    const turn = await claimTurn();
    await complete(turn, { kind: 'failed', code, reason }).expect(200);
    expect(await detail(run.id)).toMatchObject({
      status: 'failed',
      failureCode: code,
      failureReason: reason,
      currentTurn: null,
    });
  });

  describe('an epic planned in one run and delivered story by story', () => {
    const startOn = async (workflow: string, issueKey: string) =>
      (await api().post(runsBase()).set('Authorization', human(MEMBER)).send({ workflow, issueKey }).expect(201))
        .body as { id: string; branch: string };
    const accept = (runId: string) =>
      api().post(`${runsBase()}/${runId}/specs/1/accept`).set('Authorization', human(MEMBER)).expect(200);
    const plan = (stories: ProposeScopeRequest['stories']) =>
      proposal({ title: 'Export plan', specMarkdown: '# Plan\n\nInvoices are exported before refunds.\n', stories });

    function epicOfTwo() {
      const epic = newIssue('Shared decisions for exports.', { issueType: 'Epic' });
      return {
        epic,
        first: newIssue('Export the invoices.', { parent: epic.key }),
        second: newIssue('Export the refunds.', { parent: epic.key }),
      };
    }

    it('a plan lists stories of its epic, without a cycle, on repositories it proposes; a story’s run lists none', async () => {
      const { epic, first, second } = epicOfTwo();
      const outside = newIssue();
      await startOn('plan', epic.key);
      const turn = await claimTurn();

      for (const [stories, error] of [
        [[{ key: outside.key }], /is not a story of this epic/],
        [
          [
            { key: first.key, dependsOn: [second.key] },
            { key: second.key, dependsOn: [first.key] },
          ],
          /cycle/,
        ],
        [[{ key: first.key, dependsOn: [outside.key] }], /not another listed story/],
        [[{ key: first.key, repositories: ['billing-api'] }], /does not list/],
      ] as const) {
        const refused = await turnCall(turn, 'propose-scope', plan([...stories])).expect(200);
        expect(refused.body.accepted).toBe(false);
        expect(refused.body.errors.join('\n')).toMatch(error);
      }
      const listed = plan([{ key: first.key }, { key: second.key, dependsOn: [first.key] }]);
      expect((await turnCall(turn, 'propose-scope', listed).expect(200)).body.accepted).toBe(true);

      await startOn('default', first.key);
      const story = await claimTurn();
      const refused = await turnCall(story, 'propose-scope', plan([{ key: second.key }])).expect(200);
      expect(refused.body.errors.join('\n')).toMatch(/Only a run on an epic lists stories/);
    });

    it('a story’s run reads the plan and what its sibling accepted, and may build on the sibling’s branch', async () => {
      const { epic, first, second } = epicOfTwo();
      const planRun = await startOn('plan', epic.key);
      const planTurn = await claimTurn();
      const stories = [
        { key: first.key, repositories: ['orders-api'] },
        { key: second.key, dependsOn: [first.key], repositories: ['orders-api'] },
      ];
      expect((await turnCall(planTurn, 'propose-scope', plan(stories)).expect(200)).body.accepted).toBe(true);
      await complete(planTurn).expect(200);
      await accept(planRun.id);
      expect((await detail(planRun.id)).epic.stories).toMatchObject([
        { key: first.key, ready: true },
        { key: second.key, ready: false },
      ]);

      const firstRun = await startOn('default', first.key);
      const firstScope = await claimTurn();
      expect(firstScope.body.changeDocuments.documents).toEqual([
        expect.objectContaining({
          relation: 'epic',
          title: 'Export plan',
          markdown: expect.stringContaining('Invoices are exported before refunds.'),
        }),
      ]);
      expect(firstScope.body.branchScan.siblings).toEqual([]);
      const deviating = proposal({
        epicDeviations: [{ stories: [second.key], text: 'Refunds reuse the invoice column set.' }],
      });
      expect((await turnCall(firstScope, 'propose-scope', deviating).expect(200)).body.accepted).toBe(true);
      await complete(firstScope).expect(200);
      await accept(firstRun.id);
      const firstImplement = await claimTurn();
      await turnCall(firstImplement, 'branches', { repository: 'orders-api' }).expect(200);
      githubApi.branches.add(`example-org/orders-api:${firstRun.branch}`);

      const secondRun = await startOn('default', second.key);
      const secondScope = await claimTurn();
      expect(secondScope.body.branchScan.siblings).toEqual([{ issueKey: first.key, branch: firstRun.branch }]);
      const documents = secondScope.body.changeDocuments.documents as Array<{ relation: string; markdown: string }>;
      expect(documents.map(({ relation }) => relation)).toEqual(['epic', 'sibling']);
      expect(documents[1]!.markdown).toContain(`- ${second.key}: Refunds reuse the invoice column set.`);
      const stacked = proposal({
        repositories: [
          { key: 'orders-api', reason: 'Builds on the invoices', changes: 'Refunds', baseBranch: firstRun.branch },
        ],
      });
      expect((await turnCall(secondScope, 'propose-scope', stacked).expect(200)).body.accepted).toBe(true);

      const elsewhere = epicOfTwo();
      const foreignRun = await startOn('default', elsewhere.first.key);
      const foreign = await claimTurn();
      expect(foreign.body.changeDocuments).toBeNull();
      expect(foreign.body.branchScan.siblings).toEqual([]);

      // A re-run with no branch and no proposal yet hides neither the branch nor the document of the earlier run.
      await turnCall(foreign, 'propose-scope', proposal()).expect(200);
      await complete(foreign).expect(200);
      await accept(foreignRun.id);
      await turnCall(await claimTurn(), 'branches', { repository: 'orders-api' }).expect(200);
      await api().post(`${runsBase()}/${foreignRun.id}/cancel`).set('Authorization', human(MEMBER)).expect(200);
      const again = await api()
        .post(`${runsBase()}/${foreignRun.id}/rerun`)
        .set('Authorization', human(MEMBER))
        .expect(201);
      // The clock of this suite stands still: the re-run is made the newer one explicitly.
      await prisma.cloudAgentRun.update({
        where: { id: again.body.id },
        data: { createdAt: new Date(now.getTime() + 1000) },
      });
      await claimTurn();
      const unplannedRun = await startOn('default', elsewhere.second.key);
      const unplanned = await claimTurn();
      // Nobody planned this epic: its stories share neither documents nor branches.
      expect(unplanned.body.changeDocuments).toBeNull();
      expect(unplanned.body.branchScan.siblings).toEqual([]);
      await turnCall(unplanned, 'propose-scope', proposal()).expect(200);
      await complete(unplanned).expect(200);

      await startOn('plan', elsewhere.epic.key);
      const laterPlan = await claimTurn();
      const both = [elsewhere.first, elsewhere.second].map(({ key }) => ({ key, repositories: ['orders-api'] }));
      await turnCall(laterPlan, 'propose-scope', plan(both)).expect(200);
      await complete(laterPlan).expect(200);
      await api()
        .post(
          `${runsBase()}/${(await prisma.cloudAgentRun.findFirstOrThrow({ where: { issueKey: elsewhere.epic.key } })).id}/specs/1/accept`,
        )
        .set('Authorization', human(MEMBER))
        .expect(200);
      await api()
        .post(`${runsBase()}/${unplannedRun.id}/specs/1/request-changes`)
        .set('Authorization', human(MEMBER))
        .send({ text: 'Follow the plan.' })
        .expect(200);
      const afterRerun = await claimTurn();
      expect(afterRerun.body.branchScan.siblings).toEqual([
        { issueKey: elsewhere.first.key, branch: foreignRun.branch },
      ]);
      expect(
        (afterRerun.body.changeDocuments.documents as Array<{ relation: string }>).map(({ relation }) => relation),
      ).toEqual(['epic', 'sibling']);

      await complete(secondScope).expect(200);
      await accept(secondRun.id);
      await prisma.cloudAgentRun.update({
        where: { id: secondRun.id },
        data: {
          pullRequests: [
            {
              repository: 'orders-api',
              number: 7,
              url: 'https://github.com/example-org/orders-api/pull/7',
              state: 'open',
              draft: true,
              created: true,
              verifiedAt: now.toISOString(),
            },
          ],
        },
      });

      expect((await detail(firstRun.id)).epic).toMatchObject({
        key: epic.key,
        planRun: { id: planRun.id, version: 1 },
        stories: [
          {
            key: first.key,
            dependsOn: [],
            ready: false,
            runs: [{ id: firstRun.id, pullRequests: [] }],
            deviations: [],
          },
          {
            key: second.key,
            dependsOn: [first.key],
            runs: [{ id: secondRun.id, pullRequests: [{ number: 7, stackedOn: first.key }] }],
            deviations: [{ runId: firstRun.id, text: 'Refunds reuse the invoice column set.' }],
          },
        ],
        otherRuns: [],
      });
      const listed = await api().get(`${runsBase()}?epic=${epic.key}`).set('Authorization', human(MEMBER)).expect(200);
      expect(listed.body.runs.map((run: { id: string; epicKey: string }) => `${run.epicKey} ${run.id}`).sort()).toEqual(
        [secondRun.id, firstRun.id, planRun.id].map((id) => `${epic.key} ${id}`).sort(),
      );
      expect((await detail((await startRun()).id)).epic).toBeNull();
    });
  });

  it('the state archive round-trips between turns under the live lease, replacing the previous one', async () => {
    const run = await startRun();
    const first = await claimTurn();
    const uploaded = Buffer.from('first archive bytes');
    await api()
      .put(`${runnerBase()}/turns/${first.id}/archive`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .set(RUNNER_LEASE_HEADER, first.lease)
      .set('Content-Type', 'application/octet-stream')
      .send(uploaded)
      .expect(200);
    await turnCall(first, 'propose-scope', proposal()).expect(200);
    await complete(first).expect(200);
    const firstKey = (await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } })).stateArchiveKey!;
    expect(archives.objects.get(firstKey)).toEqual(uploaded);

    await api()
      .post(`${runsBase()}/${run.id}/specs/1/request-changes`)
      .set('Authorization', human(MEMBER))
      .send({ text: 'Narrow it down.' })
      .expect(200);
    const second = await claimTurn();
    expect(second.body.hasStateArchive).toBe(true);

    const stale = await api()
      .get(`${runnerBase()}/turns/${second.id}/archive`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .set(RUNNER_LEASE_HEADER, first.lease)
      .expect(409);
    expect(stale.body.code).toBe('LEASE_LOST');

    const downloaded = await api()
      .get(`${runnerBase()}/turns/${second.id}/archive`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .set(RUNNER_LEASE_HEADER, second.lease)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(downloaded.body).toEqual(uploaded);

    await api()
      .put(`${runnerBase()}/turns/${second.id}/archive`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .set(RUNNER_LEASE_HEADER, second.lease)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('second archive bytes'))
      .expect(200);
    await complete(second).expect(200);
    const secondKey = (await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } })).stateArchiveKey!;
    expect(secondKey).not.toBe(firstKey);
    expect(archives.objects.has(firstKey)).toBe(false);
    expect(archives.objects.get(secondKey)?.toString()).toBe('second archive bytes');
  });
});
