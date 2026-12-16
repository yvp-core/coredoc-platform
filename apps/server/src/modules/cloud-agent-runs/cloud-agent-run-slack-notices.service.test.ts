import { describe, expect, it } from 'vitest';
import { questionsWaitingLine } from './cloud-agent-run-slack-notices.service.js';

describe('the questions a Slack message says are waiting', () => {
  it('counts the questions without a saved answer, and splits them only when a consultant has some', () => {
    expect(questionsWaitingLine([{ team: 2, consultant: 0 }])).toBe('Questions waiting: 2.');
    expect(
      questionsWaitingLine([
        { team: 25, consultant: 40 },
        { team: 1, consultant: 0 },
      ]),
    ).toBe('Questions waiting: 66 (consultant 40, team 26).');
    expect(questionsWaitingLine([{ team: 0, consultant: 3 }])).toBe('Questions waiting: 3 (consultant 3, team 0).');
  });

  it('says nothing when every answer is saved', () => {
    expect(questionsWaitingLine([])).toBeNull();
    expect(questionsWaitingLine([{ team: 0, consultant: 0 }])).toBeNull();
  });
});
