import { describe, expect, it } from 'vitest';
import type { CloudAgentRunQuestion } from '../../generated/prisma/client.js';
import {
  decidedAnswers,
  projectAsked,
  projectQuestion,
  savedAnswers,
  sdkAnswers,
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
