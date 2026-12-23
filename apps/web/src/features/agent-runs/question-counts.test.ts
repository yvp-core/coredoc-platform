import { describe, expect, it } from 'vitest';
import {
  isBatch,
  isLargeRequest,
  progressText,
  questionCounts,
  requestProgress,
  requestTimes,
  savedInPart,
} from './question-counts.js';
import type { AgentRunAnswerSlot, AgentRunQuestion } from './types.js';

const asked = (header: string, audience?: 'consultant' | 'team') => ({
  question: `Which ${header}?`,
  header,
  options: [{ label: 'A', description: '' }],
  multiSelect: false,
  ...(audience ? { audience } : {}),
});

const by = (userId: string | null): AgentRunAnswerSlot => ({
  labels: ['A'],
  answeredBy: userId ? { userId, email: `${userId}@example.test` } : null,
  answeredAt: null,
});

function card(overrides: Partial<AgentRunQuestion>): AgentRunQuestion {
  return {
    requestId: 'q',
    kind: 'clarification',
    phase: 'questions',
    state: 'answered',
    questions: [],
    answers: null,
    slots: null,
    askedAt: '2026-11-01T10:00:00.000Z',
    answeredAt: null,
    answeredBy: null,
    ...overrides,
  };
}

const CONSULTANTS = [
  { userId: 'c1', email: 'first@example.test' },
  { userId: 'c2', email: 'second@example.test' },
];

describe('questionCounts', () => {
  it('counts each question of a card, by who answers it, and the answers of each consultant', () => {
    const counts = questionCounts(
      [
        card({
          requestId: 'answered',
          questions: [asked('Layout'), asked('Scope', 'consultant')],
          slots: [by('m1'), by('c1')],
        }),
        card({
          requestId: 'open',
          state: 'open',
          questions: [asked('Order', 'team'), asked('Depth', 'consultant'), asked('Range', 'consultant')],
          slots: [null, by('c1'), null],
        }),
        card({ requestId: 'repository', kind: 'repository_request', questions: [asked('Repository')] }),
      ],
      CONSULTANTS,
    );
    expect(counts).toEqual({
      team: { asked: 3, open: 1, answered: 2 },
      consultants: { asked: 3, open: 1, answered: 2 },
      answeredBy: [
        { userId: 'c1', email: 'first@example.test', answered: 2 },
        { userId: 'c2', email: 'second@example.test', answered: 0 },
      ],
    });
  });

  it('leaves out questions answered automatically; a closed card’s unsaved question is neither open nor answered', () => {
    const counts = questionCounts(
      [
        card({ state: 'auto_answered', questions: [asked('Layout')], answers: [{ labels: ['A'] }] }),
        card({
          state: 'cancelled',
          questions: [asked('Scope', 'consultant'), asked('Depth', 'consultant')],
          slots: [by('c2'), null],
        }),
      ],
      CONSULTANTS,
    );
    expect(counts.team).toEqual({ asked: 0, open: 0, answered: 0 });
    expect(counts.consultants).toEqual({ asked: 2, open: 0, answered: 1 });
    expect(counts.answeredBy.find((row) => row.userId === 'c2')?.answered).toBe(1);
  });

  it('counts of a round saved in part only the questions that were answered: the run asks the others again', () => {
    const inPart = card({
      requestId: 'in-part',
      questions: [asked('Layout'), asked('Scope', 'consultant'), asked('Depth', 'consultant'), asked('Order')],
      answers: [{ labels: ['A'] }, { labels: [] }, { labels: ['A'] }, { labels: [] }],
      slots: [by('m1'), null, by('c1'), null],
    });
    const askedAgain = card({
      requestId: 'again',
      state: 'open',
      questions: [asked('Scope', 'consultant'), asked('Order')],
      slots: null,
    });

    expect(savedInPart(inPart)).toBe(true);
    expect(questionCounts([inPart], CONSULTANTS)).toMatchObject({
      team: { asked: 1, open: 0, answered: 1 },
      consultants: { asked: 1, open: 0, answered: 1 },
    });
    expect(questionCounts([inPart, askedAgain], CONSULTANTS)).toMatchObject({
      team: { asked: 2, open: 1, answered: 1 },
      consultants: { asked: 2, open: 1, answered: 1 },
    });
    // Its own line still tells how much of it was answered.
    expect(progressText(requestProgress(inPart))).toBe('Consultant 1 of 2 · Team 1 of 2');
  });

  it('tells a round saved in part from an open one, a whole one and one closed without an answer', () => {
    const slots = [by('m1'), null];
    expect(savedInPart(card({ state: 'open', slots }))).toBe(false);
    expect(savedInPart(card({ state: 'cancelled', slots }))).toBe(false);
    expect(savedInPart(card({ slots: [by('m1'), by('m1')] }))).toBe(false);
    expect(savedInPart(card({ slots: null, answers: [{ labels: ['A'] }] }))).toBe(false);
  });

  it('tells a round asked as one request by its flag, and by its heading on a server without the flag', () => {
    expect(isBatch(card({ batch: true }))).toBe(true);
    expect(isBatch(card({ batch: false, label: null }))).toBe(false);
    expect(isBatch(card({ label: 'Round 2' }))).toBe(true);
    expect(isBatch(card({}))).toBe(false);
  });

  it('counts a card answered before slots existed as answered, with nobody to credit', () => {
    const counts = questionCounts(
      [card({ questions: [asked('Layout'), asked('Order')], answers: [{ labels: ['A'] }, { labels: ['A'] }] })],
      [],
    );
    expect(counts.team).toEqual({ asked: 2, open: 0, answered: 2 });
    expect(counts.answeredBy).toEqual([]);
  });
});

describe('one request’s progress', () => {
  const round = (total: number, consultantEvery: number) =>
    Array.from({ length: total }, (_, index) =>
      asked(`Section ${index + 1}`, consultantEvery > 0 && index % consultantEvery === 0 ? 'consultant' : 'team'),
    );

  it('is shown only for a request with more than four questions', () => {
    expect([1, 4, 5, 200].map(isLargeRequest)).toEqual([false, false, true, true]);
  });

  it('counts the saved answers of an open request by who answers them', () => {
    const open = card({
      state: 'open',
      questions: round(65, 5),
      slots: Array.from({ length: 65 }, (_, index) => (index < 10 ? by('u1') : null)),
    });
    const progress = requestProgress(open);
    expect(progress).toEqual({ consultant: { answered: 2, total: 13 }, team: { answered: 8, total: 52 } });
    expect(progressText(progress)).toBe('Consultant 2 of 13 · Team 8 of 52');
  });

  it('reads without the split when no question is the consultant’s, and counts an answered request whole', () => {
    const answered = card({ questions: round(6, 0), slots: null });
    expect(progressText(requestProgress(answered))).toBe('6 of 6 answered');
    const onlyConsultant = card({ state: 'open', questions: round(5, 1), slots: null });
    expect(progressText(requestProgress(onlyConsultant))).toBe('Consultant 0 of 5');
  });
});

describe('the times of a request', () => {
  const saved = (answeredAt: string | null): AgentRunAnswerSlot => ({ labels: ['A'], answeredBy: null, answeredAt });
  const now = new Date('2026-11-01T12:30:00.000Z');

  it('an open request waits until now, and tells when its last answer was saved', () => {
    const open = card({
      state: 'open',
      slots: [saved('2026-11-01T10:20:00.000Z'), null, saved('2026-11-01T11:40:00.000Z'), saved(null)],
    });
    expect(requestTimes(open, now)).toEqual({
      askedAt: '2026-11-01T10:00:00.000Z',
      lastSavedAt: '2026-11-01T11:40:00.000Z',
      waitedSeconds: 9_000,
    });
    expect(requestTimes(card({ state: 'open', slots: null }), now).lastSavedAt).toBeNull();
  });

  it('an answered request waited until it was answered; one closed without an answer tells no wait', () => {
    const answered = card({ answeredAt: '2026-11-01T11:00:00.000Z', slots: [saved('2026-11-01T11:00:00.000Z')] });
    expect(requestTimes(answered, now).waitedSeconds).toBe(3_600);
    expect(requestTimes(card({ state: 'cancelled' }), now).waitedSeconds).toBeNull();
  });
});
