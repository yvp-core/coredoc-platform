import { describe, expect, it } from 'vitest';
import {
  conversationItems,
  durationText,
  openQuestionItemId,
  runSpan,
  runStages,
  runStatusLine,
  stageTarget,
} from './agent-run-page.js';
import type { AgentRunDetail, AgentRunEvent, AgentRunQuestion, AgentRunSpec, AgentRunTurnActivity } from './types.js';

const at = (hour: number, minute: number) =>
  `2026-10-10T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

function status(seq: number, to: string, time: string): AgentRunEvent {
  return { seq, type: 'status_changed', payload: { to }, truncated: false, createdAt: time };
}

function run(overrides: Partial<AgentRunDetail> = {}): AgentRunDetail {
  return {
    id: 'r1',
    issueKey: 'PROJ-7',
    input: null,
    displayTitle: null,
    workflow: {
      id: 'default',
      title: 'Jira issue to pull requests',
      repositories: 'write',
      delivery: 'pull-request',
      phases: [
        { id: 'scope', gate: 'acceptance' },
        { id: 'implement', gate: 'none' },
      ],
    },
    status: 'done',
    phase: 'delivery',
    trigger: 'manual',
    startedBy: 'u1',
    previousRunId: null,
    changeId: 'c1',
    runOwner: { userId: 'u1', email: null },
    scopeQuestionsPolicy: 'pause',
    implementQuestionsPolicy: 'pause',
    scopeAcceptancePolicy: 'required',
    model: null,
    branch: 'coredoc/PROJ-7',
    notes: null,
    seeds: [],
    failureCode: null,
    failureReason: null,
    continuations: 0,
    spend: { usd: 0, maxUsd: 5, unknownTurns: 0 },
    currentTurn: null,
    createdAt: at(13, 58),
    startedAt: at(13, 58),
    finishedAt: at(15, 23),
    issueUrl: null,
    latestSpec: null,
    consultants: [],
    repositories: [],
    droppedSeeds: [],
    assumptions: [],
    openQuestion: null,
    questions: [],
    ...overrides,
  };
}

const LIFE = [
  status(1, 'queued', at(13, 58)),
  status(2, 'scoping', at(13, 58)),
  status(3, 'awaiting_scope_acceptance', at(14, 9)),
  status(4, 'scoping', at(14, 21)),
  status(5, 'awaiting_scope_acceptance', at(14, 26)),
  status(6, 'implementing', at(14, 28)),
  status(7, 'awaiting_answer', at(14, 47)),
  status(8, 'implementing', at(14, 55)),
  status(9, 'delivering', at(15, 21)),
  status(10, 'done', at(15, 23)),
];

const claimed = (seq: number, kind: string, time: string): AgentRunEvent => ({
  seq,
  type: 'turn_started',
  payload: { kind },
  truncated: false,
  createdAt: time,
});

describe('runStages', () => {
  it('names each `running` stretch by the phase of the turn claimed next, in a workflow with its own phase ids', () => {
    const review = run({
      status: 'running',
      phase: 'report',
      finishedAt: null,
      workflow: {
        id: 'contract-review',
        title: 'Contract review',
        repositories: 'none',
        delivery: 'none',
        phases: [
          { id: 'questions', gate: 'acceptance' },
          { id: 'review', gate: 'acceptance' },
          { id: 'report', gate: 'none' },
        ],
      },
    });
    const events = [
      status(1, 'queued', at(9, 0)),
      status(2, 'running', at(9, 0)),
      claimed(3, 'questions', at(9, 1)),
      status(4, 'awaiting_scope_acceptance', at(9, 10)),
      status(5, 'running', at(9, 20)),
      claimed(6, 'questions', at(9, 21)),
      status(7, 'awaiting_scope_acceptance', at(9, 30)),
      status(8, 'running', at(9, 35)),
      claimed(9, 'review', at(9, 36)),
      status(10, 'awaiting_scope_acceptance', at(9, 40)),
      // The turn of the last phase is still queued: the run's own phase names it.
      status(11, 'running', at(9, 45)),
    ];
    expect(runStages(review, events, new Date(at(10, 0))).map((stage) => [stage.kind, stage.name])).toEqual([
      ['phase', 'questions'],
      ['review', 'Review'],
      ['phase', 'questions v2'],
      ['review', 'Review v2'],
      ['phase', 'review'],
      ['review', 'Review'],
      ['phase', 'report'],
    ]);
  });

  it('folds the queue into the next stage and a question’s wait into the stage it interrupts, numbering repeats', () => {
    const stages = runStages(run(), LIFE, new Date(at(16, 0)));
    expect(
      stages.map((stage) => [stage.name, stage.startedAt, stage.durationSeconds / 60, stage.waitingSeconds / 60]),
    ).toEqual([
      ['Scope', at(13, 58), 11, 0],
      ['Review', at(14, 9), 12, 12],
      ['Scope v2', at(14, 21), 5, 0],
      ['Review v2', at(14, 26), 2, 2],
      ['Implement', at(14, 28), 53, 8],
      ['Delivery', at(15, 21), 2, 0],
    ]);
    expect(runSpan(run(), stages, new Date(at(16, 0)))).toEqual({
      startedAt: at(13, 58),
      endedAt: at(15, 23),
      durationSeconds: 85 * 60,
    });
  });

  it('keeps the last stage open and counting while the run is active, events in any order', () => {
    const active = run({ status: 'awaiting_answer', finishedAt: null });
    const stages = runStages(active, [...LIFE.slice(0, 7)].reverse(), new Date(at(14, 50)));
    const last = stages.at(-1)!;
    expect([last.name, last.endedAt, last.durationSeconds / 60, last.waitingSeconds / 60]).toEqual([
      'Implement',
      null,
      22,
      3,
    ]);
    expect(runSpan(active, stages, new Date(at(14, 50))).endedAt).toBeNull();
  });

  it('has no stages before the first status change, and ignores what it does not know', () => {
    expect(runStages(run({ status: 'queued', finishedAt: null }), [], new Date(at(14, 0)))).toEqual([]);
    expect(
      runStages(
        run(),
        [{ seq: 1, type: 'status_changed', payload: {}, truncated: false, createdAt: at(14, 0) }],
        new Date(),
      ),
    ).toEqual([]);
  });
});

describe('durationText', () => {
  it.each([
    [45, '45 s'],
    [11 * 60, '11 min'],
    [85 * 60, '1 h 25 min'],
    [120 * 60, '2 h'],
  ])('%s s reads %s', (seconds, text) => {
    expect(durationText(seconds)).toBe(text);
  });
});

function spec(version: number, specStatus: AgentRunSpec['status'], proposedAt: string, reviewedAt: string | null) {
  return {
    version,
    status: specStatus,
    title: `v${version}`,
    summary: '',
    markdown: '',
    repositories: [],
    risks: [],
    intentReferences: [],
    assumptions: [],
    droppedSeeds: [],
    candidates: [],
    proposedAt,
    reviewedBy: reviewedAt ? 'u1' : null,
    reviewedAt,
    reviewText: specStatus === 'changes_requested' ? 'Keep the table' : null,
    autoAccepted: false,
  } satisfies AgentRunSpec;
}

function turn(ordinal: number, kind: AgentRunTurnActivity['kind'], startedAt: string): AgentRunTurnActivity {
  return {
    id: `t${ordinal}`,
    ordinal,
    kind,
    state: 'completed',
    outcome: null,
    startedAt,
    endedAt: null,
    durationSeconds: 60,
    spendUsd: null,
    toolCalls: 1,
    failedToolCalls: 0,
  };
}

describe('conversationItems', () => {
  const finished = run({
    latestSpec: spec(2, 'accepted', at(14, 26), at(14, 27)),
    questions: [
      {
        requestId: 'q1',
        kind: 'clarification',
        phase: 'implement',
        state: 'answered',
        questions: [],
        answers: [],
        askedAt: at(14, 47),
        answeredAt: at(14, 55),
        answeredBy: 'u1',
      },
    ],
    result: { summary: 'Added --format json', repositories: [], notes: '' },
    pullRequests: [
      {
        repository: 'cli',
        number: 131,
        url: 'https://github.com/o/cli/pull/131',
        state: 'open',
        draft: true,
        created: true,
        verifiedAt: at(15, 23),
      },
    ],
  });
  const specs = [spec(1, 'changes_requested', at(14, 9), at(14, 21)), spec(2, 'proposed', at(14, 26), null)];
  const turns = [
    turn(1, 'scope', at(13, 58)),
    turn(2, 'scope', at(14, 21)),
    turn(3, 'implement', at(14, 28)),
    turn(4, 'implement', at(14, 55)),
    turn(5, 'delivery', at(15, 21)),
    { ...turn(6, 'implement', at(16, 0)), startedAt: null },
  ];
  const events: AgentRunEvent[] = [
    {
      seq: 9,
      type: 'result',
      payload: { summary: 'Added', points: ['cli: JSON mode'] },
      truncated: false,
      createdAt: at(15, 19),
    },
  ];

  it('orders proposals, reviews, questions, the result and delivery with one line per started turn', () => {
    const items = conversationItems(finished, specs, turns, events);
    expect(items.map((item) => item.id)).toEqual([
      'started',
      'turn-t1',
      'spec-1',
      'review-1',
      'turn-t2',
      'spec-2',
      'accepted-2',
      'turn-t3',
      'question-q1',
      'turn-t4',
      'result',
      'turn-t5',
      'delivery',
      'ended',
    ]);
    const result = items.find((item) => item.kind === 'result');
    expect(result?.kind === 'result' && result.points).toEqual(['cli: JSON mode']);
  });

  it('keeps the failure a continuation reopened from, then the person’s message', () => {
    const continued: AgentRunEvent = {
      seq: 20,
      type: 'run_event',
      payload: {
        code: 'continued',
        text: 'Push again.',
        from: 'failed',
        failureCode: 'github_error',
        failureReason: 'Push refused',
        finishedAt: at(15, 0),
      },
      truncated: false,
      createdAt: at(15, 30),
    };
    const reopened = run({ status: 'running', phase: 'implement', finishedAt: null });
    const items = conversationItems(reopened, [], [], [continued]);
    expect(items.map((item) => item.id)).toEqual(['started', 'ended-20', 'continued-20']);
    expect(items[1]).toMatchObject({ status: 'failed', text: 'Failed (github_error): Push refused' });
    expect(items[2]).toMatchObject({ kind: 'continued', text: 'Push again.' });
  });

  it('shows the runner’s line about a session on its backup model, by its tag, with the time in local words', () => {
    const raw = (seq: number, line: string): AgentRunEvent => ({
      seq,
      turnId: 't3',
      type: 'raw',
      payload: { text: line },
      truncated: false,
      createdAt: at(14, 29),
    });
    const reset = '2026-10-12T08:00:00.000Z';
    const items = conversationItems(finished, specs, turns, [
      ...events,
      raw(5, '[init] model=model-b'),
      raw(4, `[fallback] Ran on the backup model model-b: model-a was at its usage limit until ${reset}.`),
      raw(6, 'Ran on the backup model model-b: a line without the tag stays in the trace.'),
    ]);

    const local = new Date(reset).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    expect(items.filter((item) => item.kind === 'fallback')).toEqual([
      {
        kind: 'fallback',
        id: 'fallback-4',
        at: at(14, 29),
        text: `Ran on the backup model model-b: model-a was at its usage limit until ${local}.`,
      },
    ]);
    // After the line of the turn it happened in, before what that turn led to.
    const ids = items.map((item) => item.id);
    expect(ids.slice(ids.indexOf('turn-t3'), ids.indexOf('turn-t3') + 3)).toEqual([
      'turn-t3',
      'fallback-4',
      'question-q1',
    ]);
  });

  it('reads a partial result as delivered work with unmet criteria, not as a bare failure code', () => {
    const partial = run({
      status: 'failed',
      failureCode: 'incomplete_result',
      failureReason: 'AC-2: not met',
      finishedAt: at(15, 0),
    });
    expect(conversationItems(partial, [], [], []).at(-1)).toMatchObject({
      status: 'partial',
      text: 'Partial result: the work is delivered, and these acceptance criteria are not met: AC-2: not met',
    });
  });

  it('offers the review actions on the newest proposal only while the run waits for acceptance', () => {
    const waiting = run({ status: 'awaiting_scope_acceptance', finishedAt: null, latestSpec: specs[1]! });
    const reviewable = conversationItems(waiting, specs, [], [])
      .filter((item) => item.kind === 'proposal')
      .map((item) => item.kind === 'proposal' && item.reviewable);
    expect(reviewable).toEqual([false, true]);
  });

  it('jumps from a stage to the last thing that happened in it', () => {
    const items = conversationItems(finished, specs, turns, events);
    const stages = runStages(finished, LIFE, new Date(at(16, 0)));
    expect(stages.map((stage) => stageTarget(stage, items))).toEqual([
      'spec-1',
      'review-1',
      'spec-2',
      'accepted-2',
      'result',
      'ended',
    ]);
  });
});

describe('runStatusLine', () => {
  const asked = (header: string, audience?: 'consultant' | 'team') => ({
    question: `Which ${header}?`,
    header,
    options: [{ label: 'A', description: '' }],
    multiSelect: false,
    ...(audience ? { audience } : {}),
  });
  const card = (overrides: Partial<AgentRunQuestion> = {}): AgentRunQuestion => ({
    requestId: 'q1',
    kind: 'clarification',
    phase: 'questions',
    state: 'open',
    questions: [asked('Layout'), asked('Order', 'team'), asked('Scope', 'consultant'), asked('Depth', 'consultant')],
    answers: null,
    slots: [null, { labels: ['A'], answeredBy: null, answeredAt: null }, null, null],
    askedAt: at(14, 0),
    answeredAt: null,
    answeredBy: null,
    ...overrides,
  });

  it('counts the open questions of the waiting card by who answers them, and points at the card', () => {
    const open = card();
    expect(runStatusLine(run({ status: 'awaiting_answer', phase: 'scope', openQuestion: open }))).toEqual({
      text: 'Awaiting an answer · open questions: 1 for the team, 2 for the consultant',
      tone: 'warn',
      openItemId: 'question-q1',
    });
  });

  it('shows the progress of a request with more than four questions, split when a consultant has some', () => {
    const questions = [
      asked('One', 'consultant'),
      asked('Two', 'consultant'),
      asked('Three'),
      asked('Four'),
      asked('Five'),
      asked('Six'),
    ];
    const saved = { labels: ['A'], answeredBy: null, answeredAt: null };
    const open = card({ questions, slots: [saved, null, saved, saved, null, null] });
    expect(runStatusLine(run({ status: 'awaiting_answer', phase: 'scope', openQuestion: open })).text).toBe(
      'Awaiting an answer · Consultant 1 of 2 · Team 2 of 4',
    );
    const team = card({ questions: questions.map(({ header }) => asked(header)), slots: null });
    expect(runStatusLine(run({ status: 'awaiting_answer', phase: 'scope', openQuestion: team })).text).toBe(
      'Awaiting an answer · 0 of 6 answered',
    );
  });

  it('names a repository request instead of counting it', () => {
    const request = card({ kind: 'repository_request', questions: [asked('Repository')], slots: null });
    expect(runStatusLine(run({ status: 'awaiting_answer', openQuestion: request })).text).toBe(
      'Awaiting an answer · a repository request waits for a decision',
    );
  });

  it('reads a working run by its phase, in the status badge’s words, and says when it waits for a runner', () => {
    expect(runStatusLine(run({ status: 'running', phase: 'implement' }))).toEqual({
      text: 'Implementing',
      tone: 'info',
      openItemId: null,
    });
    const queuedTurn = {
      id: 't1',
      kind: 'questions',
      state: 'queued' as const,
      ordinal: 2,
      attempt: 0,
      queuedAt: at(14, 0),
      claimedAt: null,
    };
    expect(runStatusLine(run({ status: 'running', phase: 'questions', currentTurn: queuedTurn })).text).toBe(
      'Running questions · waiting for an agent runner',
    );
    expect(runStatusLine(run({ status: 'awaiting_scope_acceptance', phase: 'scope' })).text).toBe(
      'Awaiting scope acceptance',
    );
  });

  it('words an ended run as its end in the conversation does', () => {
    expect(runStatusLine(run({ status: 'done' }))).toEqual({ text: 'Done', tone: 'ok', openItemId: null });
    expect(
      runStatusLine(run({ status: 'failed', failureCode: 'budget_exceeded', failureReason: 'Spend reached $5.00' })),
    ).toEqual({ text: 'Failed (budget_exceeded): Spend reached $5.00', tone: 'err', openItemId: null });
  });

  it('has no open question once the run left the waiting state', () => {
    expect(openQuestionItemId(run({ status: 'running', openQuestion: card() }))).toBeNull();
  });
});
