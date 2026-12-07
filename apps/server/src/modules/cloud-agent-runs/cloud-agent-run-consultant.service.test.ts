import { describe, expect, it } from 'vitest';
import type { CloudAgentRunQuestion } from '../../generated/prisma/client.js';
import { projectRecord } from './cloud-agent-run-consultant.service.js';
import { projectQuestion, sdkAnswers } from './cloud-agent-run-questions.service.js';

const OPTIONS = [
  { label: 'Yes', description: 'It is right' },
  { label: 'No', description: 'It is not' },
];

const TAGGED =
  '[team](2/5)[/team] Night rule [team](A-1)[/team] counts the hours. Is this right? [team](Q-3)[/team] [consultant]';
const HANDED = 'Which [team](A-2)[/team] layout? [team](Q-4)[/team]';
const TEAM_ONLY = 'Which formats? [team](Q-5)[/team]';

function record(): CloudAgentRunQuestion {
  return {
    id: 'q-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    requestId: 'req-1',
    kind: 'clarification',
    phase: 'questions',
    state: 'open',
    toolUseId: 'tool-1',
    repositoryKey: null,
    questions: [
      { question: TAGGED, header: 'Hours', options: OPTIONS, multiSelect: false, audience: 'consultant' },
      // A team question a member handed to the consultant later: no tag, the audience alone.
      { question: HANDED, header: 'Layout', options: OPTIONS, multiSelect: false, audience: 'consultant' },
      { question: TEAM_ONLY, header: 'Formats', options: OPTIONS, multiSelect: false },
    ],
    answers: null,
    askedInTurnId: null,
    resumeTurnId: null,
    askedAt: new Date('2026-11-30T09:00:00.000Z'),
    answeredAt: null,
    answeredBy: null,
  } as unknown as CloudAgentRunQuestion;
}

describe("the consultant's view of a question's text", () => {
  it("shows the consultant its questions without the team's pieces, the handed one too", () => {
    const view = projectRecord(record());

    expect(view.questions.map((question) => [question.index, question.question])).toEqual([
      [0, 'Night rule counts the hours. Is this right?'],
      [1, 'Which layout?'],
    ]);
    expect(JSON.stringify(view)).not.toMatch(/\[\/?team\]|\(2\/5\)|\(A-1\)|\(A-2\)|\(Q-[345]\)|consultant\]/);
  });

  it('shows the team the same questions with the pieces and without the markers', () => {
    expect(projectQuestion(record()).questions.map((question) => question.question)).toEqual([
      '(2/5) Night rule (A-1) counts the hours. Is this right? (Q-3)',
      'Which (A-2) layout? (Q-4)',
      'Which formats? (Q-5)',
    ]);
  });

  it('keys the answers for the agent by the stored text', () => {
    const answered = {
      ...record(),
      state: 'answered',
      answers: [{ labels: ['Yes'] }, { labels: ['No'] }, { labels: ['Yes'] }],
    };

    expect(Object.keys(sdkAnswers(answered as CloudAgentRunQuestion))).toEqual([TAGGED, HANDED, TEAM_ONLY]);
  });
});
