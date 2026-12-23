import { describe, expect, it } from 'vitest';
import { questionsCsv, questionsCsvName } from './questions-csv.js';
import type { AgentRunQuestion } from './types.js';

const OPTIONS = [
  { label: 'Compact', description: 'One line per item' },
  { label: 'Detailed', description: 'One section, with "notes"' },
];

const asked = (header: string, audience?: 'consultant' | 'team') => ({
  question: `Which layout suits ${header}?`,
  header,
  options: OPTIONS,
  multiSelect: false,
  ...(audience ? { audience } : {}),
});

const slot = (labels: string[], other?: string) => ({
  labels,
  ...(other ? { other } : {}),
  answeredBy: { userId: 'u1', email: 'person@example.test' },
  answeredAt: '2026-11-01T10:20:00.000Z',
});

const ASKED_AT = '2026-11-01T10:00:00.000Z';

function card(overrides: Partial<AgentRunQuestion>): AgentRunQuestion {
  return {
    requestId: 'q',
    kind: 'clarification',
    phase: 'questions',
    state: 'open',
    questions: [],
    answers: null,
    slots: null,
    askedAt: ASKED_AT,
    answeredAt: null,
    answeredBy: null,
    ...overrides,
  };
}

/** A minimal reader of the format, so the test checks what a spreadsheet program would get back. */
function parse(csv: string): string[][] {
  const rows: string[][] = [[]];
  let cell = '';
  let quoted = false;
  for (let at = 0; at < csv.length; at += 1) {
    const character = csv[at]!;
    if (quoted) {
      if (character === '"' && csv[at + 1] === '"') {
        cell += '"';
        at += 1;
      } else if (character === '"') quoted = false;
      else cell += character;
    } else if (character === '"') quoted = true;
    else if (character === ',') {
      rows.at(-1)!.push(cell);
      cell = '';
    } else if (character === '\r' && csv[at + 1] === '\n') {
      rows.at(-1)!.push(cell);
      cell = '';
      rows.push([]);
      at += 1;
    } else cell += character;
  }
  return rows.slice(0, -1);
}

/** The rows under the header, without the byte-order mark. */
const rows = (csv: string) => parse(csv.slice(1)).slice(1);
/** State, answer, answered at and answered by: the last four columns. */
const outcomes = (csv: string) => rows(csv).map((row) => row.slice(7));
/** The answer column of a request whose questions were each answered with one of the typed texts. */
const typedAnswers = (typed: string[]) =>
  rows(
    questionsCsv([
      card({ questions: typed.map((_, index) => asked(`section ${index + 1}`)), slots: typed.map((t) => slot([], t)) }),
    ]),
  ).map((row) => row[8]);

const OPTION_LINES = 'Compact: One line per item\nDetailed: One section, with "notes"';

describe('the questions and answers of a run as a CSV file', () => {
  it('holds one row per question of every clarification, in the order asked, numbered within its request', () => {
    const csv = questionsCsv([
      card({
        requestId: 'call',
        state: 'answered',
        questions: [asked('the summary')],
        answers: [{ labels: ['Compact'] }],
        // As the server sends an answer saved before answers carried their own time.
        slots: [{ labels: ['Compact'], answeredBy: null, answeredAt: null }],
        askedAt: '2026-11-01T09:00:00.000Z',
        answeredAt: '2026-11-01T09:30:00.000Z',
      }),
      card({ requestId: 'repository', kind: 'repository_request', questions: [asked('a repository')] }),
      card({
        requestId: 'round',
        batch: true,
        label: 'Round 2',
        questions: [asked('section 1', 'consultant'), asked('section 2', 'team'), asked('section 3')],
        slots: [slot(['Detailed']), null, slot(['Compact', 'Detailed'], 'and a summary')],
      }),
    ]);

    expect(
      csv.startsWith(
        '\uFEFFNumber,Round,Asked at,For whom,Topic,Question,Options,State,Answer,Answered at,Answered by\r\n',
      ),
    ).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(rows(csv)).toEqual([
      [
        '1',
        '',
        '2026-11-01T09:00:00.000Z',
        'team',
        'the summary',
        'Which layout suits the summary?',
        OPTION_LINES,
        'answered',
        'Compact',
        '2026-11-01T09:30:00.000Z',
        '',
      ],
      [
        '1',
        'Round 2',
        ASKED_AT,
        'consultant',
        'section 1',
        'Which layout suits section 1?',
        OPTION_LINES,
        'answered',
        'Detailed',
        '2026-11-01T10:20:00.000Z',
        'person@example.test',
      ],
      [
        '2',
        'Round 2',
        ASKED_AT,
        'team',
        'section 2',
        'Which layout suits section 2?',
        OPTION_LINES,
        'open',
        '',
        '',
        '',
      ],
      [
        '3',
        'Round 2',
        ASKED_AT,
        'team',
        'section 3',
        'Which layout suits section 3?',
        OPTION_LINES,
        'answered',
        'Compact, Detailed, and a summary',
        '2026-11-01T10:20:00.000Z',
        'person@example.test',
      ],
    ]);
  });

  it('says open only of an open request: a question its request was closed without is not answered', () => {
    const csv = questionsCsv([
      card({
        requestId: 'closed with the run',
        state: 'cancelled',
        questions: [asked('section 1'), asked('section 2')],
        slots: [slot(['Compact']), null],
      }),
      card({
        requestId: 'saved in part',
        state: 'answered',
        questions: [asked('section 1'), asked('section 2')],
        answers: [{ labels: ['Compact'] }, { labels: [] }],
        slots: [slot(['Compact']), null],
        answeredAt: '2026-11-01T11:00:00.000Z',
      }),
      card({ requestId: 'open', questions: [asked('section 2')], slots: null }),
    ]);

    const saved = ['answered', 'Compact', '2026-11-01T10:20:00.000Z', 'person@example.test'];
    expect(outcomes(csv)).toEqual([
      saved,
      ['not answered', '', '', ''],
      saved,
      ['not answered', '', '', ''],
      ['open', '', '', ''],
    ]);
  });

  it('tells an answer the assume policy gave from a person’s, with the time of its request', () => {
    const assumed = { labels: [], other: 'Choose the option you judge best.' };
    const csv = questionsCsv([
      card({
        state: 'auto_answered',
        questions: [asked('section 1')],
        answers: [assumed],
        slots: [{ ...assumed, answeredBy: null, answeredAt: null }],
        answeredAt: '2026-11-01T10:00:01.000Z',
      }),
    ]);

    expect(outcomes(csv)).toEqual([
      ['answered automatically', 'Choose the option you judge best.', '2026-11-01T10:00:01.000Z', ''],
    ]);
  });

  it('tells two requests with one label apart by when each was asked', () => {
    const csv = questionsCsv([
      card({ label: 'Round 2', state: 'answered', questions: [asked('section 1')], slots: [null] }),
      card({ label: 'Round 2', questions: [asked('section 1')], askedAt: '2026-11-02T08:00:00.000Z' }),
    ]);

    expect(rows(csv).map((row) => [row[1], row[2], row[7]])).toEqual([
      ['Round 2', ASKED_AT, 'not answered'],
      ['Round 2', '2026-11-02T08:00:00.000Z', 'open'],
    ]);
  });

  it('quotes commas, quotes and line breaks, so that nothing typed in a cell starts another cell or row', () => {
    const typed = ['a, b', 'say "yes"', 'first line\nsecond line', 'x","=1+1","y', 'x"\r\n=1+1,"y'];
    const csv = questionsCsv([
      card({ questions: typed.map((_, index) => asked(`section ${index + 1}`)), slots: typed.map((t) => slot([], t)) }),
    ]);

    expect(csv).toContain(',answered,"x"",""=1+1"",""y",');
    expect(rows(csv)).toHaveLength(typed.length);
    for (const row of rows(csv)) expect(row).toHaveLength(11);
    expect(rows(csv).map((row) => row[8])).toEqual(typed);
  });

  it.each([
    ['an equals sign', '=SUM(A1:A2)'],
    ['a plus sign', '+1 for compact'],
    ['a minus sign', '-'],
    ['an at sign', '@everyone decides'],
    ['a tab', '\tindented'],
    ['a carriage return', '\rreturned'],
    ['a line feed', '\nnext line'],
    ['a full-width equals sign', '＝1+1'],
    ['a full-width plus sign', '＋1'],
    ['a full-width minus sign', '－1'],
    ['a full-width at sign', '＠x'],
    ['a tab before a formula', '\t=1+1'],
    ['a carriage return before a formula', '\r=1+1'],
    ['a line feed before a formula', '\n=1+1'],
    ['a space before a formula', ' =1+1'],
    ['a no-break space before a formula', '\u00a0=1+1'],
    ['a byte-order mark before a formula', '\uFEFF=1+1'],
    ['a zero-width space before a formula', '\u200b@x'],
  ])('keeps a cell that starts with %s from running as a formula', (_name, typed) => {
    expect(typedAnswers([typed])).toEqual([`'${typed}`]);
  });

  it('leaves every other cell as it was typed', () => {
    const plain = [
      'Compact',
      '"=1+1"',
      "'=1+1",
      '|x',
      '%x',
      ';=1+1',
      '0x1',
      '1,5',
      'a\tb',
      'a = b',
      'αβγ, δεζ',
      ' spaced',
    ];
    expect(typedAnswers(plain)).toEqual(plain);
  });

  it('guards the cells the agent wrote and the name of who answered, not only the answer', () => {
    const csv = questionsCsv([
      card({
        label: '=HYPERLINK("x")',
        questions: [
          {
            question: '@SUM(1) what?',
            header: '-topic',
            options: [
              { label: '=first', description: '+one' },
              { label: 'Second', description: '=2' },
            ],
            multiSelect: false,
          },
        ],
        slots: [{ ...slot(['=first']), answeredBy: { userId: 'u1', email: '=person@example.test' } }],
      }),
    ]);

    expect(rows(csv)).toEqual([
      [
        '1',
        `'=HYPERLINK("x")`,
        ASKED_AT,
        'team',
        `'-topic`,
        `'@SUM(1) what?`,
        // One cell: only its first character could start a formula.
        `'=first: +one\nSecond: =2`,
        'answered',
        `'=first`,
        '2026-11-01T10:20:00.000Z',
        `'=person@example.test`,
      ],
    ]);
  });
});

describe('the name of the file', () => {
  const run = (displayTitle: string | null, issueKey: string | null = null) => ({
    displayTitle,
    issueKey,
    workflow: { title: 'Review' },
  });
  const day = new Date(2026, 10, 3, 23, 30);

  it('is the name of the run and the day, without what a file name cannot hold', () => {
    expect(questionsCsvName(run('Export schedule: review 2/3'), day)).toBe(
      'Export-schedule-review-2-3-questions-2026-11-03.csv',
    );
    expect(questionsCsvName(run(null, 'PROJ-7'), day)).toBe('PROJ-7-questions-2026-11-03.csv');
    expect(questionsCsvName(run(null), day)).toBe('Review-questions-2026-11-03.csv');
    expect(questionsCsvName(run('αβγ δεζ'), day)).toBe('αβγ-δεζ-questions-2026-11-03.csv');
    expect(questionsCsvName(run('///'), day)).toBe('run-questions-2026-11-03.csv');
  });
});
