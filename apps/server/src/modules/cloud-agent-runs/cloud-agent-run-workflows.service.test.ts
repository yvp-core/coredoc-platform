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

describe('a run’s stored workflow', () => {
  it('reads a shape stored before labels without any', () => {
    expect(workflowOf({ workflowShape: DEFAULT_WORKFLOW_SHAPE })).not.toHaveProperty('labels');
  });

  it('reads the labels a run started with', () => {
    expect(workflowOf({ workflowShape: { ...REVIEW, labels: LABELS } }).labels).toEqual(LABELS);
  });
});
