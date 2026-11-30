import { describe, expect, it } from 'vitest';
import { newlyWaiting } from './RunNotifications.js';
import type { AgentRun } from './types.js';

const run = (id: string, status: string, startedBy: string | null, owner = 'owner') =>
  ({ id, status, startedBy, runOwner: { userId: owner, email: null } }) as AgentRun;

describe('newlyWaiting', () => {
  it('returns only my runs that started waiting since the last poll', () => {
    const seen = new Map([
      ['a', 'running'],
      ['b', 'awaiting_answer'],
      ['c', 'running'],
      ['d', 'awaiting_answer'],
    ]);
    const runs = [
      run('a', 'awaiting_answer', 'me'),
      run('b', 'awaiting_answer', 'me'), // already notified
      run('c', 'awaiting_answer', 'someone'),
      run('d', 'awaiting_scope_acceptance', 'me'), // a new kind of wait
      run('e', 'awaiting_answer', null, 'me'), // Jira-started, acts as me
      run('f', 'done', 'me'),
    ];
    expect(newlyWaiting(seen, runs, 'me').map((r) => r.id)).toEqual(['a', 'd', 'e']);
  });
});
