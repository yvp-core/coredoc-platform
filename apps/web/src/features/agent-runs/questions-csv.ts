/** The questions people were asked in a run and their answers, as a CSV file a spreadsheet program opens. */
import { runName } from './agent-run-presentation.js';
import type { AgentRun, AgentRunQuestion } from './types.js';

const COLUMNS = [
  'Number',
  'Round',
  'Asked at',
  'For whom',
  'Topic',
  'Question',
  'Options',
  'State',
  'Answer',
  'Answered at',
  'Answered by',
];

/**
 * A spreadsheet program runs a cell as a formula when it starts with `=`, `+`, `-` or `@`, in their
 * full-width forms too, and some skip spaces and invisible characters before one. A cell that starts
 * with a tab or a line break is unsafe whatever follows. Answers are typed by other people: the
 * apostrophe makes the cell text.
 */
const FORMULA_START = /^(?:[\t\r\n]|[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠])/u;

function cell(value: string | number): string {
  const text = String(value);
  const safe = FORMULA_START.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** Open only while its request is; a question its request was closed without is not answered. */
function rowState(card: AgentRunQuestion, answered: boolean): string {
  if (card.state === 'auto_answered') return 'answered automatically';
  if (answered) return 'answered';
  return card.state === 'open' ? 'open' : 'not answered';
}

/**
 * One row per question of every clarification of the run, in the order asked. A question's number is
 * its position in its request, as in the answers the agent gets; the time a request was asked tells
 * two requests with one label apart. The byte-order mark makes spreadsheet programs read the file as
 * UTF-8.
 */
export function questionsCsv(questions: readonly AgentRunQuestion[]): string {
  const rows = questions
    .filter((card) => card.kind === 'clarification')
    .flatMap((card) =>
      card.questions.map((asked, index) => {
        const slot = card.slots?.[index] ?? null;
        // A server from before answers were saved one by one sends no slots, only the answers.
        const answer = slot ?? (card.slots ? null : (card.answers?.[index] ?? null));
        return [
          index + 1,
          card.label ?? '',
          card.askedAt,
          asked.audience === 'consultant' ? 'consultant' : 'team',
          asked.header,
          asked.question,
          asked.options.map((option) => `${option.label}: ${option.description}`).join('\n'),
          rowState(card, answer !== null),
          answer ? [...answer.labels, ...(answer.other ? [answer.other] : [])].join(', ') : '',
          // An answer without its own time is as old as its request's: one saved before answers were stamped.
          answer ? (slot?.answeredAt ?? card.answeredAt ?? '') : '',
          slot?.answeredBy?.email ?? '',
        ];
      }),
    );
  return `\uFEFF${[COLUMNS, ...rows].map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`;
}

/** The run's name without what a file name cannot hold, then the day of the download. */
export function questionsCsvName(
  run: Pick<AgentRun, 'displayTitle' | 'issueKey'> & { workflow: Pick<AgentRun['workflow'], 'title'> },
  now: Date,
): string {
  const name = runName(run)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what a file name cannot hold.
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .trim()
    .replace(/\s+/g, '-');
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
  return `${name || 'run'}-questions-${day}.csv`;
}

export function downloadQuestionsCsv(
  run: Parameters<typeof questionsCsvName>[0],
  questions: readonly AgentRunQuestion[],
): void {
  const url = URL.createObjectURL(new Blob([questionsCsv(questions)], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = questionsCsvName(run, new Date());
  link.click();
  // Not in the same tick: the browser starts reading the file only after the click has been handled.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
