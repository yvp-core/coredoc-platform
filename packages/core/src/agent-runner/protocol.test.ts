import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKFLOW_SHAPE, EventBatchSchema, WorkflowShapeSchema } from './protocol.js';

describe('runner event batches', () => {
  it('accept the agent events a runner reports', () => {
    const batch = EventBatchSchema.parse({
      events: [
        { type: 'phase', phase: 'scoping' },
        { type: 'todos', items: [{ text: 'Read the PRD', status: 'in_progress' }] },
        { type: 'raw', text: '[tool] Read' },
        { type: 'message', text: 'Reading the PRD.' },
        { type: 'skill', name: 'coredoc-workflows:coredoc-spec' },
        { type: 'tool', name: 'Bash', target: 'pnpm test', summary: '2 failed', isError: true, errorOutput: 'FAIL' },
        { type: 'result', summary: 'Added CSV exports.', points: ['orders-api: New endpoint'] },
        { type: 'done', ok: true, costUsd: 0.12 },
      ],
    });
    expect(batch.events.map((event) => event.type)).toEqual([
      'phase',
      'todos',
      'raw',
      'message',
      'skill',
      'tool',
      'result',
      'done',
    ]);
  });

  it.each([
    'status_changed',
    'turn_started',
    'turn_ended',
    'run_event',
  ])('refuse the server-owned %s event, so a runner cannot forge the timeline', (type) => {
    expect(EventBatchSchema.safeParse({ events: [{ type, to: 'done' }] }).success).toBe(false);
  });
});

describe('workflow shape labels', () => {
  it('parse a shape without labels, as older runners and runs have it, without adding any', () => {
    const parsed = WorkflowShapeSchema.parse(DEFAULT_WORKFLOW_SHAPE);
    expect(parsed).not.toHaveProperty('labels');
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(DEFAULT_WORKFLOW_SHAPE));
  });

  it('keep custom labels trimmed', () => {
    const parsed = WorkflowShapeSchema.parse({
      ...DEFAULT_WORKFLOW_SHAPE,
      labels: { proposal: ' Review ', candidates: 'Open items' },
    });
    expect(parsed.labels).toEqual({ proposal: 'Review', candidates: 'Open items' });
  });

  it('drop empty labels and labels this version does not know, so the JSON matches a shape without them', () => {
    const parsed = WorkflowShapeSchema.parse({
      ...DEFAULT_WORKFLOW_SHAPE,
      labels: { proposal: '  ', candidates: '', phase: 'Step' },
    });
    expect(parsed.labels).toBeUndefined();
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(DEFAULT_WORKFLOW_SHAPE));
    expect(
      WorkflowShapeSchema.parse({ ...DEFAULT_WORKFLOW_SHAPE, labels: { proposal: 'Review', phase: 'Step' } }).labels,
    ).toEqual({ proposal: 'Review' });
  });

  it.each([
    ['a proposal label over 40 characters', { proposal: 'x'.repeat(41) }],
    ['a candidates label over 80 characters', { candidates: 'x'.repeat(81) }],
    ['a control character', { proposal: 'Review\u0007' }],
  ])('refuse %s', (_case, labels) => {
    expect(WorkflowShapeSchema.safeParse({ ...DEFAULT_WORKFLOW_SHAPE, labels }).success).toBe(false);
  });
});

describe('workflow shape input', () => {
  it('keeps the declared fields, required by default', () => {
    const parsed = WorkflowShapeSchema.parse({
      ...DEFAULT_WORKFLOW_SHAPE,
      input: { fields: [{ name: 'link', type: 'url', label: 'Source link' }] },
    });
    expect(parsed.input).toEqual({ fields: [{ name: 'link', type: 'url', label: 'Source link', required: true }] });
  });

  it.each([
    ['no fields', { fields: [] }],
    ['an unknown type', { fields: [{ name: 'link', type: 'file', label: 'Source link' }] }],
    ['a label on two lines', { fields: [{ name: 'link', type: 'url', label: 'Source\nlink' }] }],
  ])('refuse %s', (_case, input) => {
    expect(WorkflowShapeSchema.safeParse({ ...DEFAULT_WORKFLOW_SHAPE, input }).success).toBe(false);
  });
});

describe('workflow shape prd', () => {
  it('keeps `prd: false` and adds nothing to a shape without it', () => {
    expect(WorkflowShapeSchema.parse({ ...DEFAULT_WORKFLOW_SHAPE, prd: false }).prd).toBe(false);
    expect(WorkflowShapeSchema.parse(DEFAULT_WORKFLOW_SHAPE)).not.toHaveProperty('prd');
  });

  it('refuses `prd: true`, which is what a workflow without the key already means', () => {
    expect(WorkflowShapeSchema.safeParse({ ...DEFAULT_WORKFLOW_SHAPE, prd: true }).success).toBe(false);
  });
});
