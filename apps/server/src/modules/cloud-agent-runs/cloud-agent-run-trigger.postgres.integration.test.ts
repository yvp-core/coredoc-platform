import { seedMembers } from '../../database/seed-members.test-support.js';
import '../../config/load-env.js';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ToolAccess } from '@coredoc/core/agent-runner';
import { AuthService } from '../../auth/auth.service.js';
import { STORAGE_CONFIG, configFromEnv } from '../../config/app-config.js';
import { ControlPlaneService } from '../../database/control-plane.service.js';
import { buildPrismaAdapter } from '../../database/create-prisma-client.js';
import { encrypt } from '../../database/encryption.js';
import { PrismaService } from '../../database/prisma.service.js';
import { PrismaClient } from '../../generated/prisma/client.js';
import { type JiraClient, type JiraIssue, JiraNotFoundError, type JiraSearchOptions } from '../delivery/jira-client.js';
import { JIRA_CLIENT_FACTORY, type JiraClientFactory } from '../delivery/jira-importer.service.js';
import { LicenseService } from '../license/license.service.js';
import { graphRepoHashOf } from '../repos/repo-intent-identity.js';
import { CloudAgentRunTriggerCron } from './cloud-agent-run-trigger.cron.js';
import { statusTriggerJql } from './cloud-agent-run-trigger.service.js';
import { CloudAgentRunsController } from './cloud-agent-runs.controller.js';
import { CLOUD_AGENT_RUN_ARCHIVE_STORE } from './cloud-agent-run-archive.store.js';
import { cloudAgentRunsCoreProviders, CLOUD_AGENT_RUNS_CLOCK } from './cloud-agent-runs.module.js';
import {
  advertiseWorkflows,
  DEFAULT_WORKFLOW,
  InMemoryArchiveStore,
  setAgentRunsEnabled,
} from './cloud-agent-runs.test-support.js';

const TEST_DATABASE_URL = process.env.CLOUD_AGENT_RUNS_TEST_DATABASE_URL ?? '';
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const ENCRYPTION_KEY = randomBytes(32).toString('hex');

const OWNER = { id: `${RUN}-owner`, email: 'owner@example.com' };
const ADMIN = { id: `${RUN}-admin`, email: 'admin@example.com' };
const MEMBER = { id: `${RUN}-member`, email: 'member@example.com' };
const OTHER_MEMBER = { id: `${RUN}-member2`, email: 'member2@example.com' };
const USERS = [OWNER, ADMIN, MEMBER, OTHER_MEMBER];

interface FakeIssue {
  id: string;
  key: string;
  labels: string[];
  type?: string;
  status?: string;
}

class FakeJira {
  issues: FakeIssue[] = [];
  /** A search for this status fails, as Jira refuses a status it does not know. */
  refusedStatus: string | null = null;
  /** A search answers this many issues and a token for the rest, as Jira does past its page cap; null answers all. */
  batchSize: number | null = null;
  searches: Array<{ jql: string; fields: string[]; options: JiraSearchOptions }> = [];

  client(): JiraClient {
    return {
      // A manual start reads the issue; an issue not listed here still exists, with an id equal to its key.
      getIssue: async (idOrKey: string) => {
        if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(idOrKey) && !this.issues.some((issue) => issue.id === idOrKey)) {
          throw new JiraNotFoundError(`Jira API 404 for /issue/${idOrKey}`);
        }
        const issue = this.issues.find((candidate) => candidate.key === idOrKey || candidate.id === idOrKey) ?? {
          id: idOrKey,
          key: idOrKey,
          labels: [],
        };
        return {
          id: issue.id,
          key: issue.key,
          fields: {
            summary: `Summary of ${issue.key}`,
            labels: issue.labels,
            project: { key: issue.key.split('-')[0] },
          },
        };
      },
      searchIssues: async (jql: string, fields: string[], options: JiraSearchOptions = {}) => {
        this.searches.push({ jql, fields, options });
        const projects = /project in \(([^)]*)\)/
          .exec(jql)?.[1]
          ?.match(/"([^"]+)"/g)
          ?.map((p) => p.slice(1, -1));
        const label = /labels = "([^"]+)"/.exec(jql)?.[1];
        const status = /status = "([^"]+)"/.exec(jql)?.[1];
        if (status && status === this.refusedStatus)
          throw new Error(`Jira API 400: the status "${status}" does not exist`);
        const types = /issuetype in \(([^)]*)\)/
          .exec(jql)?.[1]
          ?.match(/"([^"]+)"/g)
          ?.map((t) => t.slice(1, -1));
        const matches = (issue: FakeIssue) =>
          status ? issue.status === status && types?.includes(issue.type ?? '') : label && issue.labels.includes(label);
        const items: JiraIssue[] = this.issues
          .filter((issue) => projects?.includes(issue.key.split('-')[0]!) && matches(issue))
          .map((issue) => ({
            id: issue.id,
            key: issue.key,
            fields: { summary: `Summary of ${issue.key}`, labels: issue.labels, updated: '2026-10-10T08:00:00.000Z' },
          }));
        if (this.batchSize === null) return { items, nextPageToken: null };
        const from = Number(options.nextPageToken ?? 0);
        const next = from + this.batchSize;
        return { items: items.slice(from, next), nextPageToken: next < items.length ? String(next) : null };
      },
    } as unknown as JiraClient;
  }
}

describe.skipIf(!TEST_DATABASE_URL)('starting cloud agent runs: Jira trigger and queue (PostgreSQL)', () => {
  let prisma: PrismaClient;
  let pool: ReturnType<typeof buildPrismaAdapter>;
  let previousDatabaseUrl: string | undefined;
  let previousEncryptionKey: string | undefined;
  let app: INestApplication;
  const workspaces: string[] = [];
  const jiraSites = new Map<string, FakeJira>();
  /** The trigger cron's license; the global license guard refusing writes is tested with the guard. */
  const license = { expired: false, isExpired: () => license.expired };
  let tick = 0;
  const clock = () => new Date(Date.UTC(2026, 9, 10, 9, 0, 0) + tick++ * 1000);

  beforeAll(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousEncryptionKey = process.env.SERVER_ENCRYPTION_KEY;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.SERVER_ENCRYPTION_KEY = ENCRYPTION_KEY;
    pool = buildPrismaAdapter();
    prisma = new PrismaClient({ adapter: pool?.adapter } as never);
    await prisma.$connect();

    const users = new Map(USERS.map((user) => [user.id, user]));
    const jiraFactory: JiraClientFactory = ({ baseUrl }) => (jiraSites.get(baseUrl) ?? new FakeJira()).client();
    const storage = configFromEnv().storage;
    const moduleRef = await Test.createTestingModule({
      controllers: [CloudAgentRunsController],
      providers: [
        { provide: PrismaService, useValue: prisma as unknown as PrismaService },
        ControlPlaneService,
        ...cloudAgentRunsCoreProviders,
        CloudAgentRunTriggerCron,
        { provide: LicenseService, useValue: license },
        { provide: CLOUD_AGENT_RUNS_CLOCK, useValue: clock },
        { provide: JIRA_CLIENT_FACTORY, useValue: jiraFactory },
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
    // Listen on loopback: left to supertest, each request binds the wildcard on a random port, and a
    // request to 127.0.0.1 on that port goes to another process already listening there, which answers 404.
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    for (const id of workspaces) await prisma.workspace.delete({ where: { id } }).catch(() => undefined);
    await prisma?.$disconnect();
    if (pool?.pool) await pool.pool.end();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousEncryptionKey === undefined) delete process.env.SERVER_ENCRYPTION_KEY;
    else process.env.SERVER_ENCRYPTION_KEY = previousEncryptionKey;
  });

  const api = () => request(app.getHttpServer());
  const human = (user: { id: string }) => `Bearer jwt:${user.id}`;
  const runsBase = (ws: string) => `/api/v1/workspaces/${ws}/cloud-agent-runs`;
  const trigger = () => app.get(CloudAgentRunTriggerCron).run();

  /** Active Jira and GitHub connectors, two eligible repositories, agent runs switched on by OWNER. */
  async function workspace(options: { projects?: string[]; settings?: Record<string, unknown> } = {}) {
    const slug = `cat-${RUN}-${workspaces.length}`;
    const { id } = await prisma.workspace.create({ data: { name: slug, slug, deliveryEnabled: true } });
    workspaces.push(id);
    await seedMembers(prisma, [
      { workspaceId: id, userId: OWNER.id, email: OWNER.email, role: 'admin' },
      { workspaceId: id, userId: ADMIN.id, email: ADMIN.email, role: 'admin' },
      { workspaceId: id, userId: MEMBER.id, email: MEMBER.email, role: 'member' },
      { workspaceId: id, userId: OTHER_MEMBER.id, email: OTHER_MEMBER.email, role: 'member' },
    ]);
    const baseUrl = `https://${slug}.atlassian.net`;
    const jira = new FakeJira();
    jiraSites.set(baseUrl, jira);
    await prisma.deliveryConnector.createMany({
      data: [
        {
          workspaceId: id,
          provider: 'jira',
          displayName: 'Jira',
          baseUrl,
          authKind: 'basic',
          credentialsEncrypted: encrypt(JSON.stringify({ email: 'bot@example.com', apiToken: 'jira-token' })),
          config: { projects: options.projects ?? ['ORD'] },
        },
        {
          workspaceId: id,
          provider: 'github',
          displayName: 'GitHub',
          authKind: 'token',
          credentialsEncrypted: encrypt('github-token'),
          config: {},
        },
      ],
    });
    for (const key of ['orders-api', 'billing-api']) await repository(id, key);
    await setAgentRunsEnabled(prisma, id);
    await advertiseWorkflows(prisma, id);
    await api()
      .put(`${runsBase(id)}/settings`)
      .set('Authorization', human(OWNER))
      .send({ takeOverOwnership: true, ...options.settings })
      .expect(200);
    return { id, jira };
  }

  async function repository(workspaceId: string, key: string, remote: string | null = `github.com/acme/${key}`) {
    await prisma.workspaceRepo.create({
      data: {
        workspaceId,
        repoKey: graphRepoHashOf(key),
        repoName: key,
        intentRepoKey: key,
        normalizedGitRemote: remote,
      },
    });
  }

  async function runs(workspaceId: string) {
    const res = await api()
      .get(`${runsBase(workspaceId)}?limit=100`)
      .set('Authorization', human(MEMBER))
      .expect(200);
    return res.body.runs as Array<Record<string, unknown> & { id: string; issueKey: string; status: string }>;
  }

  async function settings(workspaceId: string) {
    return (
      await api()
        .get(`${runsBase(workspaceId)}/settings`)
        .set('Authorization', human(MEMBER))
        .expect(200)
    ).body;
  }

  function start(workspaceId: string, body: Record<string, unknown>, user = MEMBER) {
    return api()
      .post(runsBase(workspaceId))
      .set('Authorization', human(user))
      .send({ workflow: 'default', ...body });
  }

  /** Ends a run the way a member does: cancelling it frees its slot. */
  async function finish(runId: string) {
    const run = await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: runId } });
    await api()
      .post(`${runsBase(run.workspaceId)}/${runId}/cancel`)
      .set('Authorization', human(MEMBER))
      .expect(200);
  }

  it('concurrent trigger ticks create exactly one run per labelled issue, a failing one included; the label never re-creates a run', async () => {
    const { id, jira } = await workspace({ settings: { maxStartedRuns: 5 } });
    jira.issues = [
      { id: '10001', key: 'ORD-1', labels: ['coredoc-agent', 'coredoc-repo:orders-api'] },
      { id: '10002', key: 'ORD-2', labels: ['coredoc-agent', 'coredoc-repo:nope'] },
      { id: '10003', key: 'ORD-3', labels: ['unrelated'] },
      { id: '20001', key: 'OPS-1', labels: ['coredoc-agent'] },
    ];

    await Promise.all([trigger(), trigger(), trigger()]);

    const created = await runs(id);
    expect(created.map((run) => run.issueKey).sort()).toEqual(['ORD-1', 'ORD-2']);
    const started = created.find((run) => run.issueKey === 'ORD-1')!;
    expect(started).toMatchObject({
      notes: null,
      displayTitle: null,
      trigger: 'jira_label',
      status: 'running',
      runOwner: { userId: OWNER.id },
      seeds: ['orders-api'],
      branch: 'coredoc/ORD-1',
      currentTurn: { kind: 'scope', state: 'queued' },
    });
    expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: started.id } })).issueTitle).toBe(
      'Summary of ORD-1',
    );
    expect(created.find((run) => run.issueKey === 'ORD-2')).toMatchObject({
      trigger: 'jira_label',
      status: 'failed',
      failureCode: 'invalid_repository_label',
      currentTurn: null,
    });
    expect(jira.searches[0]?.jql).toBe(
      'project in ("ORD") AND labels = "coredoc-agent" AND updated >= "-1d" ORDER BY created ASC',
    );
    expect(jira.searches[0]?.options.expandChangelog).toBe(false);

    await finish(started.id);
    await trigger();
    expect((await runs(id)).map((run) => run.issueKey).sort()).toEqual(['ORD-1', 'ORD-2']);
  });

  it('the label creates no run while the default workflow grants Google and the server has no Google for the workspace', async () => {
    const { id, jira } = await workspace();
    jira.issues = [{ id: '10001', key: 'ORD-1', labels: ['coredoc-agent'] }];
    const granting = { ...DEFAULT_WORKFLOW, tools: { jira: [], google: [ToolAccess.Read, ToolAccess.Write] } };
    await advertiseWorkflows(prisma, id, [granting]);

    await trigger();
    expect(await runs(id)).toEqual([]);

    await advertiseWorkflows(prisma, id);
    await trigger();
    expect((await runs(id)).map((run) => run.issueKey)).toEqual(['ORD-1']);
  });

  it('an issue in a workflow’s trigger status starts one run of that workflow, which waits for a person and never moves the issue', async () => {
    const review = {
      id: 'release-review',
      title: 'Release review',
      repositories: 'none',
      delivery: 'none',
      tools: { jira: [], google: [] },
      phases: [
        { id: 'review', gate: 'acceptance' },
        { id: 'write', gate: 'none' },
      ],
    } as typeof DEFAULT_WORKFLOW;
    const { id, jira } = await workspace({
      settings: {
        maxStartedRuns: 5,
        startedStatus: 'In Progress',
        cancelledStatus: 'To Do',
        scopeAcceptancePolicy: 'automatic',
        workflowTriggers: { 'release-review': { status: 'Ready for Production', issueTypes: ['Epic'] } },
      },
    });
    await advertiseWorkflows(prisma, id, [DEFAULT_WORKFLOW, review]);
    jira.issues = [
      { id: '10001', key: 'ORD-1', labels: ['coredoc-repo:orders-api'], type: 'Epic', status: 'Ready for Production' },
      { id: '10002', key: 'ORD-2', labels: [], type: 'Story', status: 'Ready for Production' },
      { id: '10003', key: 'ORD-3', labels: [], type: 'Epic', status: 'In Progress' },
      { id: '10004', key: 'ORD-4', labels: ['coredoc-agent'], type: 'Story', status: 'To Do' },
    ];

    await Promise.all([trigger(), trigger()]);

    const created = await runs(id);
    expect(created.map((run) => [run.issueKey, (run.workflow as { id: string }).id, run.trigger]).sort()).toEqual([
      ['ORD-1', 'release-review', 'jira_status'],
      ['ORD-4', 'default', 'jira_label'],
    ]);
    // Only issues that entered the status since the trigger was saved, a moment ago here; newest first.
    expect(jira.searches.map((search) => search.jql)).toContain(
      'project in ("ORD") AND issuetype in ("Epic") AND status = "Ready for Production" AND status CHANGED TO "Ready for Production" AFTER "-1m" ORDER BY updated DESC',
    );
    const reviewRun = created.find((run) => run.issueKey === 'ORD-1')!;
    const labelRun = created.find((run) => run.issueKey === 'ORD-4')!;
    const stored = (runId: string) => prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: runId } });
    // A workflow without repositories takes none from the issue's labels, and nobody chose automatic acceptance for it.
    expect(await stored(reviewRun.id)).toMatchObject({ seeds: [], scopeAcceptancePolicy: 'required' });
    expect((await stored(labelRun.id)).scopeAcceptancePolicy).toBe('automatic');
    // The label's run reports its start to Jira; the run a status started leaves the status alone.
    expect((await stored(labelRun.id)).jiraOutcome).toMatchObject({
      transitions: { started: { status: 'In Progress' } },
    });
    expect((await stored(reviewRun.id)).jiraOutcome).not.toHaveProperty('transitions');

    await finish(reviewRun.id);
    expect((await stored(reviewRun.id)).jiraOutcome).not.toHaveProperty('transitions');
    await trigger();
    expect((await runs(id)).filter((run) => run.issueKey === 'ORD-1')).toHaveLength(1);
  });

  it('a status trigger looks back to when it was saved, at most thirty days, and a day when that is unknown', () => {
    const now = new Date('2026-12-02T12:00:00.000Z');
    const trigger = { status: 'Done', issueTypes: ['Epic', 'Story'] };
    const window = (since?: string) =>
      /AFTER "(-\d+m)"/.exec(statusTriggerJql(['ORD'], { ...trigger, since }, now))?.[1];

    expect(window('2026-12-02T11:58:30.000Z')).toBe('-2m');
    // An issue whose run could not be created while another workflow's run was open is still found days later.
    expect(window('2026-11-27T12:00:00.000Z')).toBe(`-${5 * 24 * 60}m`);
    expect(window('2026-01-01T00:00:00.000Z')).toBe(`-${30 * 24 * 60}m`);
    expect(window()).toBe(`-${24 * 60}m`);
    expect(statusTriggerJql(['ORD'], trigger, now)).toContain('issuetype in ("Epic", "Story")');
  });

  it('saving a trigger unchanged keeps the moment it looks back to; changing it starts from now', async () => {
    const trigger = { status: 'Ready for Production', issueTypes: ['Epic'] };
    const { id } = await workspace({ settings: { workflowTriggers: { review: trigger } } });
    const since = async () =>
      (await prisma.agentRunSettings.findUniqueOrThrow({ where: { workspaceId: id } })).workflowTriggers as Record<
        string,
        { since: string }
      >;
    const save = (workflowTriggers: object) =>
      api()
        .put(`${runsBase(id)}/settings`)
        .set('Authorization', human(ADMIN))
        .send({ workflowTriggers })
        .expect(200);
    const first = (await since()).review!.since;

    await save({ review: trigger });
    expect((await since()).review!.since).toBe(first);
    await save({ review: { ...trigger, issueTypes: ['Epic', 'Story'] } });
    expect(Date.parse((await since()).review!.since)).toBeGreaterThan(Date.parse(first));
  });

  it('a tick reads past the first batch of a search, so an issue behind many matches still gets its run', async () => {
    const { id, jira } = await workspace({ settings: { maxStartedRuns: 5 } });
    jira.batchSize = 1;
    jira.issues = ['1', '2', '3'].map((n) => ({ id: `1000${n}`, key: `ORD-${n}`, labels: ['coredoc-agent'] }));

    await trigger();

    expect((await runs(id)).map((run) => run.issueKey).sort()).toEqual(['ORD-1', 'ORD-2', 'ORD-3']);
    expect(jira.searches.map((search) => search.options.nextPageToken ?? null)).toEqual([null, '1', '2']);
  });

  it('a trigger whose search Jira refuses does not stop the triggers after it', async () => {
    const review = {
      id: 'release-review',
      title: 'Release review',
      repositories: 'none',
      delivery: 'none',
      tools: { jira: [], google: [] },
      phases: [
        { id: 'review', gate: 'acceptance' },
        { id: 'write', gate: 'none' },
      ],
    } as typeof DEFAULT_WORKFLOW;
    const { id, jira } = await workspace({
      settings: {
        workflowTriggers: {
          broken: { status: 'Renamed away', issueTypes: ['Epic'] },
          'release-review': { status: 'Ready for Production', issueTypes: ['Epic'] },
        },
      },
    });
    await advertiseWorkflows(prisma, id, [DEFAULT_WORKFLOW, review]);
    jira.refusedStatus = 'Renamed away';
    jira.issues = [{ id: '10001', key: 'ORD-1', labels: [], type: 'Epic', status: 'Ready for Production' }];

    await trigger();

    expect(jira.searches.map((search) => search.jql).join('\n')).toContain('status = "Renamed away"');
    expect((await runs(id)).map((run) => [run.issueKey, (run.workflow as { id: string }).id])).toEqual([
      ['ORD-1', 'release-review'],
    ]);
  });

  it('no project keys means no search, the reason is in settings, and every manual start is refused', async () => {
    const { id, jira } = await workspace({ projects: [] });
    jira.issues = [{ id: '10001', key: 'ORD-1', labels: ['coredoc-agent'] }];

    await trigger();

    expect(jira.searches).toEqual([]);
    expect(await runs(id)).toEqual([]);
    expect((await settings(id)).trigger).toMatchObject({
      ready: false,
      projectKeys: [],
      reasons: [expect.objectContaining({ code: 'no_project_keys' })],
    });
    const refused = await start(id, { issueKey: 'ORD-1' }).expect(400);
    expect(refused.body.code).toBe('ISSUE_NOT_READABLE');
  });

  it('a manual start for an issue outside the configured projects is refused', async () => {
    const { id } = await workspace({ projects: ['ORD'] });
    const refused = await start(id, { issueKey: 'OPS-7' }).expect(400);
    expect(refused.body.code).toBe('ISSUE_NOT_READABLE');
    expect(await runs(id)).toEqual([]);
  });

  it('label seeds that are unknown, ambiguous or not eligible fail with invalid_repository_label; too many fail with too_many_repositories', async () => {
    const { id, jira } = await workspace({ settings: { maxRepositories: 2, maxStartedRuns: 5 } });
    await repository(id, 'Ledger');
    await repository(id, 'ledger');
    await repository(id, 'no-remote', null);
    jira.issues = [
      { id: '1', key: 'ORD-11', labels: ['coredoc-agent', 'coredoc-repo:LEDGER'] },
      { id: '2', key: 'ORD-12', labels: ['coredoc-agent', 'coredoc-repo:no-remote'] },
      {
        id: '3',
        key: 'ORD-13',
        labels: ['coredoc-agent', 'coredoc-repo:orders-api', 'coredoc-repo:billing-api', 'coredoc-repo:ledger'],
      },
      { id: '4', key: 'ORD-14', labels: ['coredoc-agent', 'coredoc-repo:orders-api', 'coredoc-repo:billing-api'] },
    ];

    await trigger();

    const byKey = new Map((await runs(id)).map((run) => [run.issueKey, run]));
    expect(byKey.get('ORD-11')).toMatchObject({ status: 'failed', failureCode: 'invalid_repository_label' });
    expect(byKey.get('ORD-11')?.failureReason).toContain('coredoc-repo:LEDGER');
    expect(byKey.get('ORD-12')).toMatchObject({ status: 'failed', failureCode: 'invalid_repository_label' });
    expect(byKey.get('ORD-12')?.failureReason).toContain('repository_remote_missing');
    expect(byKey.get('ORD-13')).toMatchObject({ status: 'failed', failureCode: 'too_many_repositories' });
    expect(byKey.get('ORD-14')).toMatchObject({ status: 'running', seeds: ['orders-api', 'billing-api'] });
  });

  it('a manual start validates its repository keys and stores them as seeds', async () => {
    const { id } = await workspace({ settings: { maxRepositories: 2 } });

    const unknown = await start(id, { issueKey: 'ORD-21', repositoryKeys: ['orders-api', 'nope'] }).expect(400);
    expect(unknown.body.code).toBe('UNKNOWN_REPOSITORY');
    const tooMany = await start(id, {
      issueKey: 'ORD-21',
      repositoryKeys: ['orders-api', 'billing-api', 'orders-api-2'],
    }).expect(400);
    expect(tooMany.body.code).toBe('TOO_MANY_REPOSITORIES');
    expect(await runs(id)).toEqual([]);

    const started = await start(id, { issueKey: 'ORD-21', repositoryKeys: ['billing-api'] }).expect(201);
    expect(started.body).toMatchObject({ trigger: 'manual', seeds: ['billing-api'], runOwner: { userId: MEMBER.id } });
  });

  it('a removed run owner stops Jira-triggered creation with a reason until an admin takes over', async () => {
    const { id, jira } = await workspace();
    jira.issues = [{ id: '10031', key: 'ORD-31', labels: ['coredoc-agent'] }];
    await prisma.workspaceMember.delete({ where: { workspaceId_userId: { workspaceId: id, userId: OWNER.id } } });

    await trigger();
    expect(jira.searches).toEqual([]);
    expect(await runs(id)).toEqual([]);
    expect((await settings(id)).trigger.reasons).toEqual([expect.objectContaining({ code: 'run_owner_removed' })]);

    await api()
      .put(`${runsBase(id)}/settings`)
      .set('Authorization', human(ADMIN))
      .send({ takeOverOwnership: true })
      .expect(200);
    await trigger();
    expect(await runs(id)).toEqual([
      expect.objectContaining({
        issueKey: 'ORD-31',
        trigger: 'jira_label',
        runOwner: expect.objectContaining({ userId: ADMIN.id }),
      }),
    ]);
  });

  it('a run owner who became a consultant counts as removed: no Jira-triggered run, settings say why', async () => {
    const { id, jira } = await workspace();
    jira.issues = [{ id: '10032', key: 'ORD-32', labels: ['coredoc-agent'] }];
    await prisma.accessBinding.updateMany({
      where: { workspaceId: id, userId: OWNER.id, resourceType: 'workspace' },
      data: { role: 'consultant' },
    });

    await trigger();
    expect(jira.searches).toEqual([]);
    expect(await runs(id)).toEqual([]);
    const view = await settings(id);
    expect(view.runOwner).toMatchObject({ userId: OWNER.id, valid: false });
    expect(view.trigger.reasons).toEqual([expect.objectContaining({ code: 'run_owner_removed' })]);
  });

  it('the concurrency queue starts runs oldest first under concurrent manual starts and promotion', async () => {
    const { id } = await workspace({ settings: { maxStartedRuns: 1 } });

    const results = await Promise.all(['ORD-41', 'ORD-42', 'ORD-43'].map((issueKey) => start(id, { issueKey })));
    expect(results.map((res) => res.status)).toEqual([201, 201, 201]);
    const first = await runs(id);
    const startedFirst = first.filter((run) => run.status === 'running');
    expect(startedFirst).toHaveLength(1);
    const queued = first
      .filter((run) => run.status === 'queued')
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    expect(queued).toHaveLength(2);
    expect(queued.every((run) => run.currentTurn === null)).toBe(true);
    expect(String(startedFirst[0]!.createdAt) < String(queued[0]!.createdAt)).toBe(true);

    await finish(startedFirst[0]!.id);
    await Promise.all([trigger(), trigger()]);

    const after = new Map((await runs(id)).map((run) => [run.id, run]));
    expect(after.get(queued[0]!.id)).toMatchObject({
      status: 'running',
      currentTurn: { kind: 'scope', state: 'queued' },
    });
    expect(after.get(queued[1]!.id)).toMatchObject({ status: 'queued', currentTurn: null });
  });

  it('while GitHub is paused, runs that use repositories are refused or stay queued, and a run that uses none starts past them', async () => {
    const { id } = await workspace({ settings: { maxStartedRuns: 1 } });
    const documents = {
      ...DEFAULT_WORKFLOW,
      id: 'documents',
      title: 'Documents',
      repositories: 'none',
      delivery: 'none',
    };
    await advertiseWorkflows(prisma, id, [DEFAULT_WORKFLOW, documents as typeof DEFAULT_WORKFLOW]);
    await start(id, { issueKey: 'ORD-51' }).expect(201);
    const { body: waiting } = await start(id, { issueKey: 'ORD-52' }).expect(201);
    expect(waiting.status).toBe('queued');

    await prisma.deliveryConnector.updateMany({
      where: { workspaceId: id, provider: 'github' },
      data: { status: 'paused' },
    });
    const view = await settings(id);
    expect(view.availability).toEqual({
      available: true,
      reasons: [],
      repositoryReasons: [expect.objectContaining({ code: 'github_connector_inactive' })],
      issueReasons: [],
    });

    const refused = await start(id, { issueKey: 'ORD-53' }).expect(400);
    expect(refused.body).toMatchObject({
      code: 'AGENT_RUNS_UNAVAILABLE',
      message: 'This workflow uses repositories, which need GitHub: The GitHub connector is paused.',
    });
    const { body: withoutRepositories } = await start(id, { workflow: 'documents', issueKey: 'ORD-54' }).expect(201);
    expect(withoutRepositories.status).toBe('queued');

    const started = (await runs(id)).find((run) => run.status === 'running')!;
    await finish(started.id);
    await trigger();
    const after = new Map((await runs(id)).map((run) => [run.id, run.status]));
    expect(after.get(waiting.id)).toBe('queued');
    expect(after.get(withoutRepositories.id)).toBe('running');

    await prisma.deliveryConnector.updateMany({
      where: { workspaceId: id, provider: 'github' },
      data: { status: 'active' },
    });
    await finish(withoutRepositories.id);
    await trigger();
    expect((await runs(id)).find((run) => run.id === waiting.id)).toMatchObject({ status: 'running' });
  });

  it('while the license is expired nothing is created or promoted; queued runs start after renewal', async () => {
    const { id, jira } = await workspace({ settings: { maxStartedRuns: 1 } });
    const { body: started } = await start(id, { issueKey: 'ORD-71' }).expect(201);
    const { body: waiting } = await start(id, { issueKey: 'ORD-72' }).expect(201);
    expect(waiting.status).toBe('queued');
    jira.issues = [{ id: '10073', key: 'ORD-73', labels: ['coredoc-agent'] }];
    await finish(started.id);

    license.expired = true;
    try {
      await trigger();
      const during = await runs(id);
      expect(during.map((run) => run.issueKey).sort()).toEqual(['ORD-71', 'ORD-72']);
      expect(during.find((run) => run.id === waiting.id)).toMatchObject({ status: 'queued', currentTurn: null });
    } finally {
      license.expired = false;
    }

    await trigger();
    const after = await runs(id);
    expect(after.find((run) => run.id === waiting.id)).toMatchObject({ status: 'running' });
    expect(after.find((run) => run.issueKey === 'ORD-73')).toMatchObject({ status: 'queued' });
  });

  it('re-run creates a new run for the same issue from a terminal run, linked to it, on the next branch', async () => {
    const { id } = await workspace({
      settings: { maxStartedRuns: 5, scopeQuestionsPolicy: 'assume', implementQuestionsPolicy: 'pause' },
    });
    const { body: first } = await start(id, {
      issueKey: 'ORD-61',
      scopeAcceptancePolicy: 'automatic',
      repositoryKeys: ['orders-api'],
      notes: 'Orders only.',
    }).expect(201);

    const early = await api()
      .post(`${runsBase(id)}/${first.id}/rerun`)
      .set('Authorization', human(OTHER_MEMBER))
      .expect(409);
    expect(early.body.code).toBe('RUN_NOT_TERMINAL');

    await finish(first.id);
    expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: first.id } })).issueTitle).toBe(
      'Summary of ORD-61',
    );
    // A re-run copies the title from the run before it instead of reading Jira again.
    await prisma.cloudAgentRun.update({ where: { id: first.id }, data: { issueTitle: 'Orders, as first started' } });
    await api()
      .put(`${runsBase(id)}/settings`)
      .set('Authorization', human(OWNER))
      .send({ model: 'test-model', maxSpendUsd: 40, scopeQuestionsPolicy: 'pause', implementQuestionsPolicy: 'assume' })
      .expect(200);
    const rerun = await api()
      .post(`${runsBase(id)}/${first.id}/rerun`)
      .set('Authorization', human(OTHER_MEMBER))
      .expect(201);
    expect(rerun.body).toMatchObject({
      issueKey: 'ORD-61',
      trigger: 'rerun',
      previousRunId: first.id,
      branch: 'coredoc/ORD-61-2',
      status: 'running',
      runOwner: { userId: OTHER_MEMBER.id },
      scopeQuestionsPolicy: 'assume',
      implementQuestionsPolicy: 'pause',
      scopeAcceptancePolicy: 'automatic',
      seeds: ['orders-api'],
      notes: 'Orders only.',
      model: 'test-model',
      spend: { maxUsd: 40 },
    });
    expect((await prisma.cloudAgentRun.findUniqueOrThrow({ where: { id: rerun.body.id } })).issueTitle).toBe(
      'Orders, as first started',
    );

    const again = await api()
      .post(`${runsBase(id)}/${first.id}/rerun`)
      .set('Authorization', human(MEMBER))
      .expect(409);
    expect(again.body.code).toBe('ACTIVE_RUN_EXISTS');
  });

  it('settings save policies, budgets, trigger label, done status and model without changing the run owner', async () => {
    const { id } = await workspace();
    const saved = await api()
      .put(`${runsBase(id)}/settings`)
      .set('Authorization', human(ADMIN))
      .send({
        triggerLabel: 'ai-build',
        doneStatus: 'In Review',
        scopeQuestionsPolicy: 'pause',
        implementQuestionsPolicy: 'assume',
        scopeAcceptancePolicy: 'automatic',
        maxSpendUsd: 10,
        maxTurnDurationSeconds: 3600,
        maxActiveSeconds: 7200,
        waitingLimitSeconds: 86_400,
        maxStartedRuns: 3,
        maxRepositories: 4,
        model: 'test-model',
      })
      .expect(200);
    expect(saved.body).toMatchObject({
      runOwner: { userId: OWNER.id, valid: true },
      triggerLabel: 'ai-build',
      doneStatus: 'In Review',
      scopeQuestionsPolicy: 'pause',
      implementQuestionsPolicy: 'assume',
      maxStartedRuns: 3,
      model: 'test-model',
      repositories: expect.arrayContaining([
        expect.objectContaining({ key: 'orders-api', eligible: true, reason: null }),
      ]),
    });

    const invalid = await api()
      .put(`${runsBase(id)}/settings`)
      .set('Authorization', human(ADMIN))
      .send({ triggerLabel: 'has space' })
      .expect(400);
    expect(invalid.body.message).toBeDefined();
  });
});
