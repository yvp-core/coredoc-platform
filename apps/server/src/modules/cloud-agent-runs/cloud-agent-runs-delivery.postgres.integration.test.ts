import { seedMembers } from '../../database/seed-members.test-support.js';
import '../../config/load-env.js';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request, { type Response } from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type DeliveryReport,
  type ProposeScopeRequest,
  type RepositoryReport,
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
import { GITHUB_CLIENT_FACTORY } from '../delivery/github-importer.service.js';
import { JiraApiError, JiraNotFoundError } from '../delivery/jira-client.js';
import { JIRA_CLIENT_FACTORY } from '../delivery/jira-importer.service.js';
import { graphRepoHashOf } from '../repos/repo-intent-identity.js';
import { TokensController } from '../tokens/tokens.controller.js';
import { TokensService } from '../tokens/tokens.service.js';
import { CLOUD_AGENT_RUN_ARCHIVE_STORE } from './cloud-agent-run-archive.store.js';
import { CloudAgentRunAutoContinue } from './cloud-agent-run-auto-continue.service.js';
import { CloudAgentRunSweep } from './cloud-agent-run-sweep.service.js';
import { CloudAgentRunService } from './cloud-agent-run.service.js';
import { CloudAgentRunnerController } from './cloud-agent-runner.controller.js';
import { CloudAgentRunsController } from './cloud-agent-runs.controller.js';
import {
  CLOUD_AGENT_RUNS_CLOCK,
  CLOUD_AGENT_RUNS_RETRY_DELAY,
  cloudAgentRunsCoreProviders,
} from './cloud-agent-runs.module.js';
import {
  advertiseWorkflows,
  advertising,
  DEFAULT_WORKFLOW,
  DONE_STATUS,
  FakeGithubPulls,
  FakeJira,
  InMemoryArchiveStore,
  paragraphDoc,
  setAgentRunsEnabled,
  STATUSES,
} from './cloud-agent-runs.test-support.js';
import { commentHasMarker, runMarker } from './jira-comments.js';
import { RUNNER_RATE_LIMIT } from './runner-rate-limit.guard.js';

const TEST_DATABASE_URL = process.env.CLOUD_AGENT_RUNS_TEST_DATABASE_URL ?? '';
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const ADMIN = { id: `${RUN}-admin`, email: 'admin@example.com' };
const MEMBER = { id: `${RUN}-member`, email: 'member@example.com' };
const VERSIONS = advertising({ runner: '0.0.1-test', sdk: '0.3.285' });
const HEAD = 'a'.repeat(40);
const NB = '‑';

const proposal: ProposeScopeRequest = {
  title: 'Order exports',
  summary: 'Adds CSV exports.',
  specMarkdown: '# Spec\n\nExport orders as CSV.\n',
  repositories: [
    { key: 'orders-api', reason: 'Owns the order records', changes: 'New export endpoint' },
    { key: 'billing-api', reason: 'Owns invoices', changes: 'Invoice columns' },
  ],
  mergeOrder: ['billing-api', 'orders-api'],
};

const pushed = (key: string): RepositoryReport => ({
  key,
  pushedHead: HEAD,
  withheldPaths: [],
  workflowDiff: null,
  binaryPaths: [],
});

describe.skipIf(!TEST_DATABASE_URL)('cloud agent runs: delivery (PostgreSQL integration)', () => {
  let prisma: PrismaClient;
  let pool: ReturnType<typeof buildPrismaAdapter>;
  let previousDatabaseUrl: string | undefined;
  let previousEncryptionKey: string | undefined;
  let app: INestApplication;
  let sweep: CloudAgentRunSweep;
  let runs: CloudAgentRunService;
  let autoContinue: CloudAgentRunAutoContinue;
  let workspaceId: string;
  let runnerToken: string;
  let issueSeed = 0;
  const jira = new FakeJira();
  const github = new FakeGithubPulls();
  const archives = new InMemoryArchiveStore();
  let now = new Date();
  const later = (minutes: number) => {
    now = new Date(now.getTime() + minutes * 60_000);
  };

  beforeAll(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousEncryptionKey = process.env.SERVER_ENCRYPTION_KEY;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SERVER_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    pool = buildPrismaAdapter();
    prisma = new PrismaClient({ adapter: pool?.adapter } as never);
    await prisma.$connect();

    const workspace = await prisma.workspace.create({
      data: { name: `card-${RUN}`, slug: `card-${RUN}`, deliveryEnabled: true },
    });
    workspaceId = workspace.id;
    await seedMembers(prisma, [
      { workspaceId, userId: ADMIN.id, email: ADMIN.email, role: 'admin' },
      { workspaceId, userId: MEMBER.id, email: MEMBER.email, role: 'member' },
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
    const githubConnector = await prisma.deliveryConnector.create({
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
        { workspaceId, connectorId: githubConnector.id, statusRaw: 'merged', lifecycle: 'completed' },
      ],
    });
    await prisma.workspaceRepo.createMany({
      data: ['orders-api', 'billing-api'].map((key) => ({
        workspaceId,
        repoKey: graphRepoHashOf(key),
        repoName: key,
        intentRepoKey: key,
        normalizedGitRemote: `github.com/example-org/${key}`,
      })),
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
        { provide: CLOUD_AGENT_RUN_ARCHIVE_STORE, useValue: archives },
        // One runner token drives every scenario here, faster than the default burst allows.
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
    runs = moduleRef.get(CloudAgentRunService);
    autoContinue = moduleRef.get(CloudAgentRunAutoContinue);

    await setAgentRunsEnabled(prisma, workspaceId);
    await advertiseWorkflows(prisma, workspaceId);

    await api()
      .put(`${runsBase()}/settings`)
      .set('Authorization', human(ADMIN))
      .send({ takeOverOwnership: true, maxStartedRuns: 50, doneStatus: DONE_STATUS.name })
      .expect(200);
    const minted = await api()
      .post(`/api/v1/workspaces/${workspaceId}/tokens`)
      .set('Authorization', human(ADMIN))
      .send({ name: 'delivery-runner', scope: 'agent-runner' })
      .expect(201);
    runnerToken = minted.body.token as string;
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
    // Runs of earlier scenarios are settled, so a tick acts only on this one's.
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

  type Turn = { id: string; lease: string; body: Response['body'] };

  async function claimTurn(versions: object = VERSIONS): Promise<Turn> {
    const res = await api()
      .post(`${runnerBase()}/claim`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .send({ protocolVersion: RUNNER_PROTOCOL_VERSION, versions })
      .expect(200);
    return { id: res.body.turn.id as string, lease: res.body.lease.token as string, body: res.body };
  }

  function turnCall(turn: Turn, path: string, body: unknown) {
    return api()
      .post(`${runnerBase()}/turns/${turn.id}/${path}`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .set(RUNNER_LEASE_HEADER, turn.lease)
      .send(body as object);
  }

  const complete = (
    turn: Turn,
    body: { outcome?: unknown; repositories?: RepositoryReport[]; deliveries?: DeliveryReport[] } = {},
  ) =>
    turnCall(turn, 'complete', {
      outcome: body.outcome ?? { kind: 'ended' },
      spend: body.deliveries ? null : { costUsd: 0.5, sdkTurns: 4 },
      versions: VERSIONS,
      repositories: body.repositories ?? [],
      deliveries: body.deliveries ?? [],
    });

  const detail = async (runId: string) =>
    (await api().get(`${runsBase()}/${runId}`).set('Authorization', human(MEMBER)).expect(200)).body;

  const events = async (runId: string) =>
    (await api().get(`${runsBase()}/${runId}/events?after=0&limit=200`).set('Authorization', human(MEMBER)).expect(200))
      .body.events as Array<{ type: string; payload: Response['body'] }>;

  const opened = (key: string, number: number): DeliveryReport => ({ key, pullRequest: { number } });

  /** Both repositories pushed and `submit_result` accepted; the delivery turn is claimed. */
  async function delivering(result: Record<string, unknown> = {}, scope: ProposeScopeRequest = proposal) {
    issueSeed += 1;
    const issue = jira.add({
      key: `PROJ-${issueSeed}`,
      summary: `Export orders ${issueSeed}`,
      project: 'PROJ',
      description: paragraphDoc('Customers need order exports.'),
    });
    const started = await api()
      .post(runsBase())
      .set('Authorization', human(MEMBER))
      .send({ workflow: 'default', issueKey: issue.key, repositoryKeys: ['orders-api'] })
      .expect(201);
    const runId = started.body.id as string;
    const scopeTurn = await claimTurn();
    await turnCall(scopeTurn, 'propose-scope', scope).expect(200);
    await complete(scopeTurn).expect(200);
    await api().post(`${runsBase()}/${runId}/specs/1/accept`).set('Authorization', human(MEMBER)).expect(200);
    const implement = await claimTurn();
    await turnCall(implement, 'submit-result', {
      summary: 'Added the orders export.',
      repositories: [
        { key: 'orders-api', summary: 'Export endpoint, as OPS-9 asked ![shot](https://x.example/s.png)' },
        { key: 'billing-api', summary: 'Invoice columns' },
      ],
      assumptions: ['CSV only'],
      notBuiltOrTested: [{ key: 'billing-api', reason: 'Its tests need Docker compose' }],
      ...result,
    }).expect(200);
    for (const key of ['orders-api', 'billing-api']) {
      await turnCall(implement, 'branches', { repository: key }).expect(200);
    }
    await complete(implement, { repositories: [pushed('orders-api'), pushed('billing-api')] }).expect(200);
    const turn = await claimTurn();
    const branch = turn.body.run.branch as string;
    return { runId, issue, branch, turn };
  }

  function openPulls(branch: string, base = issueSeed * 10) {
    github.add('example-org/billing-api', { number: base + 1, headRepo: 'example-org/billing-api', headRef: branch });
    github.add('example-org/orders-api', { number: base + 2, headRepo: 'example-org/orders-api', headRef: branch });
    return [opened('billing-api', base + 1), opened('orders-api', base + 2)];
  }

  it('a delivery turn carries one pull request per touched repository, in merge order, with assembled bodies', async () => {
    const { runId, issue, turn } = await delivering();
    expect(turn.body.turn.kind).toBe('delivery');
    expect(turn.body.mcp).toBeNull();
    expect(turn.body.repositories.map((r: { key: string }) => r.key)).toEqual(['billing-api', 'orders-api']);
    const pulls = turn.body.delivery.pullRequests as Array<{ key: string; title: string; body: string }>;
    expect(pulls.map((pull) => pull.key)).toEqual(['billing-api', 'orders-api']);
    expect(pulls[0]!.title).toBe(`${issue.key}: Order exports`);
    expect(pulls[0]!.body).toMatch(/Not built or tested in the runner\n\nIts tests need Docker compose/);
    expect(pulls[1]!.body).toContain(`OPS${NB}9`);
    expect(pulls[1]!.body).not.toMatch(/OPS-9/);
    expect(pulls[1]!.body).toContain('\\![shot]');
    // Assumptions are the run's, not one repository's: they stay on the run page.
    expect(pulls[1]!.body).not.toContain('CSV only');
    expect(pulls[1]!.body).toContain(`/agent-runs/${runId}`);
    expect(pulls[1]!.body).not.toContain('Export orders as CSV');
  });

  it('verified pull requests are recorded; the sweep posts one done comment and one transition, then the run is done', async () => {
    const { runId, issue, branch, turn } = await delivering();
    const reports = openPulls(branch);
    github.transientFailures = 2;
    await complete(turn, { deliveries: reports }).expect(200);

    const delivered = await detail(runId);
    expect(delivered.status).toBe('delivering');
    expect(delivered.pullRequests).toEqual([
      expect.objectContaining({
        repository: 'billing-api',
        number: reports[0]!.pullRequest!.number,
        url: `https://github.com/example-org/billing-api/pull/${reports[0]!.pullRequest!.number}`,
        state: 'open',
        draft: true,
        verifiedAt: now.toISOString(),
      }),
      expect.objectContaining({ repository: 'orders-api', number: reports[1]!.pullRequest!.number }),
    ]);

    await sweep.tick();
    await sweep.tick();
    const done = await detail(runId);
    expect(done.status).toBe('done');
    expect(done.jiraOutcome).toMatchObject({ done: { state: 'posted' }, transition: { outcome: 'transitioned' } });
    const comments = jira.commentsOn(issue.key);
    expect(comments).toHaveLength(1);
    expect(commentHasMarker(comments[0]!.body, runMarker(runId, 'done'))).toBe(true);
    const text = JSON.stringify(comments[0]!.body);
    expect(text).toContain(`https://github.com/example-org/orders-api/pull/${reports[1]!.pullRequest!.number}`);
    expect(text).not.toMatch(/Export endpoint|CSV only|Docker/);
    // The transition without a screen is preferred.
    expect(jira.applied.filter((entry) => entry.startsWith(`${issue.id}:`))).toEqual([`${issue.id}:31`]);
    const timeline = await events(runId);
    expect(timeline.map((event) => event.payload.code).filter(Boolean)).toEqual(
      expect.arrayContaining(['pull_request_opened', 'jira_commented']),
    );
  });

  it('a partial result still opens its pull requests, then fails as incomplete_result with the criteria on the run page only', async () => {
    const { runId, issue, branch, turn } = await delivering({
      status: 'partial',
      unmetCriteria: ['Pending requests are not recalculated', 'No balance_impact endpoint'],
    });
    const reports = openPulls(branch);
    await complete(turn, { deliveries: reports }).expect(200);

    const failed = await detail(runId);
    expect(failed).toMatchObject({ status: 'failed', failureCode: 'incomplete_result' });
    expect(failed.failureReason).toBe('Pending requests are not recalculated; No balance_impact endpoint');
    expect(failed.pullRequests.map((pull: { repository: string }) => pull.repository)).toEqual([
      'billing-api',
      'orders-api',
    ]);

    await sweep.tick();
    const comments = jira.commentsOn(issue.key);
    expect(comments).toHaveLength(1);
    const text = JSON.stringify(comments[0]!.body);
    expect(text).toContain('The agent delivered a partial result; some acceptance criteria are not met.');
    expect(text).toContain(`https://github.com/example-org/orders-api/pull/${reports[1]!.pullRequest!.number}`);
    expect(text).not.toContain('recalculated');
  });

  it('a repository with a base branch is delivered into it: a pull request into the default branch is refused', async () => {
    github.branches.add('example-org/orders-api:feat/PROJ-1-exports');
    const withBase: ProposeScopeRequest = {
      ...proposal,
      repositories: proposal.repositories.map((repository) =>
        repository.key === 'orders-api' ? { ...repository, baseBranch: 'feat/PROJ-1-exports' } : repository,
      ),
    };
    const first = await delivering({}, withBase);
    expect(first.turn.body.branchScan).toBeNull();
    expect(
      first.turn.body.repositories.map((r: { key: string; baseBranch: string | null }) => [r.key, r.baseBranch]),
    ).toEqual([
      ['billing-api', null],
      ['orders-api', 'feat/PROJ-1-exports'],
    ]);
    const n = issueSeed * 10;
    github.add('example-org/billing-api', {
      number: n + 1,
      headRepo: 'example-org/billing-api',
      headRef: first.branch,
    });
    github.add('example-org/orders-api', {
      number: n + 2,
      headRepo: 'example-org/orders-api',
      headRef: first.branch,
      baseRef: 'feat/PROJ-1-exports',
    });
    await complete(first.turn, { deliveries: [opened('billing-api', n + 1), opened('orders-api', n + 2)] }).expect(200);
    expect(await detail(first.runId)).toMatchObject({ status: 'delivering' });

    const second = await delivering({}, withBase);
    const m = issueSeed * 10;
    github.add('example-org/billing-api', {
      number: m + 1,
      headRepo: 'example-org/billing-api',
      headRef: second.branch,
    });
    github.add('example-org/orders-api', { number: m + 2, headRepo: 'example-org/orders-api', headRef: second.branch });
    await complete(second.turn, { deliveries: [opened('billing-api', m + 1), opened('orders-api', m + 2)] }).expect(
      200,
    );
    expect(await detail(second.runId)).toMatchObject({ status: 'failed', failureCode: 'delivery_failed' });

    const third = await delivering({}, withBase);
    const k = issueSeed * 10;
    github.add('example-org/billing-api', {
      number: k + 1,
      headRepo: 'example-org/billing-api',
      headRef: third.branch,
    });
    github.compare.set('example-org/orders-api', 'identical');
    await complete(third.turn, {
      deliveries: [opened('billing-api', k + 1), { key: 'orders-api', pullRequest: null }],
    }).expect(200);
    expect(await detail(third.runId)).toMatchObject({ status: 'delivering' });
    expect(github.compared).toContain('example-org/orders-api:feat/PROJ-1-exports');
  });

  it('a crash after the done comment is recovered without a second comment or transition', async () => {
    const { runId, issue, branch, turn } = await delivering();
    await complete(turn, { deliveries: openPulls(branch) }).expect(200);
    jira.crashAfterNextComment = true;
    await sweep.tick();
    expect((await detail(runId)).status).toBe('delivering');
    expect(jira.commentsOn(issue.key)).toHaveLength(1);

    await sweep.tick();
    expect((await detail(runId)).status).toBe('delivering');
    later(5);
    await sweep.tick();
    expect(await detail(runId)).toMatchObject({ status: 'done', jiraOutcome: { done: { state: 'posted' } } });
    expect(jira.commentsOn(issue.key)).toHaveLength(1);
    expect(jira.applied.filter((entry) => entry.startsWith(`${issue.id}:`))).toHaveLength(1);
  });

  it('an issue already in the done status is not transitioned again', async () => {
    const { runId, issue, branch, turn } = await delivering();
    await complete(turn, { deliveries: openPulls(branch) }).expect(200);
    jira.issues.get(issue.key)!.statusId = DONE_STATUS.id;
    await sweep.tick();
    expect(await detail(runId)).toMatchObject({
      status: 'done',
      jiraOutcome: { transition: { outcome: 'already_in_status' } },
    });
    expect(jira.applied.filter((entry) => entry.startsWith(`${issue.id}:`))).toEqual([]);
  });

  it.each([
    ['a 400', new JiraNotFoundError('Jira API 400 for /transitions')],
    ['a 409', new JiraApiError(409, '/transitions')],
  ])('a transition answering %s still ends done, with a warning', async (_name, error) => {
    const { runId, branch, turn } = await delivering();
    await complete(turn, { deliveries: openPulls(branch) }).expect(200);
    jira.transitionError = error;
    await sweep.tick();
    const run = await detail(runId);
    expect(run).toMatchObject({ status: 'done', jiraOutcome: { transition: { outcome: 'warning' } } });
    expect((await events(runId)).some((event) => event.payload.code === 'warning')).toBe(true);
  });

  it('an issue moved out of the configured projects gets no comment and no transition', async () => {
    const { runId, issue, branch, turn } = await delivering();
    await complete(turn, { deliveries: openPulls(branch) }).expect(200);
    jira.issues.get(issue.key)!.project = 'OTHER';
    await sweep.tick();
    expect(await detail(runId)).toMatchObject({
      status: 'done',
      jiraOutcome: { done: { state: 'skipped' }, transition: { outcome: 'skipped' } },
    });
    expect(jira.commentsOn(issue.key)).toEqual([]);
    expect(jira.applied.filter((entry) => entry.startsWith(`${issue.id}:`))).toEqual([]);
  });

  it.each([
    ['a fork head', (branch: string) => ({ headRepo: 'someone-else/orders-api', headRef: branch })],
    ['a deleted head repository', (branch: string) => ({ headRepo: null, headRef: branch })],
    ['another head branch', () => ({ headRepo: 'example-org/orders-api', headRef: 'feature/elsewhere' })],
  ])('%s fails the run with delivery_failed; the failure comment lists the verified pull request', async (_name, head) => {
    const { runId, issue, branch, turn } = await delivering();
    const number = issueSeed * 10;
    github.add('example-org/billing-api', { number: number + 1, headRepo: 'example-org/billing-api', headRef: branch });
    github.add('example-org/orders-api', { number: number + 2, ...head(branch) });
    await complete(turn, { deliveries: [opened('billing-api', number + 1), opened('orders-api', number + 2)] }).expect(
      200,
    );

    const failed = await detail(runId);
    expect(failed).toMatchObject({ status: 'failed', failureCode: 'delivery_failed' });
    expect(failed.pullRequests.map((pull: { repository: string }) => pull.repository)).toEqual(['billing-api']);

    await sweep.tick();
    const comments = jira.commentsOn(issue.key);
    expect(comments).toHaveLength(1);
    const text = JSON.stringify(comments[0]!.body);
    expect(text).toContain('Opening or verifying the pull requests, or posting the Jira done comment, failed.');
    expect(text).toContain(`https://github.com/example-org/billing-api/pull/${number + 1}`);
    expect(text).not.toContain(`/pull/${number + 2}`);
    expect(await detail(runId)).toMatchObject({ jiraOutcome: { failure: { state: 'posted' } } });
  });

  it('a pull request GitHub cannot find fails the run with delivery_failed', async () => {
    const { runId, turn } = await delivering();
    await complete(turn, { deliveries: [opened('billing-api', 999_001), opened('orders-api', 999_002)] }).expect(200);
    expect(await detail(runId)).toMatchObject({ status: 'failed', failureCode: 'delivery_failed', pullRequests: [] });
  });

  it('a pull request still showing a commit older than the pushed one fails the run, and stays recorded', async () => {
    const { runId, branch, turn } = await delivering();
    const number = issueSeed * 10;
    github.add('example-org/billing-api', { number: number + 1, headRepo: 'example-org/billing-api', headRef: branch });
    github.add('example-org/orders-api', { number: number + 2, headRepo: 'example-org/orders-api', headRef: branch });
    github.staleHeads.add('example-org/orders-api');
    await complete(turn, { deliveries: [opened('billing-api', number + 1), opened('orders-api', number + 2)] }).expect(
      200,
    );
    github.staleHeads.clear();
    const run = await detail(runId);
    expect(run).toMatchObject({ status: 'failed', failureCode: 'delivery_failed' });
    expect(run.failureReason).toMatch(
      new RegExp(`#${number + 2} in orders-api still shows commit ccccccc, but this run pushed aaaaaaa`),
    );
    expect(run.pullRequests.map((pull: { number: number }) => pull.number)).toEqual([number + 1, number + 2]);
  });

  it('a touched repository with no report at all fails the run', async () => {
    const { runId, branch, turn } = await delivering();
    const [billing] = openPulls(branch);
    await complete(turn, { deliveries: [billing!] }).expect(200);
    expect(await detail(runId)).toMatchObject({
      status: 'failed',
      failureCode: 'delivery_failed',
      failureReason: expect.stringContaining('orders-api'),
    });
  });

  it('a repository reported unchanged is accepted only when GitHub shows no commits ahead of the default branch', async () => {
    github.compare.set('example-org/orders-api', 'identical');
    try {
      const unchanged = await delivering();
      const [billing] = openPulls(unchanged.branch);
      await complete(unchanged.turn, { deliveries: [billing!, { key: 'orders-api', pullRequest: null }] }).expect(200);
      expect(await detail(unchanged.runId)).toMatchObject({ status: 'delivering' });
    } finally {
      github.compare.delete('example-org/orders-api');
    }

    // The branch has commits, so "no commits" is not GitHub's answer: the runner skipped the repository.
    const skipped = await delivering();
    const [billing] = openPulls(skipped.branch);
    await complete(skipped.turn, { deliveries: [billing!, { key: 'orders-api', pullRequest: null }] }).expect(200);
    expect(await detail(skipped.runId)).toMatchObject({
      status: 'failed',
      failureCode: 'delivery_failed',
      failureReason: expect.stringContaining('commits ahead'),
    });
  });

  it.each([
    ['targets another branch', { baseRef: 'release' }, /default branch/],
    ['was opened by this run but is not a draft', { draft: false }, /not a draft/],
  ])('a pull request that %s fails the run with delivery_failed', async (_name, overrides, reason) => {
    const { runId, branch, turn } = await delivering();
    const number = issueSeed * 10;
    github.add('example-org/billing-api', { number: number + 1, headRepo: 'example-org/billing-api', headRef: branch });
    github.add('example-org/orders-api', {
      number: number + 2,
      headRepo: 'example-org/orders-api',
      headRef: branch,
      ...overrides,
    });
    await complete(turn, { deliveries: [opened('billing-api', number + 1), opened('orders-api', number + 2)] }).expect(
      200,
    );
    const run = await detail(runId);
    expect(run).toMatchObject({ status: 'failed', failureCode: 'delivery_failed' });
    expect(run.failureReason).toMatch(reason);
    expect(run.pullRequests.map((pull: { repository: string }) => pull.repository)).toEqual(['billing-api']);
  });

  it('what is recorded comes from GitHub’s answer, not from the report', async () => {
    const { runId, branch, turn } = await delivering();
    const number = issueSeed * 10;
    github.add('example-org/billing-api', {
      number: number + 1,
      headRepo: 'example-org/billing-api',
      headRef: branch,
      state: 'closed',
      merged: true,
      draft: false,
    });
    github.add('example-org/orders-api', { number: number + 2, headRepo: 'example-org/orders-api', headRef: branch });
    await complete(turn, { deliveries: [opened('billing-api', number + 1), opened('orders-api', number + 2)] }).expect(
      200,
    );
    const run = await detail(runId);
    expect(run.status).toBe('delivering');
    expect(run.pullRequests[0]).toEqual({
      repository: 'billing-api',
      number: number + 1,
      url: `https://github.com/example-org/billing-api/pull/${number + 1}`,
      state: 'merged',
      draft: false,
      created: true,
      verifiedAt: now.toISOString(),
    });
  });

  it('two concurrent sweep ticks post one failure comment, and a crash after posting is recovered by the marker', async () => {
    const first = await delivering();
    await complete(first.turn, {
      outcome: { kind: 'failed', code: 'delivery_failed', reason: 'GitHub refused.' },
    }).expect(200);
    await Promise.all([sweep.tick(), sweep.tick()]);
    expect(jira.commentsOn(first.issue.key)).toHaveLength(1);
    await sweep.tick();
    expect(jira.commentsOn(first.issue.key)).toHaveLength(1);

    const second = await delivering();
    await complete(second.turn, {
      outcome: { kind: 'failed', code: 'delivery_failed', reason: 'GitHub refused.' },
    }).expect(200);
    jira.crashAfterNextComment = true;
    await sweep.tick();
    expect(jira.commentsOn(second.issue.key)).toHaveLength(1);
    later(5);
    await sweep.tick();
    const comments = jira.commentsOn(second.issue.key);
    expect(comments).toHaveLength(1);
    expect(await detail(second.runId)).toMatchObject({
      jiraOutcome: { failure: { state: 'posted', commentId: comments[0]!.id } },
    });
    // The agent's reason stays on the run page.
    expect(JSON.stringify(comments[0]!.body)).not.toContain('GitHub refused.');
  });

  describe('a discussion longer than the comment listing reaches', () => {
    const personComment = (id: number) => ({ id: String(id), body: paragraphDoc(`A person, ${id}`) });

    afterEach(() => {
      jira.listedComments = null;
    });

    it('a run marker within the listing is still found: no second comment', async () => {
      const { runId, issue, turn } = await delivering();
      await complete(turn, { outcome: { kind: 'failed', code: 'delivery_failed', reason: 'x' } }).expect(200);
      jira.crashAfterNextComment = true;
      await sweep.tick();
      const [posted] = jira.commentsOn(issue.key);
      jira.comments.set(issue.id, [posted!, personComment(1), personComment(2)]);
      jira.listedComments = 2;

      later(5);
      await sweep.tick();
      expect(jira.commentsOn(issue.key)).toHaveLength(3);
      expect(await detail(runId)).toMatchObject({
        jiraOutcome: { failure: { state: 'posted', commentId: posted!.id } },
      });
    });

    it('a failure comment is skipped with a warning when the listing stops before the end without the marker', async () => {
      const { runId, issue, turn } = await delivering();
      await complete(turn, { outcome: { kind: 'failed', code: 'delivery_failed', reason: 'x' } }).expect(200);
      jira.comments.set(issue.id, [personComment(1), personComment(2), personComment(3)]);
      jira.listedComments = 2;

      await sweep.tick();
      expect(jira.commentsOn(issue.key)).toHaveLength(3);
      expect(await detail(runId)).toMatchObject({ jiraOutcome: { failure: { state: 'skipped' } } });
      const warnings = (await events(runId)).filter((event) => event.payload.code === 'warning');
      expect(warnings.map((event) => event.payload.text)).toEqual([expect.stringMatching(/too many comments/)]);
    });

    it('a done comment is skipped with a warning, and the run still ends done', async () => {
      const { runId, issue, branch, turn } = await delivering();
      await complete(turn, { deliveries: openPulls(branch) }).expect(200);
      jira.comments.set(issue.id, [personComment(1), personComment(2), personComment(3)]);
      jira.listedComments = 2;

      await sweep.tick();
      expect(jira.commentsOn(issue.key)).toHaveLength(3);
      expect(await detail(runId)).toMatchObject({
        status: 'done',
        jiraOutcome: { done: { state: 'skipped' }, transition: { outcome: 'transitioned' } },
      });
      const warnings = (await events(runId)).filter((event) => event.payload.code === 'warning');
      expect(warnings.map((event) => event.payload.text)).toEqual([expect.stringMatching(/too many comments/)]);
    });
  });

  it('a permanent Jira error, or five failed attempts, records the failure comment as not posted', async () => {
    const permanent = await delivering();
    await complete(permanent.turn, { outcome: { kind: 'failed', code: 'delivery_failed', reason: 'x' } }).expect(200);
    jira.commentError = new JiraNotFoundError('Jira API 404 for /comment');
    try {
      await sweep.tick();
    } finally {
      jira.commentError = null;
    }
    expect(await detail(permanent.runId)).toMatchObject({
      jiraOutcome: { failure: { state: 'not_posted', attempts: 1 } },
    });

    const flaky = await delivering();
    await complete(flaky.turn, { outcome: { kind: 'failed', code: 'delivery_failed', reason: 'x' } }).expect(200);
    // Each attempt retries in process; every try answers 503.
    jira.commentError = new JiraApiError(503, '/comment');
    try {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await sweep.tick();
        expect((await detail(flaky.runId)).jiraOutcome.failure.attempts).toBe(attempt);
        later(5);
      }
    } finally {
      jira.commentError = null;
    }
    expect(await detail(flaky.runId)).toMatchObject({
      jiraOutcome: { failure: { state: 'not_posted', attempts: 5 } },
    });
    await sweep.tick();
    expect(jira.commentsOn(flaky.issue.key)).toEqual([]);
  });

  it('a cancel during delivery records the pull requests already opened and posts no Jira comment', async () => {
    const { runId, issue, branch, turn } = await delivering();
    const [billing] = openPulls(branch);
    // A member cancels while the turn runs; the runner hears stop and completes with what it opened.
    await api().post(`${runsBase()}/${runId}/cancel`).set('Authorization', human(MEMBER)).expect(200);
    const heartbeat = await turnCall(turn, 'heartbeat', { versions: VERSIONS }).expect(200);
    expect(heartbeat.body.stop).toBe(true);
    await complete(turn, { deliveries: [billing!] }).expect(200);

    const run = await detail(runId);
    expect(run.status).toBe('cancelled');
    expect(run.pullRequests).toEqual([expect.objectContaining({ repository: 'billing-api' })]);
    await sweep.tick();
    expect(jira.commentsOn(issue.key)).toEqual([]);
  });

  describe('configurable Jira status transitions', () => {
    const NONE = { startedStatus: null, doneStatus: DONE_STATUS.name, failedStatus: null, cancelledStatus: null };

    const configure = (statuses: Record<string, string | null>) =>
      api().put(`${runsBase()}/settings`).set('Authorization', human(ADMIN)).send(statuses).expect(200);

    afterEach(async () => {
      jira.crashAfterNextComment = false;
      jira.crashAfterNextTransition = false;
      jira.transitionError = null;
      jira.commentError = null;
      await configure(NONE);
    });

    async function started() {
      issueSeed += 1;
      const issue = jira.add({ key: `PROJ-${issueSeed}`, summary: `Export orders ${issueSeed}`, project: 'PROJ' });
      const res = await api()
        .post(runsBase())
        .set('Authorization', human(MEMBER))
        .send({ workflow: 'default', issueKey: issue.key, repositoryKeys: ['orders-api'] })
        .expect(201);
      return { runId: res.body.id as string, issue };
    }

    async function failed() {
      const run = await started();
      await complete(await claimTurn(), {
        outcome: { kind: 'failed', code: 'agent_error', reason: 'The model was unavailable.' },
      }).expect(200);
      return run;
    }

    const warnings = async (runId: string) =>
      (await events(runId))
        .filter((event) => event.payload.code === 'warning')
        .map((event) => event.payload.text as string);

    it('settings keep four optional statuses, and list the Jira connector’s known statuses for them', async () => {
      const saved = await configure({
        startedStatus: 'In Progress',
        doneStatus: 'Done',
        failedStatus: 'Blocked',
        cancelledStatus: 'To Do',
      });
      expect(saved.body).toMatchObject({
        startedStatus: 'In Progress',
        doneStatus: 'Done',
        failedStatus: 'Blocked',
        cancelledStatus: 'To Do',
      });
      const cleared = await configure({ failedStatus: null });
      expect(cleared.body).toMatchObject({ startedStatus: 'In Progress', failedStatus: null });

      const known = await api()
        .get(`${runsBase()}/settings/jira-statuses`)
        .set('Authorization', human(ADMIN))
        .expect(200);
      expect(known.body).toEqual({ statuses: ['Done', 'In Progress', 'To Do'] });
    });

    it('started: the issue moves once when the run leaves queued, matched by name in any case', async () => {
      await configure({ startedStatus: 'in progress' });
      const { runId, issue } = await started();
      await sweep.tick();
      expect(jira.issues.get(issue.key)!.statusId).toBe(STATUSES.inProgress.id);
      expect(jira.appliedOn(issue.key)).toEqual(['41']);
      expect(await detail(runId)).toMatchObject({
        status: 'running',
        jiraOutcome: { transitions: { started: { status: 'in progress', state: 'transitioned' } } },
      });

      later(10);
      await sweep.tick();
      expect(jira.appliedOn(issue.key)).toEqual(['41']);
    });

    it('cancelled: the issue moves when a member cancels, and no comment is posted', async () => {
      await configure({ cancelledStatus: 'Won’t Do' });
      const { runId, issue } = await started();
      await api().post(`${runsBase()}/${runId}/cancel`).set('Authorization', human(MEMBER)).expect(200);
      await sweep.tick();
      expect(jira.appliedOn(issue.key)).toEqual(['61']);
      expect(jira.commentsOn(issue.key)).toEqual([]);
      expect(await detail(runId)).toMatchObject({
        status: 'cancelled',
        jiraOutcome: { transitions: { cancelled: { state: 'transitioned' } } },
      });
    });

    it('failed: the issue moves after the failure comment, preferring the transition without a screen', async () => {
      await configure({ failedStatus: 'Blocked' });
      const { runId, issue } = await failed();
      await sweep.tick();
      expect(jira.commentsOn(issue.key)).toHaveLength(1);
      expect(jira.appliedOn(issue.key)).toEqual(['52']);
      const calls = jira.callsOn(issue.key);
      expect(calls.indexOf('addComment:' + issue.id)).toBeLessThan(calls.indexOf('transitionIssue:' + issue.id));
      expect(await detail(runId)).toMatchObject({
        status: 'failed',
        failureCode: 'agent_error',
        jiraOutcome: { failure: { state: 'posted' }, transitions: { failed: { state: 'transitioned' } } },
      });
    });

    it('failed: the issue still moves when the failure comment is given up on', async () => {
      await configure({ failedStatus: 'Blocked' });
      const { runId, issue } = await failed();
      jira.commentError = new JiraNotFoundError('Jira API 404 for /comment');
      await sweep.tick();
      expect(jira.commentsOn(issue.key)).toEqual([]);
      expect(jira.appliedOn(issue.key)).toEqual(['52']);
      expect(await detail(runId)).toMatchObject({
        jiraOutcome: { failure: { state: 'not_posted' }, transitions: { failed: { state: 'transitioned' } } },
      });
    });

    it('with no status set, no event makes a Jira call', async () => {
      const cancelledRun = await started();
      // Starting reads the issue; nothing after that may call Jira.
      const before = jira.callsOn(cancelledRun.issue.key).length;
      await sweep.tick();
      await api().post(`${runsBase()}/${cancelledRun.runId}/cancel`).set('Authorization', human(MEMBER)).expect(200);
      await sweep.tick();
      expect(jira.callsOn(cancelledRun.issue.key).slice(before)).toEqual([]);
      expect((await detail(cancelledRun.runId)).jiraOutcome).toEqual({});

      const failedRun = await failed();
      await sweep.tick();
      // The failure comment still goes out; nothing moves the issue.
      expect(jira.callsOn(failedRun.issue.key).filter((call) => call.includes('ransition'))).toEqual([]);
      expect((await detail(failedRun.runId)).jiraOutcome.transitions).toBeUndefined();
    });

    it('a status the issue has no transition to is a warning on the run, which goes on', async () => {
      await configure({ startedStatus: 'Archived' });
      const { runId, issue } = await started();
      await sweep.tick();
      expect(jira.appliedOn(issue.key)).toEqual([]);
      expect(await detail(runId)).toMatchObject({
        status: 'running',
        jiraOutcome: { transitions: { started: { state: 'warning' } } },
      });
      expect(await warnings(runId)).toEqual([expect.stringMatching(/No transition to Archived/)]);
    });

    it('an issue already in the status is skipped', async () => {
      await configure({ startedStatus: 'In Progress' });
      const { runId, issue } = await started();
      jira.issues.get(issue.key)!.statusId = STATUSES.inProgress.id;
      await sweep.tick();
      expect(jira.appliedOn(issue.key)).toEqual([]);
      expect(await detail(runId)).toMatchObject({
        jiraOutcome: { transitions: { started: { state: 'already_in_status' } } },
      });
    });

    it('an issue moved out of the configured projects is left unchanged, with a warning', async () => {
      await configure({ cancelledStatus: 'Won’t Do' });
      const { runId, issue } = await started();
      jira.issues.get(issue.key)!.project = 'OTHER';
      await api().post(`${runsBase()}/${runId}/cancel`).set('Authorization', human(MEMBER)).expect(200);
      await sweep.tick();
      expect(jira.appliedOn(issue.key)).toEqual([]);
      expect(await detail(runId)).toMatchObject({
        jiraOutcome: { transitions: { cancelled: { state: 'skipped' } } },
      });
      expect(await warnings(runId)).toEqual([expect.stringMatching(/moved out of the configured projects/)]);
    });

    it('a started transition still retrying when the run is cancelled never goes out after the cancelled one', async () => {
      await configure({ startedStatus: 'In Progress', cancelledStatus: 'Won’t Do' });
      const { runId, issue } = await started();
      // Every in-process try of the issue read is rate limited: the attempt fails and waits for the next claim.
      jira.rateLimitedReads = 4;
      await sweep.tick();
      expect((await detail(runId)).jiraOutcome.transitions.started).toMatchObject({ state: 'pending', attempts: 1 });

      await api().post(`${runsBase()}/${runId}/cancel`).set('Authorization', human(MEMBER)).expect(200);
      later(5);
      await sweep.tick();
      expect(jira.appliedOn(issue.key)).toEqual(['61']);
      expect(await detail(runId)).toMatchObject({
        jiraOutcome: { transitions: { started: { state: 'superseded' }, cancelled: { state: 'transitioned' } } },
      });
    });

    it('crashes after the failure comment and after the transition leave one comment and one transition', async () => {
      await configure({ failedStatus: 'Blocked' });
      const { runId, issue } = await failed();
      jira.crashAfterNextComment = true;
      jira.crashAfterNextTransition = true;
      await sweep.tick();
      expect(jira.commentsOn(issue.key)).toHaveLength(1);
      expect(jira.appliedOn(issue.key)).toEqual([]);

      later(5);
      await sweep.tick();
      expect(jira.appliedOn(issue.key)).toEqual(['52']);
      expect((await detail(runId)).jiraOutcome.transitions.failed.state).toBe('pending');

      later(5);
      await sweep.tick();
      later(5);
      await sweep.tick();
      expect(jira.commentsOn(issue.key)).toHaveLength(1);
      expect(jira.appliedOn(issue.key)).toEqual(['52']);
      expect(await detail(runId)).toMatchObject({
        status: 'failed',
        jiraOutcome: { failure: { state: 'posted' }, transitions: { failed: { state: 'already_in_status' } } },
      });
    });
  });

  describe('continuing a stopped run', () => {
    const continueRun = (runId: string, text?: string) =>
      api()
        .post(`${runsBase()}/${runId}/continue`)
        .set('Authorization', human(MEMBER))
        .send(text === undefined ? {} : { text });

    afterEach(async () => {
      await api()
        .put(`${runsBase()}/settings`)
        .set('Authorization', human(ADMIN))
        .send({ startedStatus: null, failedStatus: null, maxStartedRuns: 50 })
        .expect(200);
    });

    /** Scope accepted, then the implement turn fails the way a refused push does. */
    async function failedInImplement() {
      issueSeed += 1;
      const issue = jira.add({ key: `PROJ-${issueSeed}`, summary: `Export orders ${issueSeed}`, project: 'PROJ' });
      const started = await api()
        .post(runsBase())
        .set('Authorization', human(MEMBER))
        .send({ workflow: 'default', issueKey: issue.key, repositoryKeys: ['orders-api'] })
        .expect(201);
      const runId = started.body.id as string;
      const scopeTurn = await claimTurn();
      await turnCall(scopeTurn, 'propose-scope', proposal).expect(200);
      await complete(scopeTurn).expect(200);
      await api().post(`${runsBase()}/${runId}/specs/1/accept`).set('Authorization', human(MEMBER)).expect(200);
      await complete(await claimTurn(), {
        outcome: { kind: 'failed', code: 'github_error', reason: 'GitHub refused the push (Internal Server Error)' },
      }).expect(200);
      return { runId, issue };
    }

    async function done() {
      const { runId, issue, branch, turn } = await delivering();
      const reports = openPulls(branch);
      await complete(turn, { deliveries: reports }).expect(200);
      await sweep.tick();
      await sweep.tick();
      expect((await detail(runId)).status).toBe('done');
      return { runId, issue, branch, reports };
    }

    it('tells the continued run the answers saved on a round of questions that was closed with the run, once', async () => {
      const { runId } = await failedInImplement();
      const option = (label: string) => ({ label, description: `${label} layout` });
      const asked = (n: number) => ({
        question: `Which layout suits section ${n}?`,
        header: `Section ${n}`,
        options: [option('Compact'), option('Detailed')],
        multiSelect: false,
      });
      const stamp = { answeredBy: MEMBER.id, answeredAt: new Date().toISOString() };
      const closed = await prisma.cloudAgentRunQuestion.create({
        data: {
          workspaceId,
          runId,
          kind: 'clarification',
          phase: 'implement',
          state: 'cancelled',
          toolUseId: 'ask_questions:Round 2',
          questions: [asked(1), asked(2), asked(3)],
          answers: [
            { labels: ['Compact'], ...stamp },
            null,
            { labels: [], other: 'Neither:\nsee the notes', ...stamp },
          ],
          askedAt: new Date(),
        },
      });

      await continueRun(runId, 'Go on.').expect(200);
      const turn = await claimTurn();
      expect(turn.body.turn.inputText).toContain('Their message:\n\nGo on.');
      expect(
        turn.body.turn.inputText.endsWith(
          [
            '',
            'The questions of Round 2 were closed before all were answered. These are the answers saved, in the order of the file:',
            '1. Compact',
            '2.',
            '3. Neither: see the notes',
          ].join('\n'),
        ),
      ).toBe(true);
      expect((await prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id: closed.id } })).resumeTurnId).toBe(
        turn.id,
      );

      // A second continuation does not repeat them.
      await complete(turn, {
        outcome: { kind: 'failed', code: 'github_error', reason: 'GitHub refused the push (Internal Server Error)' },
      }).expect(200);
      await continueRun(runId, 'Again.').expect(200);
      expect((await claimTurn()).body.turn.inputText).not.toContain('were closed before all were answered');
    });

    it('hands the continued run the answers of a round whose resume turn never ran, in the words of the resume, once', async () => {
      const { runId } = await failedInImplement();
      const option = (label: string) => ({ label, description: `${label} layout` });
      const asked = (n: number) => ({
        question: `Which layout suits section ${n}?`,
        header: `Section ${n}`,
        options: [option('Compact'), option('Detailed')],
        multiSelect: false,
      });
      const stamp = { answeredBy: MEMBER.id, answeredAt: new Date().toISOString() };
      // Saved in part and handed to the run, which failed before any turn was queued for the answers.
      const handed = await prisma.cloudAgentRunQuestion.create({
        data: {
          workspaceId,
          runId,
          kind: 'clarification',
          phase: 'implement',
          state: 'answered',
          toolUseId: 'ask_questions:Round 2',
          questions: [asked(1), asked(2), asked(3)],
          answers: [
            { labels: ['Compact'], ...stamp },
            null,
            { labels: [], other: 'Neither:\nsee the notes', ...stamp },
          ],
          askedAt: new Date(),
          answeredAt: new Date(),
          answeredBy: MEMBER.id,
        },
      });

      await continueRun(runId, 'Go on.').expect(200);
      const turn = await claimTurn();
      expect(turn.body.turn.inputText).toContain('Their message:\n\nGo on.');
      expect(
        turn.body.turn.inputText.endsWith(
          [
            '',
            'The answers of Round 2 were saved before all its questions were answered. These are the answers saved so far to its 3 questions, in the order of the file:',
            '1. Compact',
            '2.',
            '3. Neither: see the notes',
            'A number with nothing after it has no answer yet.',
            'Continue where you stopped.',
          ].join('\n'),
        ),
      ).toBe(true);
      expect((await prisma.cloudAgentRunQuestion.findUniqueOrThrow({ where: { id: handed.id } })).resumeTurnId).toBe(
        turn.id,
      );

      // The turn that carried them ran, though it failed: a second continuation does not repeat them.
      await complete(turn, {
        outcome: { kind: 'failed', code: 'github_error', reason: 'GitHub refused the push (Internal Server Error)' },
      }).expect(200);
      await continueRun(runId, 'Again.').expect(200);
      expect((await claimTurn()).body.turn.inputText).not.toContain('were saved before all its questions');
    });

    it('a run failed in implement reopens with a fresh allowance and one implement turn carrying the failure and the text', async () => {
      const { runId } = await failedInImplement();
      await prisma.cloudAgentRun.update({
        where: { id: runId },
        data: { spendUsd: 30, unknownSpendTurns: 3, activeSeconds: 90_000 },
      });

      const res = await continueRun(runId, 'The push hit a GitHub outage; push again.').expect(200);
      expect(res.body).toMatchObject({
        status: 'running',
        phase: 'implement',
        failureCode: null,
        failureReason: null,
        finishedAt: null,
        continuations: 1,
        spend: { usd: 30, maxUsd: 55, unknownTurns: 0 },
      });
      const settings = await prisma.agentRunSettings.findUniqueOrThrow({ where: { workspaceId } });
      const reopened = await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: runId } });
      expect(reopened.maxActiveSeconds).toBe(90_000 + settings.maxActiveSeconds);
      const continued = (await events(runId)).find((event) => event.payload?.code === 'continued');
      expect(continued?.payload).toMatchObject({
        text: 'The push hit a GitHub outage; push again.',
        from: 'failed',
        by: MEMBER.id,
      });

      // Spent past the old cap, the turn is still claimed rather than failing the run on budget.
      const turn = await claimTurn();
      expect(turn.body.turn.kind).toBe('implement');
      expect(turn.body.turn.inputText).toContain(
        'failed (github_error): GitHub refused the push (Internal Server Error)',
      );
      expect(turn.body.turn.inputText).toContain('The push hit a GitHub outage; push again.');
      await complete(turn, { outcome: { kind: 'failed', code: 'github_error', reason: 'again' } }).expect(200);

      await continueRun(runId).expect(200);
      expect((await claimTurn()).body.turn.inputText).toContain('Continue where you stopped.');
    });

    it('a delivery failure goes back to implement with text, and retries delivery without; a scope failure resumes scope', async () => {
      const { runId, branch, turn } = await delivering({ status: 'partial', unmetCriteria: ['AC-7 needs staging'] });
      await complete(turn, { deliveries: openPulls(branch) }).expect(200);
      expect((await detail(runId)).failureCode).toBe('incomplete_result');

      await continueRun(runId, 'AC-7 is checked after the merge; submit complete.').expect(200);
      const implement = await claimTurn();
      expect(implement.body.turn.kind).toBe('implement');
      expect(implement.body.turn.inputText).toContain('are updated, not reopened');
      await turnCall(implement, 'submit-result', {
        status: 'partial',
        summary: 'Still partial.',
        repositories: [{ key: 'orders-api', summary: 'Export' }],
        unmetCriteria: ['AC-7 needs staging'],
      }).expect(200);
      await complete(implement).expect(200);
      const delivery = await claimTurn();
      await complete(delivery, { deliveries: openPulls(branch) }).expect(200);
      expect((await detail(runId)).status).toBe('failed');

      await continueRun(runId).expect(200);
      expect(await detail(runId)).toMatchObject({ status: 'delivering', phase: 'delivery' });
      const retried = await claimTurn();
      expect(retried.body.turn).toMatchObject({ kind: 'delivery', inputText: null });
      await complete(retried, { deliveries: openPulls(branch) }).expect(200);

      issueSeed += 1;
      const issue = jira.add({ key: `PROJ-${issueSeed}`, summary: 'Scope failure', project: 'PROJ' });
      const started = await api()
        .post(runsBase())
        .set('Authorization', human(MEMBER))
        .send({ workflow: 'default', issueKey: issue.key, repositoryKeys: ['orders-api'] })
        .expect(201);
      await complete(await claimTurn(), {
        outcome: { kind: 'failed', code: 'agent_error', reason: 'The model was unavailable.' },
      }).expect(200);
      await continueRun(started.body.id as string).expect(200);
      expect((await claimTurn()).body.turn.kind).toBe('scope');
    });

    it('a done run goes back to implement with the review, is delivered into the same pull request, and gets its own Jira comment', async () => {
      await api()
        .put(`${runsBase()}/settings`)
        .set('Authorization', human(ADMIN))
        .send({ startedStatus: 'In Progress' })
        .expect(200);
      const { runId, issue, branch, reports } = await done();
      const first = jira.commentsOn(issue.key);
      expect(first).toHaveLength(1);
      // A person marked the pull requests ready for review.
      for (const report of reports) {
        const name = report.key === 'orders-api' ? 'example-org/orders-api' : 'example-org/billing-api';
        github.add(name, { number: report.pullRequest!.number, headRepo: name, headRef: branch, draft: false });
      }

      await continueRun(runId, 'Read the PR comments and fix them.').expect(200);
      expect(await detail(runId)).toMatchObject({
        status: 'running',
        jiraOutcome: { transitions: { started: { state: 'pending' } } },
      });
      const implement = await claimTurn();
      expect(implement.body.turn.inputText).toContain('read_pr_feedback');
      expect(implement.body.turn.inputText).toContain(
        `https://github.com/example-org/orders-api/pull/${reports[1]!.pullRequest!.number}`,
      );
      await turnCall(implement, 'submit-result', {
        summary: 'Addressed the review.',
        repositories: [
          { key: 'orders-api', summary: 'Renamed the column' },
          { key: 'billing-api', summary: 'Unchanged' },
        ],
      }).expect(200);
      await complete(implement, { repositories: [pushed('orders-api'), pushed('billing-api')] }).expect(200);
      await complete(await claimTurn(), { deliveries: reports }).expect(200);
      await sweep.tick();
      await sweep.tick();

      const redelivered = await detail(runId);
      expect(redelivered).toMatchObject({ status: 'done', continuations: 1 });
      expect(redelivered.pullRequests.map((pull: { draft: boolean }) => pull.draft)).toEqual([false, false]);
      const comments = jira.commentsOn(issue.key);
      expect(comments).toHaveLength(2);
      expect(commentHasMarker(comments[1]!.body, runMarker(runId, 'done', 1))).toBe(true);
      expect(commentHasMarker(comments[0]!.body, runMarker(runId, 'done', 1))).toBe(false);
    });

    it('a delivered run whose watched check failed continues by itself with the failure as its input, up to the allowed number of times', async () => {
      await api()
        .put(`${runsBase()}/settings`)
        .set('Authorization', human(ADMIN))
        .send({ autoContinueChecks: ['test*'], maxAutoContinuations: 1 })
        .expect(200);
      const { runId, reports } = await done();
      const number = reports[1]!.pullRequest!.number;
      // Runs delivered by earlier tests share the fake's checks; only this one is watched.
      await prisma.cloudAgentRun.updateMany({
        where: { workspaceId, id: { not: runId } },
        data: { autoContinue: { stopped: true } },
      });

      // Nothing failed yet, and a failure outside the patterns is not the agent's to fix.
      github.checks.set('example-org/orders-api', [{ name: 'sync-env', status: 'completed', conclusion: 'failure' }]);
      await autoContinue.tick(workspaceId);
      expect((await detail(runId)).status).toBe('done');
      // The poll is stamped, so the least recently checked runs come first next time.
      expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: runId } })).autoContinue).toMatchObject({
        checkedAt: expect.any(String),
      });

      github.checks.set('example-org/orders-api', [{ name: 'tests', status: 'completed', conclusion: 'failure' }]);
      await autoContinue.tick(workspaceId);
      expect(await detail(runId)).toMatchObject({ status: 'running', continuations: 1 });
      const continued = (await events(runId)).find((event) => event.payload.code === 'continued');
      expect(continued?.payload).toMatchObject({ by: null, from: 'done' });
      const implement = await claimTurn();
      expect(implement.body.turn.inputText).toContain('continued automatically');
      expect(implement.body.turn.inputText).toContain(`orders-api #${number}: checks failed on ccccccc: tests`);

      await turnCall(implement, 'submit-result', {
        summary: 'Fixed the test.',
        repositories: [
          { key: 'orders-api', summary: 'Fixed' },
          { key: 'billing-api', summary: 'Unchanged' },
        ],
      }).expect(200);
      await complete(implement, { repositories: [pushed('orders-api'), pushed('billing-api')] }).expect(200);
      await complete(await claimTurn(), { deliveries: reports }).expect(200);
      await sweep.tick();
      await sweep.tick();
      expect((await detail(runId)).status).toBe('done');

      // The check still fails, but the run used its one automatic continuation: a person decides now.
      await autoContinue.tick(workspaceId);
      expect(await detail(runId)).toMatchObject({ status: 'done', continuations: 1 });
      github.checks.clear();
    });

    it('a failed run whose pull request was merged meanwhile is refused; a long multibyte message keeps the event', async () => {
      const { runId, branch, turn } = await delivering({ status: 'partial', unmetCriteria: ['AC-7 needs staging'] });
      const reports = openPulls(branch);
      await complete(turn, { deliveries: reports }).expect(200);
      github.add('example-org/orders-api', {
        number: reports[1]!.pullRequest!.number,
        headRepo: 'example-org/orders-api',
        headRef: branch,
        merged: true,
        state: 'closed',
      });
      expect((await continueRun(runId, 'fix').expect(409)).body.code).toBe('PULL_REQUEST_CLOSED');

      const { runId: failedId } = await failedInImplement();
      await continueRun(failedId, '漢'.repeat(6_000)).expect(200);
      const continued = (await events(failedId)).find((event) => event.payload?.code === 'continued');
      expect(continued?.payload).toMatchObject({ from: 'failed', failureCode: 'github_error' });
      expect(continued?.payload.text).toMatch(/^漢+ \[…\]$/);
    });

    it('a continued run waits in the queue for a free slot, then starts in its phase', async () => {
      const { runId } = await failedInImplement();
      await api()
        .put(`${runsBase()}/settings`)
        .set('Authorization', human(ADMIN))
        .send({ maxStartedRuns: 1 })
        .expect(200);
      issueSeed += 1;
      const other = jira.add({ key: `PROJ-${issueSeed}`, summary: 'Holds the slot', project: 'PROJ' });
      await api()
        .post(runsBase())
        .set('Authorization', human(MEMBER))
        .send({ workflow: 'default', issueKey: other.key, repositoryKeys: ['orders-api'] })
        .expect(201);

      expect((await continueRun(runId, 'Push again.').expect(200)).body.status).toBe('queued');
      const holder = await claimTurn();
      expect(holder.body.run.issueKey).toBe(other.key);
      await complete(holder, { outcome: { kind: 'failed', code: 'agent_error', reason: 'Done holding' } }).expect(200);
      // The continued run's turn is queued, but not handed out while the run waits for a slot.
      await api()
        .post(`${runnerBase()}/claim`)
        .set('Authorization', `Bearer ${runnerToken}`)
        .send({ protocolVersion: RUNNER_PROTOCOL_VERSION, versions: VERSIONS })
        .expect(204);

      await runs.promote(workspaceId, await prisma.agentRunSettings.findUniqueOrThrow({ where: { workspaceId } }));
      expect((await detail(runId)).status).toBe('running');
      const turn = await claimTurn();
      expect(turn.body.turn).toMatchObject({ kind: 'implement', inputText: expect.stringContaining('Push again.') });
    });

    it('a continue while the failure comment is out drops that outcome; the continuation’s own failure gets its comment and transition', async () => {
      await api()
        .put(`${runsBase()}/settings`)
        .set('Authorization', human(ADMIN))
        .send({ startedStatus: 'In Progress', failedStatus: 'Blocked' })
        .expect(200);
      const { runId, issue } = await failedInImplement();
      jira.duringNextComment = async () => {
        await continueRun(runId, 'Try again.').expect(200);
      };
      await sweep.tick();
      expect(jira.commentsOn(issue.key)).toHaveLength(1);
      const reopened = await detail(runId);
      expect(reopened.status).toBe('running');
      expect(reopened.jiraOutcome.failure).toBeUndefined();
      expect(reopened.jiraOutcome.transitions.failed).toBeUndefined();

      later(1);
      await sweep.tick();
      expect(jira.appliedOn(issue.key)).toEqual(['41']);

      await complete(await claimTurn(), {
        outcome: { kind: 'failed', code: 'github_error', reason: 'Refused again' },
      }).expect(200);
      later(1);
      await sweep.tick();
      later(1);
      await sweep.tick();
      const comments = jira.commentsOn(issue.key);
      expect(comments).toHaveLength(2);
      expect(commentHasMarker(comments[1]!.body, runMarker(runId, 'failure', 1))).toBe(true);
      expect(jira.appliedOn(issue.key)).toEqual(['41', '52']);
    });

    it('refuses without changing the run: running, cancelled, no text on done, a merged pull request, an open or newer run', async () => {
      issueSeed += 1;
      const issue = jira.add({ key: `PROJ-${issueSeed}`, summary: 'Refusals', project: 'PROJ' });
      const running = await api()
        .post(runsBase())
        .set('Authorization', human(MEMBER))
        .send({ workflow: 'default', issueKey: issue.key, repositoryKeys: ['orders-api'] })
        .expect(201);
      const runningId = running.body.id as string;
      expect((await continueRun(runningId, 'go').expect(409)).body.code).toBe('RUN_NOT_CONTINUABLE');
      expect(await detail(runningId)).toMatchObject({ status: 'running', continuations: 0 });
      await api().post(`${runsBase()}/${runningId}/cancel`).set('Authorization', human(MEMBER)).expect(200);
      expect((await continueRun(runningId, 'go').expect(409)).body.code).toBe('RUN_NOT_CONTINUABLE');
      expect(await detail(runningId)).toMatchObject({ status: 'cancelled', continuations: 0 });

      const { runId: doneId, branch, reports } = await done();
      expect((await continueRun(doneId).expect(400)).body.code).toBe('TEXT_REQUIRED');
      github.add('example-org/orders-api', {
        number: reports[1]!.pullRequest!.number,
        headRepo: 'example-org/orders-api',
        headRef: branch,
        merged: true,
        state: 'closed',
      });
      expect((await continueRun(doneId, 'fix').expect(409)).body.code).toBe('PULL_REQUEST_CLOSED');
      expect(await detail(doneId)).toMatchObject({ status: 'done', continuations: 0 });

      const { runId: failedId } = await failedInImplement();
      const rerun = await api().post(`${runsBase()}/${failedId}/rerun`).set('Authorization', human(MEMBER));
      expect((await continueRun(failedId).expect(409)).body.code).toBe('ACTIVE_RUN_EXISTS');
      await api().post(`${runsBase()}/${rerun.body.id}/cancel`).set('Authorization', human(MEMBER)).expect(200);
      expect((await continueRun(failedId).expect(409)).body.code).toBe('RUN_SUPERSEDED');
      expect(await detail(failedId)).toMatchObject({ status: 'failed', continuations: 0 });
    });
  });

  describe('a run started from an input', () => {
    const NO_ISSUE: WorkflowShape = {
      ...DEFAULT_WORKFLOW,
      id: 'link-to-pull-requests',
      title: 'Link to pull requests',
      input: { fields: [{ name: 'link', type: 'url', label: 'Source link', required: true }] },
      issue: false,
    };
    const ONE_PHASE: WorkflowShape = {
      ...NO_ISSUE,
      id: 'link-to-patch',
      title: 'Link to patch',
      phases: [{ id: 'implement', gate: 'none' }],
    } as WorkflowShape;
    const OWN = advertising({ runner: '0.0.1-test', sdk: '0.3.285' }, [DEFAULT_WORKFLOW, NO_ISSUE, ONE_PHASE]);
    const INPUT = { link: 'https://docs.example.com/exports' };

    beforeAll(async () => {
      await advertiseWorkflows(prisma, workspaceId, [DEFAULT_WORKFLOW, NO_ISSUE, ONE_PHASE]);
    });

    const start = async (workflow: WorkflowShape, body: Record<string, unknown> = {}) =>
      (
        await api()
          .post(runsBase())
          .set('Authorization', human(MEMBER))
          .send({ workflow: workflow.id, input: INPUT, ...body })
          .expect(201)
      ).body as { id: string; branch: string };

    /** One phase: the agent asks for its repository, pushes it and submits; the delivery turn is claimed. */
    async function patched(run: { id: string }, before: (turn: Turn) => Promise<unknown>) {
      const turn = await claimTurn(OWN);
      await before(turn);
      const added = await turnCall(turn, 'request-repo', { key: 'orders-api', reason: 'Owns the export' }).expect(200);
      expect(added.body.state).toBe('added');
      const result = { summary: 'Fixed.', repositories: [{ key: 'orders-api', summary: 'Header fixed' }] };
      expect((await turnCall(turn, 'submit-result', result).expect(200)).body.accepted).toBe(true);
      await turnCall(turn, 'branches', { repository: 'orders-api' }).expect(200);
      await complete(turn, { repositories: [pushed('orders-api')] }).expect(200);
      expect((await detail(run.id)).status).toBe('delivering');
      return claimTurn(OWN);
    }

    function openPull(branch: string): DeliveryReport[] {
      issueSeed += 1;
      const number = issueSeed * 10 + 2;
      github.add('example-org/orders-api', { number, headRepo: 'example-org/orders-api', headRef: branch });
      return [opened('orders-api', number)];
    }

    it('without an issue, delivers pull requests titled by the accepted scope alone and is done with nothing written to Jira', async () => {
      const reads = jira.reads;
      const calls = jira.calls.length;
      const run = await start(NO_ISSUE);
      expect(run.branch).toBe(`coredoc/run-${run.id.slice(0, 8)}`);
      const scope = await claimTurn(OWN);
      expect(scope.body).toMatchObject({ run: { id: run.id, issueKey: null }, prd: null });
      await turnCall(scope, 'propose-scope', proposal).expect(200);
      await complete(scope).expect(200);
      await api().post(`${runsBase()}/${run.id}/specs/1/accept`).set('Authorization', human(MEMBER)).expect(200);
      const implement = await claimTurn(OWN);
      const result = {
        summary: 'Added the orders export.',
        repositories: [
          { key: 'orders-api', summary: 'Export endpoint, as OPS-9 asked' },
          { key: 'billing-api', summary: 'Invoice columns' },
        ],
      };
      expect((await turnCall(implement, 'submit-result', result).expect(200)).body.accepted).toBe(true);
      for (const key of ['orders-api', 'billing-api']) {
        await turnCall(implement, 'branches', { repository: key }).expect(200);
      }
      await complete(implement, { repositories: [pushed('orders-api'), pushed('billing-api')] }).expect(200);

      const turn = await claimTurn(OWN);
      expect(turn.body.turn.kind).toBe('delivery');
      const pulls = turn.body.delivery.pullRequests as Array<{ key: string; title: string; body: string }>;
      expect(pulls.map(({ key, title }) => [key, title])).toEqual([
        ['billing-api', 'Order exports'],
        ['orders-api', 'Order exports'],
      ]);
      expect(pulls[1]!.body).toContain(`OPS${NB}9`);

      issueSeed += 1;
      await complete(turn, { deliveries: openPulls(run.branch) }).expect(200);
      const done = await detail(run.id);
      expect(done).toMatchObject({ status: 'done', issueKey: null, failureCode: null });
      expect(done.pullRequests).toHaveLength(2);
      expect(done.jiraOutcome.done).toBeUndefined();
      await sweep.tick();
      expect((await detail(run.id)).status).toBe('done');
      expect(jira.reads).toBe(reads);
      expect(jira.calls.length).toBe(calls);
    });

    it('in one phase without an issue, titles the pull request by the run’s title and is done once it is recorded', async () => {
      const run = await start(ONE_PHASE, { scopeAcceptancePolicy: 'automatic' });
      const turn = await patched(run, (first) =>
        turnCall(first, 'title', { title: 'Fix the export header' }).expect(200),
      );
      expect(turn.body.delivery.pullRequests).toEqual([
        expect.objectContaining({ key: 'orders-api', title: 'Fix the export header' }),
      ]);
      await complete(turn, { deliveries: openPull(run.branch) }).expect(200);
      expect(await detail(run.id)).toMatchObject({ status: 'done', issueKey: null });
    });

    it('titles the pull request of a run nobody named by its workflow', async () => {
      const run = await start(ONE_PHASE, { scopeAcceptancePolicy: 'automatic' });
      const turn = await patched(run, async () => undefined);
      expect(turn.body.delivery.pullRequests[0].title).toBe('Link to patch');
    });

    it('ends a run that attached an issue before delivery as a run of that issue: with the done comment', async () => {
      issueSeed += 1;
      const issue = jira.add({ key: `PROJ-${issueSeed}`, summary: 'Export header', project: 'PROJ' });
      const run = await start(ONE_PHASE, { scopeAcceptancePolicy: 'automatic' });
      const turn = await patched(run, (first) => turnCall(first, 'attach-issue', { issueKey: issue.key }).expect(200));
      expect(turn.body.delivery.pullRequests[0].title).toBe(issue.key);
      await complete(turn, { deliveries: openPull(run.branch) }).expect(200);
      expect((await detail(run.id)).status).toBe('delivering');
      await sweep.tick();
      await sweep.tick();
      expect(await detail(run.id)).toMatchObject({ status: 'done', jiraOutcome: { done: { state: 'posted' } } });
      expect(jira.commentsOn(issue.key)).toHaveLength(1);
    });
  });
});
