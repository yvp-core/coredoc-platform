import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { announcementText } from '../features/consultant/QuestionRecord.js';
import { createAppRouter } from '../router.js';

const RUN_A = '1a2b3c4d-0000-4000-8000-000000000001';
const RUN_B = '1a2b3c4d-0000-4000-8000-000000000002';
const RUN_C = '1a2b3c4d-0000-4000-8000-000000000003';

const LIST_PATH = '/api/v1/workspaces/ws1/consultant-runs';

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

function listRun(id: string, name: string | null, openQuestions: number, unansweredQuestions: number) {
  return { id, name, createdAt: hoursAgo(48), updatedAt: hoursAgo(1), openQuestions, unansweredQuestions };
}

const OPEN_RECORD = {
  requestId: 'r-open',
  state: 'open',
  questions: [
    {
      question: 'Which export format should be the default?',
      header: 'Format',
      options: [
        { label: 'CSV (Recommended)', description: 'Opens in spreadsheets' },
        { label: 'JSON', description: 'For integrations' },
      ],
      multiSelect: false,
    },
  ],
  answers: null,
  askedAt: hoursAgo(1),
  answeredAt: null,
};

const ANSWERED_RECORD = {
  requestId: 'r-answered',
  state: 'answered',
  questions: [
    {
      question: 'How should partial units round?',
      header: 'Rounding',
      options: [
        { label: 'Up', description: 'Always to the next unit', preview: 'In     Out\n7.05   7.25' },
        { label: 'Down', description: 'Always to the previous unit' },
      ],
      multiSelect: false,
    },
    {
      question: 'Which channels get the notice?',
      header: 'Channels',
      options: [
        { label: 'Email', description: 'A message to the inbox' },
        { label: 'Chat', description: 'A message in the team channel' },
      ],
      multiSelect: true,
    },
  ],
  answers: [{ labels: ['Up'] }, { labels: ['Email'], other: 'Only on weekdays' }],
  askedAt: hoursAgo(30),
  answeredAt: hoursAgo(26),
};

const CANCELLED_RECORD = {
  requestId: 'r-cancelled',
  state: 'cancelled',
  questions: [
    {
      question: 'Should archived items be included?',
      header: 'Archive',
      options: [
        { label: 'Yes', description: 'Include them' },
        { label: 'No', description: 'Leave them out' },
      ],
      multiSelect: false,
    },
  ],
  answers: null,
  askedAt: hoursAgo(40),
  answeredAt: null,
};

let role: string;
let listPages: Record<number, { runs: ReturnType<typeof listRun>[]; nextOffset: number | null }>;
let listStatus: number;
let questionsStatus: number;
let records: Record<string, unknown[]>;
let requested: string[];
let posts: { path: string; body: unknown }[];
let answerReply: { status: number; message?: string } | 'pending';
let heldReads: Array<() => void>;
let holdQuestionReads: boolean;
let unexpected: string[];
let otherReadsAllowed: boolean;

/** As the server sends a record: each question with its index in the record, and the team's open count. */
function served(list: unknown[] = []) {
  return list.map((record) => {
    const r = record as { requestId: string; questions: Array<Record<string, unknown>>; otherOpen?: number };
    return {
      ...r,
      questions: r.questions.map((q, i) => ({ index: i, ...q })),
      otherOpen: r.otherOpen ?? 0,
    };
  });
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  role = 'consultant';
  listPages = {
    0: {
      runs: [
        listRun(RUN_A, 'Export settings', 2, 0),
        listRun(RUN_B, null, 0, 1),
        listRun(RUN_C, 'Search filters', 0, 0),
      ],
      nextOffset: null,
    },
  };
  listStatus = 200;
  questionsStatus = 200;
  records = { [RUN_A]: [OPEN_RECORD, ANSWERED_RECORD, CANCELLED_RECORD], [RUN_B]: [CANCELLED_RECORD], [RUN_C]: [] };
  requested = [];
  posts = [];
  answerReply = { status: 200 };
  heldReads = [];
  holdQuestionReads = false;
  unexpected = [];
  otherReadsAllowed = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, 'http://local.test');
      const path = parsed.pathname;
      requested.push(url);
      const savePath = path.match(
        /^\/api\/v1\/workspaces\/ws1\/consultant-runs\/([^/]+)\/questions\/([^/]+)\/answers\/(\d+)$/,
      );
      if (init?.method === 'PUT' && savePath) {
        const body = JSON.parse(String(init.body)) as unknown;
        posts.push({ path, body });
        const [, runId, requestId, index] = savePath;
        const update = (change: (record: Record<string, unknown>) => Record<string, unknown>) => {
          records[runId!] = records[runId!]!.map((record) =>
            (record as { requestId: string }).requestId === requestId
              ? change(record as Record<string, unknown>)
              : record,
          );
        };
        if (answerReply === 'pending') return new Promise<Response>(() => undefined);
        const target = served(records[runId!]).find((record) => record.requestId === requestId) as
          | { questions: Array<{ index: number }>; answers: unknown[] | null; otherOpen: number }
          | undefined;
        // The path names the question's index in the record; a question no longer shown was taken back.
        const position = target?.questions.findIndex((q) => q.index === Number(index)) ?? -1;
        if (!target || position < 0)
          return json({ statusCode: 404, code: 'QUESTION_NOT_FOUND', message: 'Question not found' }, 404);
        // Like the server: a save whose `final` does not match the group saves nothing.
        const completes =
          target.otherOpen === 0 &&
          target.questions.every((_, i) => i === position || (target.answers?.[i] ?? null) !== null);
        if ((body as { final?: boolean }).final !== completes) {
          return json(
            { statusCode: 409, code: 'QUESTION_SLOTS_CHANGED', message: 'The saved answers of this group changed' },
            409,
          );
        }
        if (answerReply.status !== 200) {
          if (answerReply.status === 409) {
            // Someone else answered first: the next read shows the record as answered.
            update((record) => ({
              ...record,
              state: 'answered',
              answers: (record.questions as unknown[]).map(() => ({ labels: ['CSV (Recommended)'] })),
              answeredAt: new Date().toISOString(),
            }));
          }
          return json({ statusCode: answerReply.status, message: answerReply.message }, answerReply.status);
        }
        update((record) => {
          const { final: _final, ...answer } = body as Record<string, unknown>;
          const answers = ((record.answers as unknown[] | null) ?? (record.questions as unknown[]).map(() => null)).map(
            (saved, i) => (i === position ? answer : saved),
          );
          const complete = completes;
          return {
            ...record,
            answers,
            ...(complete ? { state: 'answered', answeredAt: new Date().toISOString() } : {}),
          };
        });
        const { openQuestions: _o, unansweredQuestions: _u, ...run } = listPages[0]!.runs.find((r) => r.id === runId)!;
        return json({ run, records: served(records[runId!]) });
      }
      const returnPath = path.match(
        /^\/api\/v1\/workspaces\/ws1\/consultant-runs\/([^/]+)\/questions\/([^/]+)\/return\/(\d+)$/,
      );
      if (init?.method === 'POST' && returnPath) {
        const [, runId, requestId, index] = returnPath;
        posts.push({ path, body: JSON.parse(String(init.body)) as unknown });
        // The question goes to the team: it leaves the record, the others keep their indexes.
        records[runId!] = served(records[runId!]).map((record) => {
          if (record.requestId !== requestId) return record;
          const kept = (_: unknown, position: number) => record.questions[position]!.index !== Number(index);
          const answers = (record as { answers?: unknown[] | null }).answers;
          return {
            ...record,
            questions: record.questions.filter(kept),
            answers: answers?.filter(kept) ?? null,
            otherOpen: record.otherOpen + 1,
          };
        });
        const { openQuestions: _o, unansweredQuestions: _u, ...run } = listPages[0]!.runs.find((r) => r.id === runId)!;
        return json({ run, records: served(records[runId!]) });
      }
      if (init?.method === 'POST' && path === '/api/v1/auth/web/logout') return json({});
      if (path === '/api/v1/me') {
        return json({
          user: { id: 'u1', email: 'c@example.test' },
          workspaces: [{ id: 'ws1', name: 'Acme', slug: 'acme', role, intentEnabled: false, agentRunsEnabled: true }],
        });
      }
      if (path === LIST_PATH) {
        if (listStatus !== 200) return json({ statusCode: listStatus, message: 'Forbidden' }, listStatus);
        return json(listPages[Number(parsed.searchParams.get('offset'))] ?? { runs: [], nextOffset: null });
      }
      const match = path.match(/^\/api\/v1\/workspaces\/ws1\/consultant-runs\/([^/]+)\/questions$/);
      if (match) {
        const runId = match[1]!;
        if (questionsStatus !== 200) return json({ statusCode: questionsStatus, message: 'Nope' }, questionsStatus);
        const listed = Object.values(listPages)
          .flatMap((page) => page.runs)
          .find((run) => run.id === runId);
        if (!listed || !records[runId]) return json({ statusCode: 404, message: 'Not found' }, 404);
        const { openQuestions: _o, unansweredQuestions: _u, ...run } = listed;
        const reply = json({ run, records: served(records[runId]) });
        if (holdQuestionReads) return new Promise<Response>((resolve) => heldReads.push(() => resolve(reply)));
        return reply;
      }
      if (otherReadsAllowed) return new Promise<Response>(() => undefined);
      unexpected.push(url);
      throw new Error(`Unexpected request: ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(unexpected).toEqual([]);
});

function head(tile: HTMLElement): HTMLElement {
  return tile.querySelector<HTMLElement>('button[aria-expanded]')!;
}

function tile(requestId: string, index: number): HTMLElement {
  return document.getElementById(`q-${requestId}-${index}`)!;
}

function mount(path: string) {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }) });
  render(<RouterProvider router={router} />);
  return router;
}

async function landsOn(router: ReturnType<typeof createAppRouter>, pathname: string) {
  await waitFor(() => expect(router.state.location.pathname).toBe(pathname));
}

describe('consultant routing', () => {
  it.each([
    '/w/acme',
    '/w/acme/repos',
    `/w/acme/agent-runs/${RUN_A}`,
    '/w/acme/unknown-page',
  ])('sends a consultant at %s to the consultant page', async (path) => {
    const router = mount(path);
    await landsOn(router, '/consultant/acme');
    expect(await screen.findByRole('navigation', { name: 'Runs' })).toBeInTheDocument();
  });

  it('sends a plain member at the consultant page back to the workspace', async () => {
    otherReadsAllowed = true;
    role = 'member';
    const router = mount('/consultant/acme');
    await landsOn(router, '/w/acme');
  });

  it('lets an admin open the consultant page with the preview strip in both narrow views', async () => {
    role = 'admin';
    const router = mount('/consultant/acme');
    const strip = await screen.findByText('Preview: this is what consultants see in this workspace.');
    expect(screen.getByRole('link', { name: 'Back to the workspace' })).toHaveAttribute('href', '/w/acme');
    expect(router.state.location.pathname).toBe('/consultant/acme');
    // Narrow width hides whichever of the list and the run is not shown; the strip sits outside both.
    expect(strip.closest('.hidden')).toBeNull();
    expect(screen.getByRole('main')).toHaveClass('hidden');

    fireEvent.click(await screen.findByRole('link', { name: /Export settings/ }));
    await screen.findByRole('heading', { level: 1, name: 'Export settings' });
    expect(screen.getByRole('navigation', { name: 'Runs' })).toHaveClass('hidden');
    expect(screen.getByText('Preview: this is what consultants see in this workspace.').closest('.hidden')).toBeNull();
  });

  it('shows no preview strip to a consultant', async () => {
    mount('/consultant/acme');
    await screen.findByRole('navigation', { name: 'Runs' });
    expect(screen.queryByText(/Preview: this is what consultants see/)).toBeNull();
  });
});

describe('consultant page', () => {
  it('lists runs with their badges and asks to choose one', async () => {
    mount('/consultant/acme');
    const nav = await screen.findByRole('navigation', { name: 'Runs' });
    const items = await within(nav).findAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Export settings2 waiting2 questions wait for an answerUpdated 1 hour ago',
      'Untitled run1 unanswered1 question was closed without an answerUpdated 1 hour ago',
      'Search filtersUpdated 1 hour ago',
    ]);
    expect(within(items[0]!).getByText('2 waiting')).toHaveAttribute('aria-hidden', 'true');
    expect(within(items[0]!).getByText('2 questions wait for an answer')).toHaveClass('sr-only');
    expect(within(items[1]!).getByText('1 unanswered').closest('span.bg-danger-wash')).not.toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Runs' })).toBeInTheDocument();
    expect(screen.getByText('Choose a run to see its questions.')).toBeInTheDocument();
    expect(requested.some((url) => url.includes('/questions'))).toBe(false);
  });

  it('shows the welcome note open on every load, with or without a run chosen', async () => {
    const first = mount('/consultant/acme');
    await screen.findByRole('navigation', { name: 'Runs' });
    const note = screen.getByText('Welcome').closest('details')!;
    expect(note).toHaveAttribute('open');
    expect(within(note).getAllByRole('listitem')).toHaveLength(4);
    expect(note).toHaveTextContent('Please answer from your own professional knowledge, without AI tools.');
    expect(note).toHaveTextContent('contact the person who invited you');
    expect(first.state.location.search).toEqual({});

    cleanup();
    mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findByRole('heading', { level: 1, name: 'Export settings' });
    expect(screen.getByText('Welcome').closest('details')).toHaveAttribute('open');
  });

  it('puts the wrap class over a question, its options and its answer, with a long unbroken link in them', async () => {
    const link = `https://files.example.test/${'exports-and-reports-'.repeat(12)}guide.html`;
    records[RUN_A] = [
      {
        ...OPEN_RECORD,
        questions: [
          {
            ...OPEN_RECORD.questions[0]!,
            question: `Which format from ${link} should be the default?`,
            options: [{ label: 'CSV', description: `As described at ${link}` }],
          },
        ],
      },
      { ...ANSWERED_RECORD, answers: [{ labels: ['Up'] }, { labels: [], other: `See ${link}` }] },
    ];
    mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findByRole('link', { name: '1 question waits for an answer' });
    const open = within(tile('r-open', 0));
    expect(open.getByRole('link', { name: link }).closest('.wrap-anywhere')).not.toBeNull();
    expect(open.getByText(`As described at ${link}`).closest('.wrap-anywhere')).not.toBeNull();
    fireEvent.click(head(tile('r-answered', 1)));
    expect(within(tile('r-answered', 1)).getByText(`See ${link}`).closest('.wrap-anywhere')).not.toBeNull();
  });

  it('selects a run through the URL and moves focus to its heading', async () => {
    const router = mount(`/consultant/acme?run=${RUN_A}`);
    const heading = await screen.findByRole('heading', { level: 1, name: 'Export settings' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByText(/^Started/)).toHaveTextContent('Started 2 days ago');
    const nav = screen.getByRole('navigation', { name: 'Runs' });
    expect(within(nav).getByRole('link', { name: /Export settings/ })).toHaveAttribute('aria-current', 'page');

    fireEvent.click(within(nav).getByRole('link', { name: /Untitled run/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Untitled run' })).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ run: RUN_B });
    expect(screen.getByRole('main')).toHaveTextContent('1 question was closed without an answer');
  });

  it('shows one tile per question, newest record first, with state pills and collapsed resolved tiles', async () => {
    mount(`/consultant/acme?run=${RUN_A}`);
    const summary = await screen.findByRole('link', { name: '1 question waits for an answer' });
    expect(summary).toHaveAttribute('href', '#q-r-open-0');

    const articles = screen.getAllByRole('article');
    expect(articles.map((article) => article.id)).toEqual([
      'q-r-open-0',
      'q-r-answered-0',
      'q-r-answered-1',
      'q-r-cancelled-0',
    ]);
    expect(articles.map((article) => article.getAttribute('aria-label'))).toEqual([
      'Waiting for an answer: Format',
      'Answered: Rounding',
      'Answered: Channels',
      'Closed without an answer: Archive',
    ]);
    // Each tile head carries a state pill: text, an icon and the state's tint, so colour is never the only signal.
    for (const [article, state, tint] of [
      [articles[0]!, 'Waiting for an answer', 'bg-warn-wash'],
      [articles[1]!, 'Answered', 'bg-brand-wash'],
      [articles[3]!, 'Closed without an answer', 'bg-danger-wash'],
    ] as const) {
      const pill = within(article).getByText(state);
      expect(pill).toHaveClass(tint);
      expect(pill.querySelector('svg')).not.toBeNull();
    }

    // Waiting tiles open, resolved ones collapsed to the question and the answer in one line.
    expect(head(articles[0]!)).toHaveAttribute('aria-expanded', 'true');
    const rounding = articles[1]!;
    expect(head(rounding)).toHaveAttribute('aria-expanded', 'false');
    expect(rounding).toHaveTextContent('Asked yesterday · answered yesterday');
    expect(within(rounding).getByRole('heading', { level: 2, name: 'How should partial units round?' })).toHaveClass(
      'line-clamp-2',
    );
    expect(
      within(rounding)
        .getByText(/^Answer:/)
        .closest('p'),
    ).toHaveTextContent('Answer: Up');
    expect(
      within(articles[2]!)
        .getByText(/^Answer:/)
        .closest('p'),
    ).toHaveTextContent('Answer: Email · Own answer: Only on weekdays');
    expect(within(rounding).queryByRole('list', { name: 'Options: Rounding' })).toBeNull();

    fireEvent.click(head(rounding));
    expect(head(rounding)).toHaveAttribute('aria-expanded', 'true');
    const list = within(rounding).getByRole('list', { name: 'Options: Rounding' });
    const [up, down] = within(list).getAllByRole('listitem');
    expect(within(up!).getByText('Chosen')).toBeInTheDocument();
    expect(within(down!).queryByText('Chosen')).toBeNull();
    const preview = within(up!).getByRole('region', { name: 'Example for Up' });
    expect(preview).toHaveClass('overflow-x-auto');
    expect(preview).toHaveAttribute('tabindex', '0');
    const text = preview.querySelector('pre');
    expect(text).toHaveClass('whitespace-pre');
    expect(text?.textContent).toBe('In     Out\n7.05   7.25');

    fireEvent.click(head(articles[2]!));
    expect(within(articles[2]!).getByText('Only on weekdays').parentElement).toHaveTextContent(
      /^Own answerOnly on weekdays$/,
    );

    for (const resolved of articles.slice(1)) {
      expect(within(resolved).queryByRole('radio')).toBeNull();
      expect(within(resolved).queryByRole('checkbox')).toBeNull();
      expect(within(resolved).queryByRole('textbox')).toBeNull();
      // The collapse control is the only button on a resolved tile.
      expect(within(resolved).getAllByRole('button')).toEqual([head(resolved)]);
    }
  });

  it('says when a run has no questions and when nothing waits', async () => {
    records[RUN_C] = [];
    mount(`/consultant/acme?run=${RUN_C}`);
    expect(await screen.findByText('No questions for you on this run yet.')).toBeInTheDocument();

    cleanup();
    records[RUN_C] = [{ ...ANSWERED_RECORD }];
    mount(`/consultant/acme?run=${RUN_C}`);
    expect(await screen.findByText('No open questions')).toBeInTheDocument();
  });

  it('shows the empty list, an unavailable run, and the no-access card', async () => {
    listPages = { 0: { runs: [], nextOffset: null } };
    mount('/consultant/acme?run=unknown-run');
    expect(await screen.findByText('No runs with questions for you yet.')).toBeInTheDocument();
    expect(await screen.findByText('This run is not available. Choose another run from the list.')).toBeInTheDocument();

    cleanup();
    questionsStatus = 403;
    mount(`/consultant/acme?run=${RUN_A}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'No access to this page' })).toBeInTheDocument();
    expect(screen.getByText(/but your access to Acme has changed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Runs' })).toBeNull();
  });

  it('pages through older runs and keeps the page in the URL', async () => {
    listPages = {
      0: { runs: [listRun(RUN_A, 'Export settings', 0, 0)], nextOffset: 50 },
      50: { runs: [listRun(RUN_C, 'Search filters', 0, 0)], nextOffset: null },
    };
    const router = mount('/consultant/acme');
    expect(await screen.findByText('Runs 1–1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Newer' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    expect(await screen.findByText('Runs 51–51')).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ offset: 50 });
    expect(screen.getByRole('button', { name: 'Older' })).toBeDisabled();
    expect(requested).toContain(`${LIST_PATH}?limit=50&offset=50`);
    expect(screen.getByRole('link', { name: /Search filters/ })).toHaveAttribute(
      'href',
      `/consultant/acme?run=${RUN_C}&offset=50`,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Newer' }));
    expect(await screen.findByText('Runs 1–1')).toBeInTheDocument();
    expect(router.state.location.search).toEqual({});
  });

  it('keeps the loaded list and run on screen when a background refetch fails', async () => {
    const router = mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findByRole('heading', { level: 1, name: 'Export settings' });
    listStatus = 502;
    questionsStatus = 502;
    await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });
    await waitFor(() => expect(requested.filter((url) => url.startsWith(LIST_PATH)).length).toBeGreaterThan(2));

    expect(screen.getByRole('heading', { level: 1, name: 'Export settings' })).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(4);
    expect(within(screen.getByRole('navigation', { name: 'Runs' })).getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it.each([
    '/w/acme',
    '/w/acme/repos',
  ])('issues no request other than me and the two consultant reads, entering at %s', async (entry) => {
    const router = mount(entry);
    await landsOn(router, '/consultant/acme');
    fireEvent.click(await screen.findByRole('link', { name: /Export settings/ }));
    await screen.findByRole('heading', { level: 1, name: 'Export settings' });
    fireEvent.click(screen.getByRole('link', { name: /Search filters/ }));
    await screen.findByText('No questions for you on this run yet.');
    expect([...new Set(requested)].sort()).toEqual([
      '/api/v1/me',
      `${LIST_PATH}/${RUN_A}/questions`,
      `${LIST_PATH}/${RUN_C}/questions`,
      `${LIST_PATH}?limit=50&offset=0`,
    ]);
  });
});

function brandMentions(): string[] {
  const found = [document.title, document.body.textContent ?? ''].filter((text) => /coredoc/i.test(text));
  for (const element of document.body.querySelectorAll('[aria-label],[title],[alt]')) {
    for (const name of ['aria-label', 'title', 'alt']) {
      const value = element.getAttribute(name);
      if (value && /coredoc/i.test(value)) found.push(`${name}=${value}`);
    }
  }
  return found;
}

const TWO_QUESTIONS = {
  requestId: 'r-two',
  state: 'open',
  questions: [
    {
      question: 'Which channels get the notice?',
      header: 'Channels',
      options: [
        { label: 'Email', description: 'A message to the inbox' },
        { label: 'Chat', description: 'A message in the team channel' },
      ],
      multiSelect: true,
    },
    {
      question: 'When is the notice sent?',
      header: 'Timing',
      options: [
        { label: 'At once (Recommended)', description: 'As soon as it happens' },
        { label: 'Daily', description: 'In a daily summary' },
      ],
      multiSelect: false,
    },
  ],
  answers: null,
  askedAt: hoursAgo(2),
  answeredAt: null,
};

describe('answering a waiting question', () => {
  async function openRun() {
    const router = mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findAllByRole('article', { name: /^(Waiting for an answer|Saved)/ });
    return router;
  }
  const submitIn = (t: HTMLElement) => within(t).getByRole('button', { name: /^Submit (answer|and send)$/ });
  const savePath = (requestId: string, index: number) =>
    `${LIST_PATH}/${RUN_A}/questions/${requestId}/answers/${index}`;
  const LAST_OF_GROUP =
    'This is the last open question of this group. Submitting sends all its answers on for processing. They cannot be changed afterwards.';

  it('warns before the only question is sent, saves it, and shows it answered in place', async () => {
    await openRun();
    const format = tile('r-open', 0);
    expect(submitIn(format)).toBeDisabled();
    expect(format).toHaveTextContent(
      'Submitting sends this answer on for processing. It cannot be changed afterwards.',
    );
    expect(submitIn(format)).toHaveTextContent('Submit and send');

    fireEvent.change(within(format).getByRole('textbox', { name: 'Own answer' }), { target: { value: 'Plain text' } });
    fireEvent.click(within(format).getByRole('radio', { name: 'JSON' }));
    expect(within(format).getByRole('textbox', { name: 'Own answer' })).toHaveAccessibleDescription(
      'Not sent while an option is chosen. Click or type in the box to send it instead.',
    );
    const listReads = requested.filter((url) => url.startsWith(`${LIST_PATH}?`)).length;
    fireEvent.click(submitIn(format));
    await waitFor(() =>
      expect(posts).toEqual([{ path: savePath('r-open', 0), body: { labels: ['JSON'], final: true } }]),
    );
    await waitFor(() => expect(tile('r-open', 0)).toHaveAttribute('aria-label', 'Answered: Format'));
    expect(head(tile('r-open', 0))).toHaveAttribute('aria-expanded', 'true');
    const options = within(tile('r-open', 0)).getByRole('list', { name: 'Options: Format' });
    expect(within(options).getByText('Chosen').closest('li')).toHaveTextContent('JSON');
    await waitFor(() =>
      expect(requested.filter((url) => url.startsWith(`${LIST_PATH}?`)).length).toBeGreaterThan(listReads),
    );
  });

  it('saves each question on its own and says when the group goes on for processing', async () => {
    records[RUN_A] = [TWO_QUESTIONS];
    await openRun();
    expect(screen.getByRole('link', { name: '2 questions wait for an answer' })).toHaveAttribute('href', '#q-r-two-0');
    const channels = tile('r-two', 0);
    expect(channels).not.toHaveTextContent(LAST_OF_GROUP);
    fireEvent.click(within(channels).getByRole('checkbox', { name: 'Email' }));
    fireEvent.click(within(channels).getByRole('checkbox', { name: 'Chat' }));
    fireEvent.change(within(channels).getByRole('textbox', { name: 'Own answer' }), {
      target: { value: '  Also a text message  ' },
    });
    expect(channels).toHaveTextContent('Saved when you submit. It can be changed until the whole group is answered.');
    fireEvent.click(submitIn(channels));

    await waitFor(() => expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Saved: Channels'));
    expect(posts).toEqual([
      { path: savePath('r-two', 0), body: { labels: ['Email', 'Chat'], other: 'Also a text message', final: false } },
    ]);
    // It stays open in place, its saved choice marked and locked until Change.
    expect(head(tile('r-two', 0))).toHaveAttribute('aria-expanded', 'true');
    expect(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' })).toBeChecked();
    expect(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' })).toBeDisabled();
    expect(within(tile('r-two', 0)).getByRole('textbox', { name: 'Own answer' })).toHaveValue('Also a text message');
    expect(tile('r-two', 0)).toHaveTextContent(
      'Saved. The answers go on for processing once the 1 other question of this group is answered. Until then it can be changed.',
    );
    expect(screen.getByRole('link', { name: '1 question waits for an answer' })).toHaveAttribute('href', '#q-r-two-1');
    expect(screen.getByText('1 saved')).toBeInTheDocument();

    const timing = tile('r-two', 1);
    expect(timing).toHaveTextContent(LAST_OF_GROUP);
    fireEvent.click(within(timing).getByRole('radio', { name: 'At once (Recommended)' }));
    expect(submitIn(timing)).toHaveTextContent('Submit and send');
    fireEvent.click(submitIn(timing));
    await waitFor(() => expect(tile('r-two', 1)).toHaveAttribute('aria-label', 'Answered: Timing'));
    expect(posts[1]).toEqual({ path: savePath('r-two', 1), body: { labels: ['At once (Recommended)'], final: true } });
    expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Answered: Channels');
    expect(head(tile('r-two', 0))).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows answers saved earlier, on reload or from another device, and lets them be changed', async () => {
    records[RUN_A] = [{ ...TWO_QUESTIONS, answers: [{ labels: ['Chat'] }, null] }];
    await openRun();
    const channels = tile('r-two', 0);
    expect(channels).toHaveAttribute('aria-label', 'Saved: Channels');
    expect(head(channels)).toHaveAttribute('aria-expanded', 'false');
    expect(channels).toHaveTextContent('Saved answer: Chat');
    expect(head(tile('r-two', 1))).toHaveAttribute('aria-expanded', 'true');
    expect(tile('r-two', 1)).toHaveTextContent(LAST_OF_GROUP);

    fireEvent.click(within(channels).getByRole('button', { name: 'Change' }));
    // Still saved on the server while it is being changed, and the summary agrees.
    expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Saved, being changed: Channels');
    expect(screen.getByText('1 saved')).toBeInTheDocument();
    // Change opens a collapsed tile, so the reopened answer is in view.
    expect(head(tile('r-two', 0))).toHaveAttribute('aria-expanded', 'true');
    const chat = within(tile('r-two', 0)).getByRole('checkbox', { name: 'Chat' });
    expect(chat).toBeChecked();
    expect(chat).toBeEnabled();
    // The other question is still the last one, but cannot be sent while this change is open.
    const timing = tile('r-two', 1);
    expect(timing).toHaveTextContent(LAST_OF_GROUP);
    fireEvent.click(within(timing).getByRole('radio', { name: 'Daily' }));
    expect(submitIn(timing)).toBeDisabled();
    expect(submitIn(timing)).toHaveAccessibleDescription('Finish or cancel the change to “Channels” first.');

    fireEvent.click(chat);
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    expect(tile('r-two', 0)).toHaveTextContent('Submitting replaces the saved answer.');
    fireEvent.click(submitIn(tile('r-two', 0)));
    await waitFor(() =>
      expect(posts).toEqual([{ path: savePath('r-two', 0), body: { labels: ['Email'], final: false } }]),
    );
    await waitFor(() => expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Saved: Channels'));
    expect(submitIn(tile('r-two', 1))).toBeEnabled();
  });

  it('makes a repeated announcement differ, so screen readers read it again', () => {
    const text = 'Saved. It can still be changed until the whole group is answered.';
    const again = announcementText(text, text);
    expect(again).not.toBe(text);
    expect(again.trim()).toBe(text);
    expect(announcementText(again, text)).toBe(text);
    expect(announcementText('Reopened.', text)).toBe(text);
  });

  it('starts a question handed back after being taken back with an empty answer', async () => {
    records[RUN_A] = [TWO_QUESTIONS];
    const router = await openRun();
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    records[RUN_A] = [{ ...TWO_QUESTIONS, questions: [{ ...TWO_QUESTIONS.questions[1]!, index: 1 }], otherOpen: 1 }];
    await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });
    await screen.findByText('The team took back “Channels” to answer it themselves. Your answer to it was not saved.');

    // The team hands it back: the question returns without the old typed answer.
    records[RUN_A] = [TWO_QUESTIONS];
    await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });
    await waitFor(() => expect(tile('r-two', 0)).not.toBeNull());
    expect(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' })).not.toBeChecked();
    expect(submitIn(tile('r-two', 0))).toBeDisabled();
  });

  it('saves by the question index, and with the team still answering, the consultant’s last is not the send', async () => {
    // The record's question 0 is the team's; the consultant sees questions 1 and 2, and one team question is open.
    records[RUN_A] = [
      {
        ...TWO_QUESTIONS,
        questions: TWO_QUESTIONS.questions.map((q, i) => ({ ...q, index: i + 1 })),
        otherOpen: 1,
      },
    ];
    await openRun();
    const channels = tile('r-two', 1);
    const timing = tile('r-two', 2);
    fireEvent.click(within(channels).getByRole('checkbox', { name: 'Email' }));
    fireEvent.click(submitIn(channels));
    await waitFor(() => expect(tile('r-two', 1)).toHaveAttribute('aria-label', 'Saved: Channels'));
    expect(posts[0]).toEqual({ path: savePath('r-two', 1), body: { labels: ['Email'], final: false } });
    expect(tile('r-two', 1)).toHaveTextContent(
      'Saved. The answers go on for processing once the 1 other question of this group is answered, along with the questions the team answers. Until then it can be changed.',
    );

    // The consultant's last open question does not send the group: the team's is still open.
    expect(timing).not.toHaveTextContent(LAST_OF_GROUP);
    expect(timing).toHaveTextContent(
      'The remaining questions of this group are with the team. The answers go on for processing once those are answered too.',
    );
    fireEvent.click(within(timing).getByRole('radio', { name: 'Daily' }));
    expect(submitIn(timing)).toHaveTextContent('Submit answer');
    fireEvent.click(submitIn(timing));
    await waitFor(() => expect(tile('r-two', 2)).toHaveAttribute('aria-label', 'Saved: Timing'));
    expect(posts[1]).toEqual({ path: savePath('r-two', 2), body: { labels: ['Daily'], final: false } });
    expect(tile('r-two', 2)).toHaveTextContent(
      'Saved. The rest of this group is with the team; the answers go on for processing once they answer it. Until then it can be changed.',
    );
  });

  it('shows a group whose questions are all saved, with the team still answering, as saved and waiting for the team', async () => {
    records[RUN_A] = [{ ...TWO_QUESTIONS, answers: [{ labels: ['Email'] }, { labels: ['Daily'] }], otherOpen: 1 }];
    await openRun();
    for (const [index, header] of [
      [0, 'Channels'],
      [1, 'Timing'],
    ] as const) {
      expect(tile('r-two', index)).toHaveAttribute('aria-label', `Saved: ${header}`);
      expect(head(tile('r-two', index))).toHaveAttribute('aria-expanded', 'false');
      expect(tile('r-two', index)).toHaveTextContent(
        'Saved. The rest of this group is with the team; the answers go on for processing once they answer it.',
      );
    }
    const main = screen.getByRole('main');
    expect(within(main).queryByRole('link', { name: /waits? for an answer/ })).toBeNull();
    expect(within(main).getByRole('link', { name: '2 saved' })).toBeInTheDocument();
  });

  it('says so when the team takes back a question with a typed answer, on a poll or on a refused save', async () => {
    records[RUN_A] = [TWO_QUESTIONS];
    const router = await openRun();
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    // The team takes back question 0: it is no longer in the consultant's view.
    records[RUN_A] = [{ ...TWO_QUESTIONS, questions: [{ ...TWO_QUESTIONS.questions[1]!, index: 1 }], otherOpen: 1 }];
    await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });
    await waitFor(() => expect(tile('r-two', 0)).toBeNull());
    expect(
      screen.getByText('The team took back “Channels” to answer it themselves. Your answer to it was not saved.'),
    ).toBeInTheDocument();
    // The other question keeps its place and draft.
    fireEvent.click(within(tile('r-two', 1)).getByRole('radio', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/The team took back/)).toBeNull();

    // A save refused with 404 because the question was taken back in between: the reload removes it and says so.
    records[RUN_A] = [{ ...TWO_QUESTIONS, questions: [], otherOpen: 2 }];
    fireEvent.click(submitIn(tile('r-two', 1)));
    expect(
      await screen.findByText('The team took back “Timing” to answer it themselves. Your answer to it was not saved.'),
    ).toBeInTheDocument();
    expect(posts.at(-1)!.path).toBe(savePath('r-two', 1));
  });

  it('returns an unanswered question to the team, and offers that for no saved one', async () => {
    records[RUN_A] = [{ ...TWO_QUESTIONS, answers: [null, { labels: ['Daily'] }] }];
    await openRun();
    expect(within(tile('r-two', 1)).queryByRole('button', { name: 'Return to the team' })).toBeNull();
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    fireEvent.click(within(tile('r-two', 0)).getByRole('button', { name: 'Return to the team' }));
    // Nothing is sent until the consultant confirms; the comment is optional.
    expect(posts).toEqual([]);
    // Focus follows the panel: into the comment when it opens, back to the button when it is cancelled.
    expect(within(tile('r-two', 0)).getByLabelText('Comment for the team (optional)')).toHaveFocus();
    fireEvent.click(within(tile('r-two', 0)).getByRole('button', { name: 'Cancel' }));
    expect(within(tile('r-two', 0)).getByRole('button', { name: 'Return to the team' })).toHaveFocus();
    fireEvent.click(within(tile('r-two', 0)).getByRole('button', { name: 'Return to the team' }));
    fireEvent.change(within(tile('r-two', 0)).getByLabelText('Comment for the team (optional)'), {
      target: { value: 'Legal must decide this.' },
    });
    fireEvent.click(within(tile('r-two', 0)).getByRole('button', { name: 'Return the question' }));
    await waitFor(() => expect(tile('r-two', 0)).toBeNull());
    // The tile is gone with the focused button: the run says so and takes the focus.
    expect(screen.getByText('“Channels” was returned to the team.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    expect(posts.at(-1)!.body).toEqual({ note: 'Legal must decide this.' });
    expect(posts.at(-1)!.path).toBe(`/api/v1/workspaces/ws1/consultant-runs/${RUN_A}/questions/r-two/return/0`);
    // The consultant's own act is not reported as the team's.
    expect(screen.queryByText(/The team took back/)).toBeNull();
    expect(tile('r-two', 1)).toHaveAttribute('aria-label', 'Saved: Timing');
  });

  it('keeps the saved answer when a change is cancelled', async () => {
    records[RUN_A] = [{ ...TWO_QUESTIONS, answers: [{ labels: ['Chat'] }, null] }];
    await openRun();
    fireEvent.click(within(tile('r-two', 0)).getByRole('button', { name: 'Change' }));
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    fireEvent.click(within(tile('r-two', 0)).getByRole('button', { name: 'Keep the saved answer' }));
    expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Saved: Channels');
    expect(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Chat' })).toBeChecked();
    expect(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' })).not.toBeChecked();
    expect(posts).toEqual([]);
    fireEvent.click(within(tile('r-two', 1)).getByRole('radio', { name: 'Daily' }));
    fireEvent.click(submitIn(tile('r-two', 1)));
    await waitFor(() =>
      expect(posts).toEqual([{ path: savePath('r-two', 1), body: { labels: ['Daily'], final: true } }]),
    );
  });

  it('refuses a send whose group changed meanwhile, shows the corrected group and keeps the draft', async () => {
    // This page still thinks question 1 is open; another tab saved it, so this save is now the last.
    records[RUN_A] = [TWO_QUESTIONS];
    const router = await openRun();
    records[RUN_A] = [{ ...TWO_QUESTIONS, answers: [null, { labels: ['Daily'] }] }];
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    fireEvent.click(submitIn(tile('r-two', 0)));

    expect(await within(tile('r-two', 0)).findByRole('alert')).toHaveTextContent(
      'The answers of this group changed meanwhile. Nothing was saved; check the group and submit again.',
    );
    await waitFor(() => expect(tile('r-two', 1)).toHaveAttribute('aria-label', 'Saved: Timing'));
    expect(posts[0]!.body).toEqual({ labels: ['Email'], final: false });
    expect(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' })).toBeChecked();
    expect(tile('r-two', 0)).toHaveTextContent(LAST_OF_GROUP);
    fireEvent.click(submitIn(tile('r-two', 0)));
    await waitFor(() => expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Answered: Channels'));
    expect(posts[1]!.body).toEqual({ labels: ['Email'], final: true });
    void router;
  });

  it('keeps a typed answer when the same question is saved elsewhere, and lets the consultant choose', async () => {
    records[RUN_A] = [TWO_QUESTIONS];
    const router = await openRun();
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Chat' }));
    records[RUN_A] = [{ ...TWO_QUESTIONS, answers: [{ labels: ['Email'] }, null] }];
    await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });

    await waitFor(() => expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Saved, being changed: Channels'));
    expect(within(tile('r-two', 0)).getByRole('alert')).toHaveTextContent(
      'An answer to this question was saved meanwhile. Keep the saved answer, or submit yours to replace it.',
    );
    expect(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Chat' })).toBeChecked();
    expect(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' })).not.toBeChecked();
    fireEvent.click(submitIn(tile('r-two', 0)));
    await waitFor(() =>
      expect(posts).toEqual([{ path: savePath('r-two', 0), body: { labels: ['Chat'], final: false } }]),
    );
  });

  it('shows the answers saved on a group closed without an answer, read only', async () => {
    records[RUN_A] = [{ ...TWO_QUESTIONS, state: 'cancelled', answers: [{ labels: ['Email'] }, null] }];
    mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findAllByRole('article', { name: /^Closed without an answer/ });
    expect(tile('r-two', 0)).toHaveTextContent('Saved answer: Email');
    expect(tile('r-two', 1)).not.toHaveTextContent('Saved answer');
    fireEvent.click(head(tile('r-two', 0)));
    const options = within(tile('r-two', 0)).getByRole('list', { name: 'Options: Channels' });
    expect(within(options).getByText('Chosen').closest('li')).toHaveTextContent('Email');
    expect(within(tile('r-two', 0)).queryByRole('checkbox')).toBeNull();
  });

  it('shows the run as unavailable when the consultant is unassigned from it, on a poll or on a refused save', async () => {
    const router = await openRun();
    questionsStatus = 404;
    await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs', RUN_A] });
    expect(await screen.findByText('This run is not available. Choose another run from the list.')).toBeInTheDocument();
    expect(screen.queryAllByRole('article')).toHaveLength(0);

    cleanup();
    questionsStatus = 200;
    answerReply = { status: 404, message: 'Agent run not found' };
    await openRun();
    questionsStatus = 404;
    fireEvent.click(within(tile('r-open', 0)).getByRole('radio', { name: 'JSON' }));
    fireEvent.click(submitIn(tile('r-open', 0)));
    expect(await screen.findByText('This run is not available. Choose another run from the list.')).toBeInTheDocument();
  });

  it('keeps the draft and shows the error on the tile when a save is refused', async () => {
    records[RUN_A] = [TWO_QUESTIONS];
    answerReply = { status: 400, message: 'Each answer needs an option or a text' };
    await openRun();
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    const reads = requested.filter((url) => url.endsWith('/questions')).length;
    fireEvent.click(submitIn(tile('r-two', 0)));
    expect(await within(tile('r-two', 0)).findByRole('alert')).toHaveTextContent(
      'Your answer was not saved: Each answer needs an option or a text',
    );
    expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Waiting for an answer: Channels');
    expect(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' })).toBeChecked();
    expect(within(tile('r-two', 1)).queryByRole('alert')).toBeNull();
    expect(requested.filter((url) => url.endsWith('/questions')).length).toBe(reads);

    answerReply = { status: 200 };
    fireEvent.click(submitIn(tile('r-two', 0)));
    await waitFor(() => expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Saved: Channels'));
    expect(within(tile('r-two', 0)).queryByRole('alert')).toBeNull();
  });

  it('on a conflict reloads the run and shows the record as it now stands, with a notice', async () => {
    answerReply = { status: 409, message: 'This question has already been answered' };
    await openRun();
    fireEvent.click(within(tile('r-open', 0)).getByRole('radio', { name: 'JSON' }));
    fireEvent.click(submitIn(tile('r-open', 0)));

    await waitFor(() => expect(tile('r-open', 0)).toHaveAttribute('aria-label', 'Answered: Format'));
    expect(within(tile('r-open', 0)).getByRole('alert')).toHaveTextContent(
      'Your answer was not saved: This question has already been answered',
    );
    const options = within(tile('r-open', 0)).getByRole('list', { name: 'Options: Format' });
    expect(within(options).getByText('Chosen').closest('li')).toHaveTextContent('CSV (Recommended)');
  });

  it('locks the group while saving, so nothing is saved twice', async () => {
    records[RUN_A] = [TWO_QUESTIONS];
    answerReply = 'pending';
    await openRun();
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    fireEvent.click(submitIn(tile('r-two', 0)));
    const saving = await within(tile('r-two', 0)).findByRole('button', { name: /Saving/ });
    expect(saving).toBeDisabled();
    expect(within(tile('r-two', 1)).getByRole('radio', { name: 'Daily' })).toBeDisabled();
    fireEvent.click(saving);
    expect(posts).toHaveLength(1);
  });

  it('moves focus to Change after a save and into the reopened tile after Change, and says so', async () => {
    records[RUN_A] = [TWO_QUESTIONS];
    await openRun();
    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    fireEvent.click(submitIn(tile('r-two', 0)));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(tile('r-two', 0)).getByRole('button', { name: 'Change' })),
    );
    expect(tile('r-two', 0)).toHaveTextContent('Saved. It can still be changed until the whole group is answered.');

    fireEvent.click(within(tile('r-two', 0)).getByRole('button', { name: 'Change' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' })),
    );
    expect(tile('r-two', 0)).toHaveTextContent('Reopened. Change the answer and submit it, or keep the saved one.');
  });

  it('keeps the chosen option when focus only passes through the set-aside own answer', async () => {
    await openRun();
    const format = tile('r-open', 0);
    const box = within(format).getByRole('textbox', { name: 'Own answer' });
    fireEvent.change(box, { target: { value: 'Set aside' } });
    fireEvent.click(within(format).getByRole('radio', { name: 'JSON' }));
    fireEvent.focus(box);
    fireEvent.blur(box);
    expect(within(format).getByRole('radio', { name: 'JSON' })).toBeChecked();
    fireEvent.click(submitIn(format));
    await waitFor(() => expect(posts.map((post) => post.body)).toEqual([{ labels: ['JSON'], final: true }]));
  });

  it('brings a set-aside own answer back on a click in the box', async () => {
    await openRun();
    const format = tile('r-open', 0);
    const box = within(format).getByRole('textbox', { name: 'Own answer' });
    fireEvent.change(box, { target: { value: 'Set aside' } });
    fireEvent.click(within(format).getByRole('radio', { name: 'JSON' }));
    fireEvent.pointerDown(box);
    expect(within(format).getByRole('radio', { name: 'JSON' })).not.toBeChecked();
    fireEvent.click(submitIn(format));
    await waitFor(() =>
      expect(posts.map((post) => post.body)).toEqual([{ labels: [], other: 'Set aside', final: true }]),
    );
  });

  it('does not let a poll already under way bring a saved record back', async () => {
    const router = await openRun();
    fireEvent.click(within(tile('r-open', 0)).getByRole('radio', { name: 'JSON' }));
    holdQuestionReads = true;
    void router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });
    await waitFor(() => expect(heldReads.length).toBeGreaterThan(0));
    holdQuestionReads = false;

    fireEvent.click(submitIn(tile('r-open', 0)));
    await waitFor(() => expect(tile('r-open', 0)).toHaveAttribute('aria-label', 'Answered: Format'));
    for (const release of heldReads) release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(tile('r-open', 0)).toHaveAttribute('aria-label', 'Answered: Format');
  });

  it('says so on each touched tile when a poll shows the record answered meanwhile', async () => {
    records[RUN_A] = [TWO_QUESTIONS];
    const router = await openRun();
    fireEvent.change(within(tile('r-two', 1)).getByRole('textbox', { name: 'Own answer' }), {
      target: { value: 'Draft' },
    });
    records[RUN_A] = [{ ...TWO_QUESTIONS, state: 'answered', answers: [{ labels: ['Email'] }, { labels: ['Daily'] }] }];
    await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });
    await waitFor(() => expect(tile('r-two', 1)).toHaveAttribute('aria-label', 'Answered: Timing'));
    expect(within(tile('r-two', 1)).getByRole('alert')).toHaveTextContent(
      'This question was answered meanwhile. Your unsaved answer was not used.',
    );
    expect(within(tile('r-two', 0)).queryByRole('alert')).toBeNull();
  });

  it('keeps an unsaved draft on its own tile when a poll adds a record and resolves another', async () => {
    records[RUN_A] = [OPEN_RECORD, TWO_QUESTIONS, ANSWERED_RECORD];
    const router = await openRun();
    fireEvent.click(within(tile('r-open', 0)).getByRole('radio', { name: 'JSON' }));

    records[RUN_A] = [
      { ...OPEN_RECORD, requestId: 'r-new', askedAt: hoursAgo(0) },
      OPEN_RECORD,
      { ...TWO_QUESTIONS, state: 'answered', answers: [{ labels: ['Email'] }, { labels: ['Daily'] }] },
      ANSWERED_RECORD,
    ];
    await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });
    await waitFor(() => expect(tile('r-new', 0)).not.toBeNull());

    expect(within(tile('r-open', 0)).getByRole('radio', { name: 'JSON' })).toBeChecked();
    expect(within(tile('r-new', 0)).getByRole('radio', { name: 'JSON' })).not.toBeChecked();
    expect(within(tile('r-two', 0)).queryByRole('alert')).toBeNull();
  });

  it('keeps an unsaved draft when switching to another run and back', async () => {
    await openRun();
    fireEvent.click(within(tile('r-open', 0)).getByRole('radio', { name: 'JSON' }));
    fireEvent.change(within(tile('r-open', 0)).getByRole('textbox', { name: 'Own answer' }), {
      target: { value: 'Kept text' },
    });
    const nav = screen.getByRole('navigation', { name: 'Runs' });
    fireEvent.click(within(nav).getByRole('link', { name: /Search filters/ }));
    await screen.findByRole('heading', { level: 1, name: 'Search filters' });
    fireEvent.click(within(nav).getByRole('link', { name: /Export settings/ }));
    await screen.findAllByRole('article', { name: /^Waiting for an answer/ });
    expect(within(tile('r-open', 0)).getByRole('textbox', { name: 'Own answer' })).toHaveValue('Kept text');
    fireEvent.click(submitIn(tile('r-open', 0)));
    await waitFor(() =>
      expect(posts.map((post) => post.body)).toEqual([{ labels: [], other: 'Kept text', final: true }]),
    );
  });

  it('remembers a collapse choice across a poll and never collapses a tile on its own', async () => {
    records[RUN_A] = [TWO_QUESTIONS, ANSWERED_RECORD];
    const router = await openRun();
    fireEvent.click(head(tile('r-answered', 0)));
    expect(head(tile('r-answered', 0))).toHaveAttribute('aria-expanded', 'true');
    await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });
    expect(head(tile('r-answered', 0))).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(within(tile('r-two', 0)).getByRole('checkbox', { name: 'Email' }));
    fireEvent.click(submitIn(tile('r-two', 0)));
    await waitFor(() => expect(tile('r-two', 0)).toHaveAttribute('aria-label', 'Saved: Channels'));
    expect(head(tile('r-two', 0))).toHaveAttribute('aria-expanded', 'true');
    // Collapsed by hand, it stays collapsed when the group is answered.
    fireEvent.click(head(tile('r-two', 0)));
    fireEvent.click(within(tile('r-two', 1)).getByRole('radio', { name: 'Daily' }));
    fireEvent.click(submitIn(tile('r-two', 1)));
    await waitFor(() => expect(tile('r-two', 1)).toHaveAttribute('aria-label', 'Answered: Timing'));
    expect(head(tile('r-two', 0))).toHaveAttribute('aria-expanded', 'false');
    expect(head(tile('r-two', 1))).toHaveAttribute('aria-expanded', 'true');
  });

  it('lets an admin previewing the page answer too', async () => {
    role = 'admin';
    await openRun();
    fireEvent.click(within(tile('r-open', 0)).getByRole('radio', { name: 'CSV (Recommended)' }));
    fireEvent.click(submitIn(tile('r-open', 0)));
    await waitFor(() =>
      expect(posts.map((post) => post.body)).toEqual([{ labels: ['CSV (Recommended)'], final: true }]),
    );
  });
});

describe('consultant page without the product name', () => {
  it('names the tab after the workspace and restores the previous title on leaving', async () => {
    otherReadsAllowed = true;
    role = 'admin';
    document.title = 'Coredoc Cloud';
    const router = mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findByRole('heading', { level: 1, name: 'Export settings' });
    expect(document.title).toBe('Acme');

    fireEvent.click(screen.getByRole('link', { name: 'Back to the workspace' }));
    await landsOn(router, '/w/acme');
    await waitFor(() => expect(document.title).toBe('Coredoc Cloud'));
  });

  it.each(['consultant', 'admin'])('shows no product name to a %s, in text or attributes', async (viewer) => {
    role = viewer;
    document.title = 'Coredoc Cloud';
    mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findByRole('heading', { level: 1, name: 'Export settings' });
    expect(brandMentions()).toEqual([]);

    cleanup();
    questionsStatus = 403;
    mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findByRole('heading', { level: 1, name: 'No access to this page' });
    expect(brandMentions()).toEqual([]);
  });
});

describe('a round of questions asked as one request', () => {
  const DONE_FOR_NOW =
    'All current questions are answered. More may follow once the answers are processed; you can close this page.';
  /** 40 questions of the consultant's own, the first twelve saved. */
  const round = (saved = 12) => ({
    requestId: 'r-round',
    state: 'open',
    label: 'Round 2',
    questions: Array.from({ length: 40 }, (_, index) => ({
      question: `Which layout suits section ${index + 1}?`,
      header: `Section ${index + 1}`,
      options: [
        { label: 'Compact', description: 'One line per item' },
        { label: 'Detailed', description: 'One section per item' },
      ],
      multiSelect: false,
    })),
    answers: Array.from({ length: 40 }, (_, index) => (index < saved ? { labels: ['Compact'] } : null)),
    otherOpen: 25,
    askedAt: hoursAgo(2),
    answeredAt: null,
  });
  const going = (active: boolean) => {
    listPages[0]!.runs = listPages[0]!.runs.map((run) => (run.id === RUN_A ? { ...run, active } : run));
  };

  it('heads the request with its label, counts the consultant’s own answers, and filters to the unanswered', async () => {
    records[RUN_A] = [round(), ANSWERED_RECORD];
    going(true);
    mount(`/consultant/acme?run=${RUN_A}`);

    expect(await screen.findByRole('heading', { level: 2, name: 'Round 2' })).toBeInTheDocument();
    expect(screen.getByText('12 of 40 answered')).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(42);
    expect(screen.queryByText(DONE_FOR_NOW)).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Unanswered only' }));
    expect(screen.getAllByRole('article')).toHaveLength(28);
    expect(tile('r-round', 0)).toBeNull();
    expect(tile('r-round', 12)).toHaveAttribute('aria-label', 'Waiting for an answer: Section 13');
    // The earlier, answered request has nothing left to answer.
    expect(tile('r-answered', 0)).toBeNull();

    // An answer saved under the filter leaves the list, and the count follows.
    fireEvent.click(within(tile('r-round', 12)).getByRole('radio', { name: 'Detailed' }));
    fireEvent.click(within(tile('r-round', 12)).getByRole('button', { name: 'Submit answer' }));
    expect(await screen.findByText('13 of 40 answered')).toBeInTheDocument();
    expect(tile('r-round', 12)).toBeNull();
    expect(screen.getAllByRole('article')).toHaveLength(27);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Unanswered only' }));
    expect(screen.getAllByRole('article')).toHaveLength(42);
  });

  it('shows neither a count nor the filter for requests of four questions or fewer', async () => {
    mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findByRole('link', { name: '1 question waits for an answer' });
    expect(screen.queryByRole('checkbox', { name: 'Unanswered only' })).toBeNull();
    expect(screen.queryByText(/of \d+ answered/)).toBeNull();
  });

  it('says the person is done for now once everything asked is answered while the run goes on', async () => {
    // Saved, with the team still answering its part of the request.
    records[RUN_A] = [round(40)];
    going(true);
    mount(`/consultant/acme?run=${RUN_A}`);
    expect(await screen.findByText(DONE_FOR_NOW)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '40 saved' })).toBeInTheDocument();
    expect(screen.queryByText('No open questions')).toBeNull();

    // Answered, and the run processes the answers.
    cleanup();
    records[RUN_A] = [ANSWERED_RECORD];
    mount(`/consultant/acme?run=${RUN_A}`);
    expect(await screen.findByText(DONE_FOR_NOW)).toBeInTheDocument();
    expect(screen.queryByText('No open questions')).toBeNull();
  });

  describe('handed on in part by the team', () => {
    const HANDED_ON =
      'The other answers of this group went on for processing before this question was answered. It returns as a new question if its answer is still needed.';
    const NOTHING_WAITS =
      'Nothing waits for your answer now. More questions may follow once the answers are processed; you can close this page.';
    /** Closed with the first twelve answers: the other 28 questions never had one. */
    const inPart = () => ({ ...round(12), state: 'answered', otherOpen: 0, answeredAt: hoursAgo(1) });

    it('keeps the saved answers, shows the rest as not answered, and says the person is done for now', async () => {
      records[RUN_A] = [inPart()];
      going(true);
      mount(`/consultant/acme?run=${RUN_A}`);

      // Not "all current questions are answered": some of the consultant's own were not.
      expect(await screen.findByText(NOTHING_WAITS)).toBeInTheDocument();
      expect(screen.queryByText(DONE_FOR_NOW)).toBeNull();
      expect(screen.getByText('12 of 40 answered')).toBeInTheDocument();
      expect(screen.getByText('handed on before every question was answered')).toBeInTheDocument();
      expect(tile('r-round', 11)).toHaveAttribute('aria-label', 'Answered: Section 12');
      expect(tile('r-round', 11)).toHaveTextContent('Answer: Compact');
      expect(tile('r-round', 12)).toHaveAttribute('aria-label', 'Not answered: Section 13');
      expect(tile('r-round', 12)).toHaveTextContent(HANDED_ON);
      expect(tile('r-round', 11)).not.toHaveTextContent(HANDED_ON);
      // Nothing waits, nothing was closed without an answer, and no answer form is left.
      expect(screen.queryByRole('link', { name: /waits? for an answer$|^\d+ saved$/ })).toBeNull();
      expect(screen.queryByRole('article', { name: /^Closed without an answer/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /^Submit/ })).toBeNull();
    });

    it('says so on a question being typed in when a poll shows the round handed on', async () => {
      records[RUN_A] = [round(12)];
      going(true);
      const router = mount(`/consultant/acme?run=${RUN_A}`);
      await screen.findByRole('heading', { level: 2, name: 'Round 2' });
      fireEvent.change(within(tile('r-round', 12)).getByRole('textbox', { name: 'Own answer' }), {
        target: { value: 'Draft' },
      });

      records[RUN_A] = [inPart()];
      await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'consultant-runs'] });

      await waitFor(() => expect(tile('r-round', 12)).toHaveAttribute('aria-label', 'Not answered: Section 13'));
      expect(within(tile('r-round', 12)).getByRole('alert')).toHaveTextContent(
        'The other answers of this group went on for processing meanwhile. Your unsaved answer was not used.',
      );
      expect(screen.queryByText(/took back/)).toBeNull();
    });

    it('shows the questions asked again under the same heading as a round of their own, above the earlier one', async () => {
      const again = {
        ...round(0),
        requestId: 'r-again',
        questions: round().questions.slice(12),
        answers: null,
        askedAt: hoursAgo(0),
      };
      records[RUN_A] = [again, inPart()];
      going(true);
      mount(`/consultant/acme?run=${RUN_A}`);

      expect(await screen.findAllByRole('heading', { level: 2, name: 'Round 2' })).toHaveLength(2);
      expect(screen.getByRole('link', { name: '28 questions wait for an answer' })).toBeInTheDocument();
      expect(screen.getByText('0 of 28 answered')).toBeInTheDocument();
      expect(screen.getByText('12 of 40 answered')).toBeInTheDocument();
      expect(screen.getAllByText('handed on before every question was answered')).toHaveLength(1);
      expect(screen.queryByText(DONE_FOR_NOW)).toBeNull();
      expect(screen.queryByText(NOTHING_WAITS)).toBeNull();

      // Under the filter only what is still to answer stays: the earlier round has nothing left to do.
      fireEvent.click(screen.getByRole('checkbox', { name: 'Unanswered only' }));
      expect(screen.getAllByRole('article')).toHaveLength(28);
      expect(tile('r-round', 12)).toBeNull();
    });
  });

  it('keeps the plain words when the run has ended, when a question still waits, and when none was asked', async () => {
    records[RUN_A] = [ANSWERED_RECORD];
    going(false);
    mount(`/consultant/acme?run=${RUN_A}`);
    expect(await screen.findByText('No open questions')).toBeInTheDocument();
    expect(screen.queryByText(DONE_FOR_NOW)).toBeNull();

    cleanup();
    going(true);
    records[RUN_A] = [OPEN_RECORD, ANSWERED_RECORD];
    mount(`/consultant/acme?run=${RUN_A}`);
    await screen.findByRole('link', { name: '1 question waits for an answer' });
    expect(screen.queryByText(DONE_FOR_NOW)).toBeNull();

    cleanup();
    records[RUN_A] = [];
    mount(`/consultant/acme?run=${RUN_A}`);
    expect(await screen.findByText('No questions for you on this run yet.')).toBeInTheDocument();
    expect(screen.queryByText(DONE_FOR_NOW)).toBeNull();
  });
});

describe('consultant view entry point', () => {
  it('shows the Consultant view button to an admin and to product on the agent runs page, not to a member', async () => {
    otherReadsAllowed = true;
    for (const previewer of ['admin', 'product']) {
      role = previewer;
      mount('/w/acme/agent-runs');
      expect(await screen.findByRole('link', { name: 'Consultant view' })).toHaveAttribute('href', '/consultant/acme');
      cleanup();
    }

    role = 'member';
    mount('/w/acme/agent-runs');
    await screen.findByRole('heading', { level: 1, name: 'Agent runs' });
    expect(screen.queryByRole('link', { name: 'Consultant view' })).toBeNull();
  });
});
