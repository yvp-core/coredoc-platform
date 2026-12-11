import { describe, expect, it } from 'vitest';
import { ListRunsQuerySchema } from './cloud-agent-runs.contract.js';

describe('ListRunsQuerySchema', () => {
  it('keeps the paging defaults and no filter when none is given', () => {
    expect(ListRunsQuerySchema.parse({})).toEqual({ limit: 50, offset: 0 });
  });

  it('treats an empty parameter as absent', () => {
    expect(ListRunsQuerySchema.parse({ workflow: '', status: '', author: '', q: '   ' })).toEqual({
      limit: 50,
      offset: 0,
    });
  });

  it('reads the filters from their query-string form', () => {
    expect(
      ListRunsQuerySchema.parse({
        limit: '20',
        offset: '40',
        workflow: 'review',
        status: 'awaiting_answer,failed,failed',
        author: 'user-1',
        q: '  proj-12 ',
      }),
    ).toEqual({
      limit: 20,
      offset: 40,
      workflow: 'review',
      status: ['awaiting_answer', 'failed'],
      author: 'user-1',
      q: 'proj-12',
    });
  });

  it.each([
    ['an unknown status', { status: 'running,paused' }, 'status must be among'],
    ['an empty status between commas', { status: 'running,' }, 'status must be among'],
    ['a repeated status parameter', { status: ['running', 'failed'] }, 'status must be run statuses'],
    ['a workflow id with a space', { workflow: 'my flow' }, 'workflow must name a workflow'],
    ['a search over 100 characters', { q: 'x'.repeat(101) }, 'q must be at most 100 characters'],
    ['an author over 256 characters', { author: 'u'.repeat(257) }, 'author must be at most 256 characters'],
    ['a negative offset', { offset: '-1' }, 'offset must not be negative'],
  ])('refuses %s', (_case, query, message) => {
    const result = ListRunsQuerySchema.safeParse(query);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain(message);
  });
});
