import { describe, expect, it } from 'vitest';
import type { CloudAgentRunQuestion } from '../../generated/prisma/client.js';
import { CloudAgentRunConsultantService, projectRecord } from './cloud-agent-run-consultant.service.js';
import {
  batchOf,
  CloudAgentRunQuestionService,
  closedBatchText,
  consultantText,
  decidedAnswers,
  projectAsked,
  projectQuestion,
  recordQuestion,
  resumeText,
  savedAnswers,
  savedInPart,
  sdkAnswers,
  settleTurnQuestions,
  teamEventPayload,
  undeliveredClosedBatch,
  teamText,
  withAudience,
} from './cloud-agent-run-questions.service.js';

const QUESTIONS = [
  {
    question: 'Which layout?',
    header: 'Layout',
    options: [
      { label: 'Compact', description: 'One line per item' },
      { label: 'Detailed', description: 'One section per item' },
    ],
    multiSelect: false,
  },
  {
    question: 'Which formats?',
    header: 'Formats',
    options: [
      { label: 'CSV', description: 'Comma separated' },
      { label: 'JSON', description: 'Structured' },
    ],
    multiSelect: true,
  },
];

const STAMP = { answeredBy: 'user-1', answeredAt: '2026-11-30T10:00:00.000Z' };

function row(state: string, answers: unknown): CloudAgentRunQuestion {
  return {
    id: 'q-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    requestId: 'req-1',
    kind: 'clarification',
    phase: 'questions',
    state,
    toolUseId: 'tool-1',
    repositoryKey: null,
    questions: QUESTIONS,
    answers,
    askedInTurnId: null,
    resumeTurnId: null,
    askedAt: new Date('2026-11-30T09:00:00.000Z'),
    answeredAt: null,
    answeredBy: null,
  } as unknown as CloudAgentRunQuestion;
}

describe('stored answers', () => {
  it('reads an answered row written before slots carried stamps as before', () => {
    const old = row('answered', [{ labels: ['Detailed'] }, { labels: ['CSV'], other: 'XML' }]);

    expect(sdkAnswers(old)).toEqual({ 'Which layout?': 'Detailed', 'Which formats?': 'CSV, XML' });
    expect(JSON.parse(JSON.stringify(projectQuestion(old).answers))).toEqual([
      { labels: ['Detailed'] },
      { labels: ['CSV'], other: 'XML' },
    ]);
  });

  it('gives the resume the same text for stamped slots and keeps the stamps out of answers', () => {
    const stamped = row('answered', [
      { labels: ['Detailed'], ...STAMP },
      { labels: ['CSV'], other: 'XML', ...STAMP },
    ]);

    expect(sdkAnswers(stamped)).toEqual({ 'Which layout?': 'Detailed', 'Which formats?': 'CSV, XML' });
    expect(JSON.stringify(projectQuestion(stamped).answers)).not.toContain('user-1');
    expect(JSON.stringify(savedAnswers(stamped))).not.toContain('answeredAt');
  });

  it('counts partly saved slots of an open question as no answer, but shows them as saved', () => {
    const open = row('open', [{ labels: ['Compact'], ...STAMP }, null]);

    expect(decidedAnswers(open)).toBeNull();
    expect(projectQuestion(open).answers).toBeNull();
    expect(JSON.parse(JSON.stringify(savedAnswers(open)))).toEqual([{ labels: ['Compact'] }, null]);
  });

  it('shows nothing saved for an open question without slots, and what was saved once it was cancelled', () => {
    const cancelled = row('cancelled', [{ labels: ['Compact'], ...STAMP }, null]);

    expect(savedAnswers(row('open', null))).toBeNull();
    expect(savedAnswers(row('cancelled', null))).toBeNull();
    expect(JSON.parse(JSON.stringify(savedAnswers(cancelled)))).toEqual([{ labels: ['Compact'] }, null]);
    expect(projectQuestion(cancelled).answers).toBeNull();
    expect(sdkAnswers(cancelled)).toEqual({ 'Which layout?': '', 'Which formats?': '' });
  });
});

describe('question audience', () => {
  const asked = (text: string) => ({ ...QUESTIONS[0]!, question: text });

  it.each([
    ['Which layout? [consultant]'],
    ['Which layout? [Consultant]'],
    ['Which layout?[CONSULTANT]  \n'],
  ])('gives %j to the consultant and keeps its text as asked', (text) => {
    expect(withAudience(asked(text))).toEqual({ ...asked(text), audience: 'consultant' });
  });

  it.each([
    ['Which layout?'],
    ['Which [consultant] layout?'],
    ['Which layout? [consultant] now'],
  ])('leaves %j to the team', (text) => {
    expect(withAudience(asked(text))).toEqual(asked(text));
  });

  it('shows questions without the tag and with their audience, while the resume keeps the asked text', () => {
    const tagged = withAudience(asked('Which layout? [consultant] '));
    const record = row('answered', [{ labels: ['Compact'] }, { labels: ['CSV'] }]);
    record.questions = [tagged, QUESTIONS[1]] as never;

    expect(projectAsked(tagged)).toMatchObject({ question: 'Which layout?', audience: 'consultant' });
    expect(projectQuestion(record).questions.map((q) => [q.question, q.audience])).toEqual([
      ['Which layout?', 'consultant'],
      ['Which formats?', 'team'],
    ]);
    expect(sdkAnswers(record)).toEqual({ 'Which layout? [consultant] ': 'Compact', 'Which formats?': 'CSV' });
  });

  it('shows the team who saved each slot of an open record and when', () => {
    const open = row('open', [{ labels: ['Compact'], ...STAMP }, null]);

    expect(projectQuestion(open, new Map([['user-1', 'person@example.test']])).slots).toEqual([
      {
        labels: ['Compact'],
        other: undefined,
        answeredBy: { userId: 'user-1', email: 'person@example.test' },
        answeredAt: STAMP.answeredAt,
      },
      null,
    ]);
    expect(projectQuestion(row('answered', [{ labels: ['Detailed'] }, { labels: ['CSV'] }])).slots).toEqual([
      { labels: ['Detailed'], other: undefined, answeredBy: null, answeredAt: null },
      { labels: ['CSV'], other: undefined, answeredBy: null, answeredAt: null },
    ]);
  });
});

describe("the team's pieces of a question's text", () => {
  const STORED =
    '[team](2/5)[/team] Night rule [team](A-1)[/team] counts the hours. Is this right? [team](Q-3)[/team] [consultant]';

  it('shows the team every piece without its markers', () => {
    expect(teamText(STORED)).toBe('(2/5) Night rule (A-1) counts the hours. Is this right? (Q-3)');
  });

  it('shows the consultant none of the pieces, nor the whitespace before each', () => {
    expect(consultantText(STORED)).toBe('Night rule counts the hours. Is this right?');
  });

  it.each([
    ['A [team](A-1)[/team] B [team](A-2)[/team] C', 'A (A-1) B (A-2) C', 'A B C'],
    ['A[team](A-1)[/team] B', 'A(A-1) B', 'A B'],
    ['A \n [team](A-1)[/team]\tB', 'A \n (A-1)\tB', 'A\tB'],
    ['Is this right? [TEAM](Q-3)[/Team][consultant]', 'Is this right? (Q-3)', 'Is this right?'],
    ['A [team]x\ny[/team] B', 'A x\ny B', 'A B'],
  ])('reads %j as %j for the team and %j for the consultant', (stored, team, consultant) => {
    expect(teamText(stored)).toBe(team);
    expect(consultantText(stored)).toBe(consultant);
  });

  it.each([
    ['A [team](A-1) B'],
    ['A (A-1)[/team] B'],
    ['A [team](A-1) [team](A-2) B'],
    ['A [/team](A-1)[team] B'],
  ])('leaves the stray or unclosed marker of %j as plain text', (stored) => {
    expect(teamText(stored)).toBe(stored);
    expect(consultantText(stored)).toBe(stored);
  });

  it('takes the shortest piece, never one that holds another marker', () => {
    expect(teamText('A [team]x [team]y[/team] B')).toBe('A [team]x y B');
    expect(consultantText('A [team]x [team]y[/team] B')).toBe('A [team]x B');
  });

  it('keeps the stored text, so the answers go back to the agent under the text it asked', () => {
    const asked = { ...QUESTIONS[0]!, question: STORED };
    const tagged = withAudience(asked);
    const record = row('answered', [{ labels: ['Compact'] }, { labels: ['CSV'] }]);
    record.questions = [tagged, QUESTIONS[1]] as never;

    expect(tagged).toEqual({ ...asked, audience: 'consultant' });
    expect(projectAsked(tagged).question).toBe('(2/5) Night rule (A-1) counts the hours. Is this right? (Q-3)');
    expect(projectQuestion(record).questions[0]!.question).not.toContain('[team]');
    expect(sdkAnswers(record)).toEqual({ [STORED]: 'Compact', 'Which formats?': 'CSV' });
    expect(record.questions).toEqual([tagged, QUESTIONS[1]]);
  });

  it("shows the team the summary of the agent's AskUserQuestion call without any marker, even a cut one", () => {
    const summary = 'User has answered your questions: "[team](2/5)[/team] Night rule [team](A-';
    expect(teamEventPayload('tool', { name: 'AskUserQuestion', summary, isError: false })).toEqual({
      name: 'AskUserQuestion',
      summary: 'User has answered your questions: "(2/5) Night rule (A-',
      isError: false,
    });
    const other = { name: 'Read', summary: '[team] 3 lines', isError: false };
    expect(teamEventPayload('tool', other)).toBe(other);
    expect(teamEventPayload('message', { text: '[team]x[/team]' })).toEqual({ text: '[team]x[/team]' });
  });
});

describe('a request made through ask_questions', () => {
  const asked = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ ...QUESTIONS[0]!, question: `Which layout for ${index + 1}?` }));
  const batch = (toolUseId: string, count: number, answers: unknown = null) =>
    ({ ...row(answers ? 'answered' : 'open', answers), toolUseId, questions: asked(count) }) as CloudAgentRunQuestion;

  it('is told from an AskUserQuestion call by its tool use id, which carries its label', () => {
    expect(batchOf(row('open', null))).toBeNull();
    expect(batchOf(batch('ask_questions', 2))).toEqual({ label: null });
    expect(batchOf(batch('ask_questions:Round 2: second pass', 2))).toEqual({ label: 'Round 2: second pass' });
    expect(projectQuestion(batch('ask_questions:Round 2', 2)).label).toBe('Round 2');
    expect(projectQuestion(batch('ask_questions', 2)).label).toBeNull();
    expect(projectQuestion(row('open', null)).label).toBeNull();
    // A request without a label is still told from a call, which its label alone cannot say.
    expect(projectQuestion(batch('ask_questions', 2)).batch).toBe(true);
    expect(projectQuestion(row('open', null)).batch).toBe(false);
  });

  it('resumes with the answers alone, one numbered line per question in the order asked', () => {
    const answers = [
      { labels: ['Compact'], ...STAMP },
      { labels: [], other: 'Neither:\nsee the second page', ...STAMP },
      { labels: ['Compact', 'Detailed'], other: 'and a summary', ...STAMP },
    ];
    expect(resumeText(batch('ask_questions:Round 2', 3, answers))).toBe(
      [
        'These are the answers to the 3 questions of Round 2, in the order of the file:',
        '1. Compact',
        '2. Neither: see the second page',
        '3. Compact, Detailed, and a summary',
        'Continue where you stopped.',
      ].join('\n'),
    );
    expect(resumeText(batch('ask_questions', 1, [answers[0]])).split('\n')[0]).toBe(
      'These are the answers to the 1 question, in the order of the file:',
    );
  });

  it('keeps the questions in the resume text of an AskUserQuestion call', () => {
    const answered = row('answered', [{ labels: ['Compact'] }, { labels: ['CSV'] }]);
    expect(resumeText(answered)).toContain('- Which layout? Compact');
  });

  it('tells a continued run the answers saved on a batch closed before all were answered, keeping every number', () => {
    const closed = (toolUseId: string, answers: unknown) =>
      ({ ...batch(toolUseId, 4), state: 'cancelled', answers }) as CloudAgentRunQuestion;
    const saved = [
      { labels: ['Compact'], ...STAMP },
      null,
      { labels: [], other: 'Neither:\u2029see page two', ...STAMP },
      null,
    ];

    expect(closedBatchText(closed('ask_questions:Round 2', saved))).toBe(
      [
        'The questions of Round 2 were closed before all were answered. These are the answers saved, in the order of the file:',
        '1. Compact',
        '2.',
        '3. Neither: see page two',
        '4.',
      ].join('\n'),
    );
    expect(closedBatchText(closed('ask_questions', saved))!.split('\n')[0]).toBe(
      'The questions were closed before all were answered. These are the answers saved, in the order of the file:',
    );
    // Nothing saved, still open, answered, or not a batch: nothing to tell.
    expect(closedBatchText(closed('ask_questions', null))).toBeNull();
    expect(closedBatchText(closed('ask_questions', [null, null, null, null]))).toBeNull();
    expect(closedBatchText({ ...closed('ask_questions', saved), state: 'open' } as CloudAgentRunQuestion)).toBeNull();
    expect(closedBatchText(closed('toolu_1', saved))).toBeNull();
  });

  it('refuses a call that is not a batch under the marker a batch is stored with', async () => {
    const run = {
      workflowShape: {
        id: 'review',
        title: 'Review',
        repositories: 'none',
        delivery: 'none',
        phases: [{ id: 'questions', gate: 'none' }],
        questionBatches: true,
      },
    } as never;
    for (const toolUseId of ['ask_questions', 'ask_questions:Round 2']) {
      expect(await recordQuestion({} as never, run, 'turn-1', { toolUseId, questions: asked(2) }, new Date())).toEqual({
        state: 'refused',
        reason: 'That tool use id is kept for ask_questions.',
        stop: false,
      });
    }
  });

  it('is refused, before anything is stored, without the workflow’s switch; so are five questions in one call', async () => {
    const shape = { id: 'review', title: 'Review', repositories: 'none', delivery: 'none', phases: [] };
    const run = (questionBatches: boolean) =>
      ({
        workflowShape: {
          ...shape,
          phases: [{ id: 'questions', gate: 'none' }],
          ...(questionBatches ? { questionBatches } : {}),
        },
      }) as never;
    const nothing = {} as never;
    const at = new Date('2026-11-30T09:00:00.000Z');

    const withoutSwitch = await recordQuestion(
      nothing,
      run(false),
      'turn-1',
      { toolUseId: 'ask_questions', questions: asked(2), batch: {} },
      at,
    );
    const fiveInACall = await recordQuestion(
      nothing,
      run(true),
      'turn-1',
      { toolUseId: 'toolu_1', questions: asked(5) },
      at,
    );

    expect(withoutSwitch).toMatchObject({ state: 'refused', stop: false });
    expect(fiveInACall).toEqual({ state: 'refused', reason: 'One call asks at most 4 questions.', stop: false });
  });
});

describe('the answers saved so far on a round of questions, handed to the run', () => {
  const AT = new Date('2026-11-30T12:00:00.000Z');
  const RUN = {
    id: 'run-1',
    workspaceId: 'ws-1',
    status: 'awaiting_answer',
    phase: 'questions',
    activeSince: null,
    activeSeconds: 0,
    trigger: 'manual',
    jiraIssueId: null,
    startedBy: null,
    lastEventSeq: 0,
  };
  const asked = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...QUESTIONS[0]!,
      question: `Which layout for ${index + 1}?${index === 0 ? ' [consultant]' : ''}`,
      ...(index === 0 ? { audience: 'consultant' } : {}),
    }));
  const round = (answers: unknown, toolUseId = 'ask_questions:Round 2', count = 4) =>
    ({ ...row('open', answers), toolUseId, questions: asked(count), askedInTurnId: 'turn-0' }) as CloudAgentRunQuestion;
  const FIRST_AND_THIRD = [
    { labels: ['Compact'], ...STAMP },
    null,
    { labels: [], other: 'Neither:\nsee page two', ...STAMP },
    null,
  ];

  /**
   * One run and one request, in memory, behind the calls the service makes. Every write to a request
   * takes the run lock first, so two requests at the same moment are these calls one after the other.
   */
  function store(question: CloudAgentRunQuestion, run: Record<string, unknown> = RUN) {
    const state = {
      run: { ...run },
      question: { ...question } as Record<string, unknown>,
      turns: [] as Array<{ id: string; state: string; inputText: string | null }>,
      events: [] as Array<{ type: string; payload: Record<string, unknown> }>,
    };
    const tx = {
      $queryRaw: async (_sql: unknown, runId: string, workspaceId: string) =>
        runId === state.run.id && workspaceId === state.run.workspaceId ? [{ id: runId }] : [],
      cloudAgentRun: {
        findFirst: async () => ({ ...state.run }),
        findFirstOrThrow: async () => ({ ...state.run }),
        update: async ({ data }: { data: Record<string, unknown> }) => {
          const { lastEventSeq, ...rest } = data;
          Object.assign(state.run, rest);
          if (lastEventSeq) (state.run.lastEventSeq as number) += (lastEventSeq as { increment: number }).increment;
          return { ...state.run };
        },
      },
      cloudAgentRunQuestion: {
        findFirst: async ({ where }: { where: { requestId?: string } }) =>
          !where.requestId || where.requestId === state.question.requestId ? { ...state.question } : null,
        findMany: async () => [{ ...state.question }],
        updateMany: async ({ where, data }: { where: { state: string }; data: Record<string, unknown> }) => {
          if (state.question.state !== where.state) return { count: 0 };
          Object.assign(state.question, data);
          return { count: 1 };
        },
        findUniqueOrThrow: async () => ({ ...state.question }),
        update: async ({ data }: { data: Record<string, unknown> }) => ({ ...Object.assign(state.question, data) }),
      },
      cloudAgentRunEvent: {
        createMany: async ({ data }: { data: typeof state.events }) => {
          state.events.push(...data);
        },
      },
      accessBinding: { findMany: async () => [{ resourceId: state.run.id }] },
      cloudAgentRunTurn: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          state.turns.find((turn) => turn.id === where.id) ?? null,
        count: async () => state.turns.filter((turn) => turn.state !== 'completed').length,
        aggregate: async () => ({ _max: { ordinal: state.turns.length || null } }),
        create: async ({ data }: { data: { inputText: string | null } }) => {
          const turn = { id: `turn-${state.turns.length + 1}`, state: 'queued', inputText: data.inputText };
          state.turns.push(turn);
          return { id: turn.id };
        },
      },
    };
    const prisma = { ...tx, $transaction: (work: (t: unknown) => unknown) => work(tx) } as never;
    const service = new CloudAgentRunQuestionService(prisma, () => AT);
    return { state, tx: tx as never, service, consultant: new CloudAgentRunConsultantService(prisma, service) };
  }
  const refusal = (code: string) => ({ response: expect.objectContaining({ code }) });
  const HANDED = 'The answers saved so far were already handed to the run';

  it('closes the request as answered with its empty slots kept, and resumes the run once with the answers so far', async () => {
    const { state, service } = store(round(FIRST_AND_THIRD));

    await service.saveInPart('ws-1', 'run-1', 'req-1', 'user-2');

    expect(state.question).toMatchObject({
      state: 'answered',
      answers: FIRST_AND_THIRD,
      answeredBy: 'user-2',
      answeredAt: AT,
      resumeTurnId: 'turn-1',
    });
    expect(savedInPart(state.question as never)).toBe(true);
    expect(state.run.status).toBe('running');
    expect(state.turns.map((turn) => turn.inputText)).toEqual([
      [
        'The answers of Round 2 were saved before all its questions were answered. These are the answers saved so far to its 4 questions, in the order of the file:',
        '1. Compact',
        '2.',
        '3. Neither: see page two',
        '4.',
        'A number with nothing after it has no answer yet.',
        'Continue where you stopped.',
      ].join('\n'),
    ]);
    expect(state.events.map((event) => [event.type, event.payload.state ?? event.payload.to])).toEqual([
      ['question_resolved', 'answered'],
      ['status_changed', 'running'],
    ]);
  });

  it('names no round when the request has no label', () => {
    const saved = { ...round(FIRST_AND_THIRD, 'ask_questions'), state: 'answered' } as CloudAgentRunQuestion;

    expect(resumeText(saved).split('\n')[0]).toBe(
      'The answers were saved before all the questions were answered. These are the answers saved so far to the 4 questions, in the order of the file:',
    );
  });

  it('is never told to a continued run a second time, as a closed round is', () => {
    const saved = { ...round(FIRST_AND_THIRD), state: 'answered' } as CloudAgentRunQuestion;

    expect(closedBatchText(saved)).toBeNull();
    expect(savedInPart(round(FIRST_AND_THIRD))).toBe(false);
    expect(savedInPart({ ...saved, state: 'cancelled' } as CloudAgentRunQuestion)).toBe(false);
  });

  it('shows the team and the consultant the saved answers, and no answer where none was saved', () => {
    const saved = { ...round(FIRST_AND_THIRD), state: 'answered', answeredAt: AT } as CloudAgentRunQuestion;

    expect(projectQuestion(saved).slots!.map((slot) => slot?.labels ?? null)).toEqual([['Compact'], null, [], null]);
    expect(JSON.parse(JSON.stringify(savedAnswers(saved)))).toEqual([
      { labels: ['Compact'] },
      null,
      { labels: [], other: 'Neither:\nsee page two' },
      null,
    ]);
    // The consultant's one question has its answer; its record is closed, with nothing left open in it.
    expect(projectRecord(saved)).toMatchObject({ state: 'answered', otherOpen: 0, answers: [{ labels: ['Compact'] }] });
    const unanswered = { ...saved, answers: [null, { labels: ['Compact'], ...STAMP }, null, null] };
    expect(projectRecord(unanswered as CloudAgentRunQuestion)).toMatchObject({ state: 'answered', answers: [null] });
  });

  it.each([
    ['a round with no saved answer', round(null), RUN, 'QUESTION_NOTHING_SAVED'],
    ['a round whose slots are all empty', round([null, null, null, null]), RUN, 'QUESTION_NOTHING_SAVED'],
    ['a request that is not a round', round(FIRST_AND_THIRD, 'toolu_1'), RUN, 'QUESTION_NOT_BATCH'],
    ['a run that is not waiting', round(FIRST_AND_THIRD), { ...RUN, status: 'running' }, 'RUN_STATE_CONFLICT'],
    ['a run that has ended', round(FIRST_AND_THIRD), { ...RUN, status: 'failed' }, 'RUN_TERMINAL'],
  ])('refuses %s and leaves the request and the run as they were', async (_name, question, run, code) => {
    const { state, service } = store(question, run);

    await expect(service.saveInPart('ws-1', 'run-1', 'req-1', 'user-2')).rejects.toMatchObject(refusal(code));

    expect(state.question).toEqual(question);
    expect(state.run).toEqual(run);
    expect(state.turns).toEqual([]);
  });

  it("refuses another workspace's run and a request the run does not have, as missing", async () => {
    const { state, service } = store(round(FIRST_AND_THIRD));

    await expect(service.saveInPart('ws-2', 'run-1', 'req-1', 'user-2')).rejects.toMatchObject(
      refusal('RUN_NOT_FOUND'),
    );
    await expect(service.saveInPart('ws-1', 'run-1', 'req-2', 'user-2')).rejects.toMatchObject(
      refusal('QUESTION_NOT_FOUND'),
    );
    expect(state.question.state).toBe('open');
    expect(state.turns).toEqual([]);
  });

  it('refuses a second press, and queues nothing more', async () => {
    const { state, service } = store(round(FIRST_AND_THIRD));
    await service.saveInPart('ws-1', 'run-1', 'req-1', 'user-2');

    await expect(service.saveInPart('ws-1', 'run-1', 'req-1', 'user-3')).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'QUESTION_ALREADY_ANSWERED',
        message: expect.stringContaining(HANDED),
      }),
    });

    expect(state.question.answeredBy).toBe('user-2');
    expect(state.turns).toHaveLength(1);
  });

  it('hands over an answer saved just before it', async () => {
    const { state, service } = store(round(FIRST_AND_THIRD));

    await service.saveAnswer('ws-1', 'run-1', 'req-1', 1, 'user-3', { labels: ['Detailed'] }, false);
    await service.saveInPart('ws-1', 'run-1', 'req-1', 'user-2');

    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]!.inputText!.split('\n').slice(1, 5)).toEqual([
      '1. Compact',
      '2. Detailed',
      '3. Neither: see page two',
      '4.',
    ]);
  });

  it('refuses an answer saved just after it with what happened, and saves nothing into the closed request', async () => {
    const { state, service } = store(round(FIRST_AND_THIRD));
    await service.saveInPart('ws-1', 'run-1', 'req-1', 'user-2');

    for (const final of [false, true]) {
      await expect(
        service.saveAnswer('ws-1', 'run-1', 'req-1', 1, 'user-3', { labels: ['Detailed'] }, final),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'QUESTION_ALREADY_ANSWERED',
          message: expect.stringContaining(HANDED),
        }),
      });
    }

    expect(state.question.answers).toEqual(FIRST_AND_THIRD);
    expect(state.turns).toHaveLength(1);
  });

  it('resumes once when the save that fills the last slot comes first, and once when it comes second', async () => {
    const lastOpen = [FIRST_AND_THIRD[0], { labels: ['Compact'], ...STAMP }, FIRST_AND_THIRD[2], null];
    const fill = (service: CloudAgentRunQuestionService) =>
      service.saveAnswer('ws-1', 'run-1', 'req-1', 3, 'user-3', { labels: ['Detailed'] }, true);

    const filledFirst = store(round(lastOpen));
    await fill(filledFirst.service);
    await expect(filledFirst.service.saveInPart('ws-1', 'run-1', 'req-1', 'user-2')).rejects.toMatchObject({
      response: expect.objectContaining({ message: 'This question has already been answered' }),
    });
    expect(filledFirst.state.turns.map((turn) => turn.inputText!.split('\n')[0])).toEqual([
      'These are the answers to the 4 questions of Round 2, in the order of the file:',
    ]);

    const handedFirst = store(round(lastOpen));
    await handedFirst.service.saveInPart('ws-1', 'run-1', 'req-1', 'user-2');
    await expect(fill(handedFirst.service)).rejects.toMatchObject(refusal('QUESTION_ALREADY_ANSWERED'));
    expect(handedFirst.state.turns.map((turn) => turn.inputText!.split('\n').at(-3))).toEqual(['4.']);
  });

  it('leaves the resume to the turn that asked while that turn is still ending', async () => {
    const { state, tx, service } = store(round(FIRST_AND_THIRD));
    state.turns.push({ id: 'turn-0', state: 'claimed', inputText: null });

    await service.saveInPart('ws-1', 'run-1', 'req-1', 'user-2');
    expect(state.turns).toHaveLength(1);
    expect(state.question).toMatchObject({ state: 'answered', resumeTurnId: null });

    state.turns[0]!.state = 'completed';
    expect(await settleTurnQuestions(tx, state.run as never, 'turn-0', AT)).toBe(true);
    expect(state.turns).toHaveLength(2);
    expect(state.turns[1]!.inputText).toContain('A number with nothing after it has no answer yet.');
    expect(state.question.resumeTurnId).toBe('turn-2');
  });

  describe('when the run stops before the turn that carries them has run', () => {
    const answered = (answers: unknown, resumeTurnId: string | null) =>
      ({ ...round(answers), state: 'answered', resumeTurnId }) as CloudAgentRunQuestion;
    const WHOLE = [0, 1, 2, 3].map(() => ({ labels: ['Compact'], ...STAMP }));
    /** What a continuation would still hand over, with the resume turn in the given state, or pruned. */
    const undelivered = (question: CloudAgentRunQuestion, turn?: string) => {
      const { state, tx } = store(question, { ...RUN, status: 'failed' });
      if (turn) state.turns.push({ id: 'turn-9', state: turn, inputText: null });
      return undeliveredClosedBatch(tx, state.run as never);
    };

    it.each([
      ['in part, its turn abandoned', answered(FIRST_AND_THIRD, 'turn-9'), 'abandoned'],
      ['whole, its turn abandoned', answered(WHOLE, 'turn-9'), 'abandoned'],
      ['in part, with no turn queued for them yet', answered(FIRST_AND_THIRD, null), undefined],
      ['whole, with no turn queued for them yet', answered(WHOLE, null), undefined],
    ])('the continuation carries the answers handed over %s, in the words of the resume', async (_name, row, turn) => {
      expect(await undelivered(row, turn)).toEqual({ id: 'q-1', text: resumeText(row) });
    });

    it.each([
      ['completed, also as failed', 'completed'],
      ['pruned', undefined],
    ])('the continuation repeats nothing once the turn that carried them is %s', async (_name, turn) => {
      expect(await undelivered(answered(FIRST_AND_THIRD, 'turn-9'), turn)).toBeNull();
      expect(await undelivered(answered(WHOLE, 'turn-9'), turn)).toBeNull();
    });

    it('treats the answers saved on a batch closed with the run the same way', async () => {
      const closed = (resumeTurnId: string | null, answers: unknown = FIRST_AND_THIRD) =>
        ({ ...round(answers), state: 'cancelled', resumeTurnId }) as CloudAgentRunQuestion;
      const text = closedBatchText(closed(null));

      expect(await undelivered(closed(null))).toEqual({ id: 'q-1', text });
      expect(await undelivered(closed('turn-9'), 'abandoned')).toEqual({ id: 'q-1', text });
      expect(await undelivered(closed('turn-9'), 'completed')).toBeNull();
      expect(await undelivered(closed('turn-9'))).toBeNull();
      // Nothing saved, still open, or answered by the assume policy in the tool's own result: nothing to carry.
      expect(await undelivered(closed(null, null))).toBeNull();
      expect(await undelivered(round(FIRST_AND_THIRD))).toBeNull();
      expect(await undelivered({ ...round(WHOLE), state: 'auto_answered' } as CloudAgentRunQuestion)).toBeNull();
    });

    it('hands them over once: after the hand-over, after the failure, and not again after the turn that took them', async () => {
      const { state, tx, service } = store(round(FIRST_AND_THIRD));
      await service.saveInPart('ws-1', 'run-1', 'req-1', 'user-2');
      const [resume] = state.turns;
      expect(await undeliveredClosedBatch(tx, state.run as never)).toBeNull();

      // The run fails before a runner takes the turn: it is abandoned with the run.
      resume!.state = 'abandoned';
      state.run.status = 'failed';
      expect(await undeliveredClosedBatch(tx, state.run as never)).toEqual({ id: 'q-1', text: resume!.inputText });

      // The continuation stamps its own turn on the request; once that turn has run there is nothing left to tell.
      state.turns.push({ id: 'turn-2', state: 'completed', inputText: null });
      state.question.resumeTurnId = 'turn-2';
      expect(await undeliveredClosedBatch(tx, state.run as never)).toBeNull();
    });
  });

  describe('what a consultant is told of a write to the closed request', () => {
    const CONSULTANT = { id: 'consultant-1', role: 'consultant' };
    const HANDED_ON =
      'The other answers of this group went on for processing before this question was answered. It returns as a new question if its answer is still needed.';
    const ANSWERED = 'This question has already been answered';
    /** The consultant's are questions 1 and 2; the team's 3 and 4. */
    const mixed = (state: string, answers: unknown) =>
      ({
        ...round(answers),
        state,
        questions: asked(4).map((question, index) =>
          index < 2 ? { ...question, audience: 'consultant' } : { ...question, audience: undefined },
        ),
      }) as CloudAgentRunQuestion;
    const told = async (work: Promise<unknown>) => {
      const error = await work.then(
        () => null,
        (reason: { response?: { code?: string; message?: string } }) => reason,
      );
      expect(error?.response?.code).toBe('QUESTION_ALREADY_ANSWERED');
      return error!.response!.message;
    };
    const save = (question: CloudAgentRunQuestion, index: number) =>
      told(
        store(question, { ...RUN, status: 'running' }).consultant.saveAnswer(
          'ws-1',
          'run-1',
          'req-1',
          index,
          CONSULTANT,
          { labels: ['Detailed'], other: undefined, final: false },
        ),
      );
    const slot = { labels: ['Compact'], ...STAMP };

    it('says its own unanswered question was left out, and nothing else of the hand-over', async () => {
      const inPart = mixed('answered', [slot, null, slot, null]);

      expect(await save(inPart, 1)).toBe(HANDED_ON);
      expect(await save(inPart, 0)).toBe(ANSWERED);
      expect(
        await told(
          store(inPart, { ...RUN, status: 'running' }).consultant.returnQuestion(
            'ws-1',
            'run-1',
            'req-1',
            1,
            CONSULTANT,
          ),
        ),
      ).toBe(HANDED_ON);
    });

    it('says the same whether or not the team left questions of its own unanswered', async () => {
      const teamLeftOne = mixed('answered', [slot, slot, slot, null]);
      const whole = mixed('answered', [slot, slot, slot, slot]);

      for (const index of [0, 1]) expect(await save(teamLeftOne, index)).toBe(await save(whole, index));
      expect(await save(teamLeftOne, 0)).toBe(ANSWERED);
    });

    it('answers for a question that is not its own, or does not exist, as before the hand-over existed', async () => {
      const inPart = mixed('answered', [slot, null, null, null]);

      for (const index of [2, 3, 99]) expect(await save(inPart, index)).toBe(ANSWERED);
      expect(await save(mixed('cancelled', [slot, null, null, null]), 1)).toBe(
        'This question was closed without an answer',
      );
    });
  });
});
