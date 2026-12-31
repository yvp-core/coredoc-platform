import { seedMembers } from '../../database/seed-members.test-support.js';
import '../../config/load-env.js';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AssignSubscriptionKeyResponse,
  RUNNER_LEASE_HEADER,
  RUNNER_PROTOCOL_VERSION,
  type SubscriptionKeyStatus,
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
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe.skipIf(!TEST_DATABASE_URL)('cloud agent runs: subscription keys (PostgreSQL integration)', () => {
  let prisma: PrismaClient;
  let pool: ReturnType<typeof buildPrismaAdapter>;
  let previousDatabaseUrl: string | undefined;
  let previousEncryptionKey: string | undefined;
  let app: INestApplication;
  let sweep: CloudAgentRunSweep;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let runnerToken: string;
  let tokenId: string;
  let issueSeed = 0;
  const jira = new FakeJira();
  const archives = new InMemoryArchiveStore();
  const slack = {
    users: new Map<string, string>(),
    sent: [] as Array<{ channel: string; text: string }>,
    refused: new Set<string>(),
    async lookupUserByEmail(email: string) {
      return this.users.get(email) ?? null;
    },
    async postMessage(channel: string, text: string) {
      if (this.refused.has(channel)) throw new SlackError('not_in_channel', false);
      this.sent.push({ channel, text });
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
      data: { name: `cark-${RUN}`, slug: `cark-${RUN}`, deliveryEnabled: true },
    });
    workspaceId = workspace.id;
    await seedMembers(prisma, [
      { workspaceId, userId: ADMIN.id, email: ADMIN.email, role: 'admin' },
      { workspaceId, userId: MEMBER.id, email: MEMBER.email, role: 'member' },
      { workspaceId, userId: CONSULTANT.id, email: CONSULTANT.email, role: 'consultant' },
    ]);
    const other = await prisma.workspace.create({ data: { name: `cark-other-${RUN}`, slug: `cark-other-${RUN}` } });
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
      .send({ takeOverOwnership: true, maxStartedRuns: 50 })
      .expect(200);
    const minted = await api()
      .post(`/api/v1/workspaces/${workspaceId}/tokens`)
      .set('Authorization', human(ADMIN))
      .send({ name: 'keys-runner', scope: 'agent-runner' })
      .expect(201);
    runnerToken = minted.body.token as string;
    tokenId = minted.body.id as string;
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
    slack.refused = new Set();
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

  function turnCall(turn: { id: string; lease: string }, path: string, body: unknown) {
    return api()
      .post(`${runnerBase()}/turns/${turn.id}/${path}`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .set(RUNNER_LEASE_HEADER, turn.lease)
      .send(body as object);
  }

  const used = (utilization: number) => ({ utilization, resetsAt: new Date(now.getTime() + 5 * DAY).toISOString() });
  const key = (label: string, overrides: Partial<SubscriptionKeyStatus> = {}): SubscriptionKeyStatus => ({
    label,
    active: false,
    exhaustedUntil: null,
    fiveHour: used(0),
    sevenDay: used(0),
    checkedAt: now.toISOString(),
    ...overrides,
  });

  async function claimTurn(keys?: SubscriptionKeyStatus[]) {
    const res = await api()
      .post(`${runnerBase()}/claim`)
      .set('Authorization', `Bearer ${runnerToken}`)
      .send({
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        versions: { ...VERSIONS, ...(keys ? { subscriptionKeys: keys } : {}) },
      });
    return { id: res.body.turn?.id as string, lease: res.body.lease?.token as string };
  }

  async function startTurn(keys: SubscriptionKeyStatus[]) {
    await startRun();
    return claimTurn(keys);
  }

  const assign = async (turn: { id: string; lease: string }, keys: SubscriptionKeyStatus[], model?: string) =>
    (await turnCall(turn, 'subscription-key', { model: model ?? null, keys }).expect(200))
      .body as AssignSubscriptionKeyResponse;

  const settingsView = async () =>
    (await api().get(`${runsBase()}/settings`).set('Authorization', human(MEMBER)).expect(200)).body;

  describe('assigning a key', () => {
    it('gives runners that ask at the same moment different keys, least used first', async () => {
      const keys = [key('a', { fiveHour: used(50) }), key('b', { sevenDay: used(20) }), key('c'), key('d')];
      const turns = [await startTurn(keys), await startTurn(keys), await startTurn(keys)];
      const labels = (await Promise.all(turns.map((turn) => assign(turn, keys)))).map(({ label }) => label);

      expect([...labels].sort()).toEqual(['b', 'c', 'd']);
      const shown = (await settingsView()).runnerTokens[0].versions.subscriptionKeys;
      expect(shown.map((shownKey: SubscriptionKeyStatus) => shownKey.active)).toEqual([false, true, true, true]);
    });

    it('takes the least used key when all are in use, and frees one when its lease has expired', async () => {
      const keys = [key('a', { fiveHour: used(60) }), key('b', { fiveHour: used(10) })];
      const [first, second, third] = [await startTurn(keys), await startTurn(keys), await startTurn(keys)];
      expect((await assign(first!, keys)).label).toBe('b');
      expect((await assign(second!, keys)).label).toBe('a');
      expect((await assign(third!, keys)).label).toBe('b');

      now = new Date(now.getTime() + 5 * MINUTE);
      const fresh = [key('a', { fiveHour: used(60) }), key('b', { fiveHour: used(10) })];
      const later = await startTurn(fresh);
      expect((await assign(later, fresh)).label).toBe('b');
    });

    it('keeps a key one runner was refused from the others, and says when it is back', async () => {
      const keys = [key('a'), key('b', { fiveHour: used(90) })];
      const [first, second] = [await startTurn(keys), await startTurn(keys)];
      expect((await assign(first!, keys)).label).toBe('a');
      const until = new Date(now.getTime() + HOUR).toISOString();
      const refused = [key('a', { exhaustedUntil: until, exhaustedSince: now.toISOString() }), keys[1]!];
      expect((await assign(first!, refused)).label).toBe('b');

      // The second runner has just started: it knows nothing of the refusal.
      const blank = { fiveHour: null, sevenDay: null, checkedAt: null };
      const answer = await assign(second!, [key('a', blank), key('b', blank)]);
      expect(answer.label).toBe('b');
      expect(answer.keys[0]).toMatchObject({ label: 'a', exhaustedUntil: until, exhaustedSince: now.toISOString() });
    });

    it('has no key for a model whose own window is full on every key, but one for another model', async () => {
      const keys = [key('a', { models: [{ name: 'Fable', ...used(100) }] })];
      const turn = await startTurn(keys);
      expect((await assign(turn, keys, 'claude-fable-5-2')).label).toBeNull();
      expect((await assign(turn, keys, 'claude-opus-5-6')).label).toBe('a');
    });

    it('refuses a lost lease and a person', async () => {
      const keys = [key('a')];
      const turn = await startTurn(keys);
      await turnCall({ ...turn, lease: crypto.randomUUID() }, 'subscription-key', { model: null, keys }).expect(409);
      await api()
        .post(`${runnerBase()}/turns/${turn.id}/subscription-key`)
        .set('Authorization', human(ADMIN))
        .set(RUNNER_LEASE_HEADER, turn.lease)
        .send({ model: null, keys })
        .expect(403);
    });
  });

  describe('alerts', () => {
    const alertsBase = () => `${runsBase()}/key-alerts`;
    const configure = (body: Record<string, unknown>) =>
      api().put(`${runsBase()}/settings`).set('Authorization', human(ADMIN)).send(body);
    const view = async () => (await api().get(alertsBase()).set('Authorization', human(MEMBER)).expect(200)).body;
    const accept = (authorization: string) =>
      api().post(`${alertsBase()}/${tokenId}/accept`).set('Authorization', authorization);
    const report = (fiveHour: number, fable = 0) =>
      claimTurn([key('a', { fiveHour: used(fiveHour), models: [{ name: 'Fable', ...used(fable) }] })]);
    const advance = async (ms: number) => {
      now = new Date(now.getTime() + ms);
      await sweep.tick();
    };

    beforeEach(async () => {
      await configure({
        keyAlertMode: 'average',
        keyAlertFiveHourPercent: 80,
        keyAlertSevenDayPercent: 80,
        keyAlertRecipients: ['#agent-keys', MEMBER.email],
      }).expect(200);
    });

    it('sends to the channel and the person once, also when several processes sweep at once', async () => {
      await report(85);
      await Promise.all([sweep.tick(), sweep.tick(), sweep.tick()]);

      expect(slack.sent.map(({ channel }) => channel)).toEqual(['#agent-keys', 'U_MEMBER']);
      expect(slack.sent[0]!.text).toContain('*5-hour limit*: 85% used on average (alert at 80%)');
      expect(slack.sent[0]!.text).toMatch(/\/w\/cark-[a-z0-9]+\/key-alerts$/);
      expect(await view()).toMatchObject({
        sending: true,
        runners: [
          { tokenId, name: 'keys-runner', limits: [{ id: 'fiveHour', alerting: true, silencedUntil: null }, {}, {}] },
        ],
      });
    });

    it('repeats every ten minutes until a member who is no admin accepts, then is silent for seven hours', async () => {
      await report(85);
      await sweep.tick();
      await advance(10 * MINUTE);
      expect(slack.sent).toHaveLength(4);

      const accepted = await accept(human(MEMBER)).expect(200);
      const silencedUntil = new Date(now.getTime() + 7 * HOUR).toISOString();
      expect(accepted.body.runners[0].limits[0]).toMatchObject({ silencedUntil, acceptedBy: MEMBER.email });
      await advance(6 * HOUR);
      expect(slack.sent).toHaveLength(4);
      await advance(HOUR);
      expect(slack.sent).toHaveLength(6);
    });

    it('sends for the model limit that crosses during a silence', async () => {
      await report(85);
      await sweep.tick();
      await accept(human(MEMBER)).expect(200);
      slack.sent = [];
      now = new Date(now.getTime() + HOUR);
      await report(85, 95);
      await sweep.tick();

      expect(slack.sent[0]!.text).toContain('*Fable weekly limit*: 95%');
      expect(slack.sent[0]!.text).not.toContain('*5-hour limit*');
    });

    it('stops once keys are added, and stays quiet with no recipients', async () => {
      await report(85);
      await sweep.tick();
      slack.sent = [];
      await claimTurn([key('a', { fiveHour: used(85) }), key('new', { fiveHour: null, checkedAt: null })]);
      await advance(10 * MINUTE);
      expect(slack.sent).toEqual([]);

      await configure({ keyAlertRecipients: [] }).expect(200);
      await report(99);
      await advance(10 * MINUTE);
      expect(slack.sent).toEqual([]);
      expect(await view()).toMatchObject({
        sending: false,
        runners: [{ limits: [{ over: true, alerting: false }, {}, {}] }],
      });
    });

    it('sends to the others when Slack refuses one recipient, and shows why until a send succeeds', async () => {
      slack.refused.add('#agent-keys');
      await report(85);
      await sweep.tick();
      expect(slack.sent.map(({ channel }) => channel)).toEqual(['U_MEMBER']);
      expect((await view()).runners[0].sendError).toBe('#agent-keys: Slack refused it (not_in_channel)');

      slack.refused.clear();
      await advance(10 * MINUTE);
      expect((await view()).runners[0].sendError).toBeNull();
    });

    it('is closed to a consultant, a runner token and another workspace', async () => {
      await report(85);
      await sweep.tick();
      for (const authorization of [human(CONSULTANT), human(OUTSIDER), `Bearer ${runnerToken}`]) {
        await accept(authorization).expect(403);
        await api().get(alertsBase()).set('Authorization', authorization).expect(403);
      }
      await api()
        .post(`/api/v1/workspaces/${otherWorkspaceId}/cloud-agent-runs/key-alerts/${tokenId}/accept`)
        .set('Authorization', human(OUTSIDER))
        .expect(404);
      expect((await view()).runners[0].limits[0]).toMatchObject({ alerting: true, silencedUntil: null });
    });

    it('refuses settings that name no valid recipient or percentage', async () => {
      await configure({ keyAlertRecipients: ['agent-keys'] }).expect(400);
      await configure({ keyAlertRecipients: ['<!channel>'] }).expect(400);
      await configure({ keyAlertFiveHourPercent: 0 }).expect(400);
      await configure({ keyAlertRecipients: ['C0123ABCDEF', 'C0123ABCDEF'] }).expect(200);
      expect(await settingsView()).toMatchObject({ keyAlertRecipients: ['C0123ABCDEF'] });
    });
  });
});
