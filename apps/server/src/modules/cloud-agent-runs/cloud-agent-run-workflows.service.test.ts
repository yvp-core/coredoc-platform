import { DEFAULT_WORKFLOW_SHAPE } from '@coredoc/core/agent-runner';
import { describe, expect, it } from 'vitest';
import type { ConnectorsConfig } from '../../config/app-config.js';
import type { PrismaService } from '../../database/prisma.service.js';
import { CloudAgentRunWorkflows } from './cloud-agent-run-workflows.service.js';
import { workflowOf } from './run-workflow.js';

const REVIEW = {
  id: 'doc-review',
  title: 'Document review',
  repositories: 'none',
  delivery: 'none',
  tools: { jira: [], google: [] },
  phases: [
    { id: 'review', gate: 'acceptance' },
    { id: 'record', gate: 'none' },
  ],
};
const LABELS = { proposal: 'Review', candidates: 'Before the next phase' };
const MEMBER = { id: 'user-1', role: 'member' };

/** One runner token per entry, each advertising the given workflows. */
function workflowsOf(...runners: unknown[][]): CloudAgentRunWorkflows {
  const rows = runners.map((workflows) => ({ versions: { runner: '1.0.0', manifest: { plugins: [], workflows } } }));
  const prisma = {
    agentRunnerSeen: { findMany: async () => rows },
    agentRunSettings: { findUnique: async () => null },
    workspace: { findUnique: async () => ({ deliveryEnabled: true }) },
    deliveryConnector: { findMany: async () => [{ status: 'active' }] },
  } as unknown as PrismaService;
  return new CloudAgentRunWorkflows(prisma, {} as ConnectorsConfig);
}

describe('advertised workflow labels', () => {
  it('start a run with the labels its runners advertise', async () => {
    const shape = await workflowsOf([{ ...REVIEW, labels: LABELS }]).startable('ws-1', 'doc-review', MEMBER);
    expect(shape.labels).toEqual(LABELS);
  });

  it('do not set two runners apart when one has no labels and the other only empty or unknown ones', async () => {
    const service = workflowsOf([REVIEW], [{ ...REVIEW, labels: { proposal: ' ', later: 'x' } }]);
    const [advertised] = await service.advertised('ws-1');
    expect(advertised?.conflict).toBe(false);
    expect(advertised?.shape).not.toHaveProperty('labels');
  });

  it('set two runners apart while only one of them sends labels', async () => {
    const [advertised] = await workflowsOf([REVIEW], [{ ...REVIEW, labels: LABELS }]).advertised('ws-1');
    expect(advertised?.conflict).toBe(true);
  });
});

describe('who may hand a run the answers saved so far', () => {
  const ADMINS = { minRole: 'admin' };
  /** A run of `doc-review`, under the given rules on who starts the workflow and who answers its runs. */
  const check = (rules: { workflowAccess?: unknown; workflowResponders?: unknown }, actor = MEMBER, run = true) => {
    const prisma = {
      cloudAgentRun: { findFirst: async () => (run ? { workflow: 'doc-review' } : null) },
      agentRunSettings: { findUnique: async () => rules },
    } as unknown as PrismaService;
    return new CloudAgentRunWorkflows(prisma, {} as ConnectorsConfig).assertMayHandOver('ws-1', 'run-1', actor);
  };
  const refused = {
    status: 403,
    response: {
      code: 'WORKFLOW_NOT_ALLOWED',
      message:
        'Your workspace access does not allow handing a run of workflow "doc-review" its saved answers: that takes both the access to start the workflow and the access to answer its questions',
    },
  };

  it('admits whoever may both start the workflow and answer its runs, and anyone while neither is limited', async () => {
    await expect(check({})).resolves.toBeUndefined();
    await expect(
      check({
        workflowAccess: { 'doc-review': { members: ['user-1'] } },
        workflowResponders: { 'doc-review': { members: ['user-1', 'user-2'] } },
      }),
    ).resolves.toBeUndefined();
    const admin = { id: 'user-3', role: 'admin' };
    await expect(
      check({ workflowAccess: { 'doc-review': ADMINS }, workflowResponders: { 'doc-review': ADMINS } }, admin),
    ).resolves.toBeUndefined();
    // A rule on another workflow does not reach this run.
    await expect(check({ workflowAccess: { other: ADMINS }, workflowResponders: { other: ADMINS } })).resolves.toBe(
      undefined,
    );
  });

  it.each([
    ['may answer but not start', { workflowAccess: { 'doc-review': ADMINS } }],
    ['may start but not answer', { workflowResponders: { 'doc-review': ADMINS } }],
    ['may do neither', { workflowAccess: { 'doc-review': ADMINS }, workflowResponders: { 'doc-review': ADMINS } }],
    ['is not among the named members who answer', { workflowResponders: { 'doc-review': { members: ['user-2'] } } }],
  ])('refuses a member who %s, in words of its own', async (_name, rules) => {
    await expect(check(rules)).rejects.toMatchObject(refused);
  });

  it('leaves a run that does not exist to its 404', async () => {
    await expect(check({ workflowAccess: { 'doc-review': ADMINS } }, MEMBER, false)).resolves.toBeUndefined();
  });
});

describe('a run’s stored workflow', () => {
  it('reads a shape stored before labels without any', () => {
    expect(workflowOf({ workflowShape: DEFAULT_WORKFLOW_SHAPE })).not.toHaveProperty('labels');
  });

  it('reads the labels a run started with', () => {
    expect(workflowOf({ workflowShape: { ...REVIEW, labels: LABELS } }).labels).toEqual(LABELS);
  });
});
