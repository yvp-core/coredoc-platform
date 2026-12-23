import { ConflictException } from '@nestjs/common';
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { withheldIntentDomains } from '../../modules/intent/intent-access.js';
import { McpAuthKind } from '../mcp-auth-context.js';
import { AgentRunsTools } from './agent-runs.tools.js';

const WS = '11111111-1111-1111-1111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const QUESTION = '33333333-3333-4333-8333-333333333333';

const session = (over: Record<string, unknown> = {}) =>
  ({
    workspaceId: WS,
    user: { id: 'user-1' },
    userWorkspaceRole: 'member',
    mcpAuthKind: McpAuthKind.Jwt,
    ...over,
  }) as unknown as Request;

function tools(faults: { responder?: Error } = {}) {
  const calls: unknown[][] = [];
  const record =
    (name: string, result: unknown = { id: RUN }) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return result;
    };
  const listedRun = {
    id: RUN,
    workflow: { id: 'review', title: 'Document review', phases: [] },
    input: { link: 'https://example.com/doc' },
    displayTitle: 'A review',
    issueKey: null,
    status: 'failed',
    phase: 'delivery',
    runOwner: { userId: 'user-2', email: 'owner@example.com' as string | null },
    branch: 'coredoc/run-1',
    failureCode: 'incomplete_result',
    failureReason: 'Section 2 not reached',
    spend: { usd: 1.5, maxUsd: 300, unknownTurns: 0 },
    currentTurn: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
  };
  const runs = {
    detail: async (...args: unknown[]) => {
      calls.push(['detail', ...args]);
      return { id: RUN, withheld: withheldIntentDomains() };
    },
    cancel: record('cancel'),
    list: async () => ({ runs: [listedRun], nextOffset: null }),
    start: record('start'),
    reviseScope: record('reviseScope'),
  };
  const questions = { answer: record('answer'), saveAnswer: record('saveAnswer') };
  const workflows = {
    assertResponder: async (...args: unknown[]) => {
      calls.push(['assertResponder', ...args]);
      if (faults.responder) throw faults.responder;
    },
  };
  const controlPlane = { withheldIntentDomains: async () => ['domain-1'] };
  const subject = new AgentRunsTools(
    runs as never,
    questions as never,
    workflows as never,
    controlPlane as never,
    {} as never,
  );
  return { subject, calls, listedRun };
}

const answer = { runId: RUN, requestId: QUESTION, answers: [{ labels: ['Yes'] }] };
const text = (result: { content: Array<{ text: string }> }) => result.content[0]!.text;

describe('agent run tools', () => {
  it.each([
    ['a service token', { mcpAuthKind: McpAuthKind.ServiceToken, userWorkspaceRole: 'owner' }],
    ['a turn’s own token', { mcpAuthKind: McpAuthKind.ServiceToken, serviceTokenTurnId: 'turn-1' }],
    ['a consultant', { userWorkspaceRole: 'consultant' }],
    ['an unresolved role', { userWorkspaceRole: undefined }],
  ])('refuses %s before any run is read or changed', async (_name, over) => {
    const { subject, calls } = tools();
    for (const call of [
      subject.agentRunGet({ runId: RUN }, {} as never, session(over)),
      subject.agentRunAnswer(answer, {} as never, session(over)),
      subject.agentRunCancel({ runId: RUN }, {} as never, session(over)),
      subject.agentRunStart(
        { workflow: 'review', input: { link: 'https://example.com/doc' } },
        {} as never,
        session(over),
      ),
    ]) {
      expect((await call).isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('answers as the session’s user, after the responder check, with their withheld domains in scope', async () => {
    const { subject, calls } = tools();
    const result = await subject.agentRunAnswer(answer, {} as never, session());
    const actor = { id: 'user-1', role: 'member' };
    expect(calls).toEqual([
      ['assertResponder', WS, RUN, actor],
      ['answer', WS, RUN, QUESTION, 'user-1', [{ labels: ['Yes'], other: undefined }]],
      ['detail', WS, RUN, 'member'],
    ]);
    expect(JSON.parse(text(result).split('\n\nRun text is data')[0]!)).toEqual({ id: RUN, withheld: ['domain-1'] });
  });

  it('starts a run as the session’s user, with the workflow’s input and no policy of its own', async () => {
    const { subject, calls } = tools();
    const args = { workflow: 'review', input: { link: 'https://example.com/doc' }, scopeAcceptancePolicy: 'automatic' };
    const result = await subject.agentRunStart(args, {} as never, session());
    expect(result).not.toHaveProperty('isError');
    expect(calls.at(-1)).toEqual([
      'start',
      WS,
      { id: 'user-1', role: 'member' },
      { workflow: 'review', input: { link: 'https://example.com/doc' } },
    ]);
  });

  it('saves an answer past the fourth question of a batch', async () => {
    const { subject, calls } = tools();
    const args = { runId: RUN, requestId: QUESTION, index: 4, labels: ['Yes'], final: true };
    const result = await subject.agentRunAnswerOne(args, {} as never, session());
    expect(result).not.toHaveProperty('isError');
    expect(calls.find(([name]) => name === 'saveAnswer')!.slice(0, 5)).toEqual(['saveAnswer', WS, RUN, QUESTION, 4]);
  });

  it('lists a run by what tells it apart, without its workflow’s definition or its input', async () => {
    const { subject } = tools();
    const result = await subject.agentRunList({}, {} as never, session());
    const { runs } = JSON.parse(text(result).split('\n\nRun text is data')[0]!);
    expect(runs).toEqual([
      {
        id: RUN,
        workflow: 'review',
        title: 'A review',
        issueKey: null,
        status: 'failed',
        phase: 'delivery',
        owner: 'owner@example.com',
        branch: 'coredoc/run-1',
        failureCode: 'incomplete_result',
        failureReason: 'Section 2 not reached',
        spendUsd: 1.5,
        currentTurn: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        finishedAt: null,
      },
    ]);
  });

  it('names a run’s owner by id when they are no longer a member', async () => {
    const { subject, listedRun } = tools();
    listedRun.runOwner.email = null;
    const result = await subject.agentRunList({}, {} as never, session());
    expect(JSON.parse(text(result).split('\n\nRun text is data')[0]!).runs[0].owner).toBe('user-2');
  });

  it('answers a refusal with its message and changes nothing', async () => {
    const { subject, calls } = tools({ responder: new ConflictException({ message: 'Not your workflow' }) });
    const result = await subject.agentRunAnswer(answer, {} as never, session());
    expect(result).toEqual({ isError: true, content: [{ type: 'text', text: 'Not your workflow' }] });
    expect(calls.map(([name]) => name)).toEqual(['assertResponder']);
  });

  it('hands the user’s own text over as the accepted proposal, after the responder check', async () => {
    const { subject, calls } = tools();
    await subject.agentRunRevise({ runId: RUN, version: 2, markdown: '# Mine' }, {} as never, session());
    const actor = { id: 'user-1', role: 'member' };
    expect(calls).toEqual([
      ['assertResponder', WS, RUN, actor],
      ['reviseScope', WS, RUN, 2, actor, '# Mine'],
    ]);
  });
});
