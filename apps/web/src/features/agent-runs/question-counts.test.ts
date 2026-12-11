import { describe, expect, it } from 'vitest';
import { questionCounts } from './question-counts.js';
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

  it('counts a card answered before slots existed as answered, with nobody to credit', () => {
    const counts = questionCounts(
      [card({ questions: [asked('Layout'), asked('Order')], answers: [{ labels: ['A'] }, { labels: ['A'] }] })],
      [],
    );
    expect(counts.team).toEqual({ asked: 2, open: 0, answered: 2 });
    expect(counts.answeredBy).toEqual([]);
  });
});
