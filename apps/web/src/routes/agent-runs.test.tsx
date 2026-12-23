import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppRouter } from '../router.js';

const RUN_ID = '0b6a3c3e-6c1f-4a51-9f0c-6a0d1f2e3b4c';

let workspaceRole = 'member';

function me(agentRunsEnabled: boolean) {
  return {
    user: { id: 'u1', email: 'm@x.test' },
    workspaces: [
      { id: 'ws1', name: 'Acme', slug: 'acme', role: workspaceRole, intentEnabled: false, agentRunsEnabled },
    ],
  };
}

const DEFAULT_WORKFLOW = {
  id: 'default',
  title: 'Jira issue to pull requests',
  repositories: 'write',
  delivery: 'pull-request',
  phases: [
    { id: 'scope', gate: 'acceptance' },
    { id: 'implement', gate: 'none' },
  ],
};

function listed(overrides: Record<string, unknown> = {}) {
  return {
    ...DEFAULT_WORKFLOW,
    access: { minRole: 'member' },
    startable: true,
    reason: null,
    ...overrides,
  };
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID,
    issueKey: 'PROJ-7',
    displayTitle: null,
    consultants: [],
    workflow: DEFAULT_WORKFLOW,
    status: 'running',
    phase: 'scope',
    trigger: 'manual',
    startedBy: 'u1',
    previousRunId: null,
    seeds: [],
    runOwner: { userId: 'u1', email: 'm@x.test' },
    scopeQuestionsPolicy: 'pause',
    implementQuestionsPolicy: 'pause',
    scopeAcceptancePolicy: 'required',
    model: null,
    branch: 'coredoc/PROJ-7',
    failureCode: null,
    failureReason: null,
    continuations: 0,
    spend: { usd: 0, maxUsd: 25, unknownTurns: 0 },
    currentTurn: {
      id: 't1',
      kind: 'scope',
      state: 'queued',
      ordinal: 1,
      attempt: 0,
      queuedAt: '2026-10-10T09:00:00.000Z',
      claimedAt: null,
    },
    createdAt: '2026-10-10T09:00:00.000Z',
    startedAt: '2026-10-10T09:00:00.000Z',
    finishedAt: null,
    ...overrides,
  };
}

const EVENTS = [
  { seq: 2, type: 'status_changed', payload: { from: 'queued', to: 'running' } },
  { seq: 1, type: 'status_changed', payload: { from: null, to: 'queued' } },
  { seq: 3, type: 'turn_started', payload: { kind: 'scope', attempt: 1 } },
  { seq: 4, type: 'raw', payload: { text: '[runner] no agent configured' } },
].map((event) => ({ ...event, truncated: false, createdAt: '2026-10-10T09:00:00.000Z' }));

const RERUN_ID = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

function spec(version: number, status: string, overrides: Record<string, unknown> = {}) {
  return {
    version,
    status,
    title: `Order exports v${version}`,
    summary: 'CSV exports for orders.',
    markdown: `# Spec v${version}\n\nExport orders as CSV.\n\n![architecture](https://images.example.com/diagram.png)`,
    repositories: [
      {
        key: 'orders-api',
        reason: 'Owns the order records',
        changes: 'New export endpoint',
        mergeOrder: 0,
        eligible: true,
        ineligibleReason: null,
        baseBranch: 'feat/PROJ-1-exports',
      },
      {
        key: 'billing-api',
        reason: 'Invoices in exports',
        changes: 'Read model',
        mergeOrder: 1,
        eligible: false,
        ineligibleReason: 'github_connector_unavailable',
      },
    ],
    risks: ['Large exports may time out'],
    intentReferences: [],
    assumptions: ['CSV only'],
    droppedSeeds: [{ key: 'legacy-tool', reason: 'Retired' }],
    candidates: [{ question: 'Should exports include refunds?', blocks: 'The export columns' }],
    proposedAt: '2026-10-10T09:00:00.000Z',
    reviewedBy: null,
    reviewedAt: null,
    reviewText: null,
    autoAccepted: false,
    ...overrides,
  };
}

const REQUEST_ID = '5d7e8f90-1a2b-4c3d-9e8f-7a6b5c4d3e2f';

function openQuestion() {
  return {
    requestId: REQUEST_ID,
    kind: 'clarification',
    phase: 'scope',
    state: 'open',
    questions: [
      {
        question: 'Which colour should the export button use?',
        header: 'Colour',
        options: [
          { label: 'Red', description: 'Matches the alerts' },
          { label: 'Blue', description: 'Matches the brand', preview: '<button class="blue">Export</button>' },
        ],
        multiSelect: false,
      },
      {
        question: 'Which formats should the export offer?',
        header: 'Formats',
        options: [
          { label: 'CSV', description: 'Spreadsheets' },
          { label: 'JSON', description: 'Integrations' },
        ],
        multiSelect: true,
      },
    ],
    answers: null,
    askedAt: '2026-10-10T09:00:00.000Z',
    answeredAt: null,
    answeredBy: null,
  };
}

let answerReply: 'ok' | 'already_answered' = 'ok';
let puts: { path: string; body: unknown }[] = [];
let requested: string[] = [];
let putReply: { status: number; code: string; message: string } | null = null;
/** When set, handing a round's saved answers to the run is refused with it. */
let partRefusal: { status: number; code: string; message: string } | null = null;
/** The workspace's rules on who starts each workflow and who answers its runs, as settings hold them. */
let workflowRules: { workflowAccess: Record<string, unknown>; workflowResponders: Record<string, unknown> };

let specs: ReturnType<typeof spec>[] = [];
/** What the result-documents route answers: the documents with their text, which the run detail leaves out. */
let resultDocuments: Array<{
  version: number;
  phase: string;
  title: string;
  submittedAt: string;
  markdown: string;
  images?: Array<{ path: string; sha256: string }>;
}> = [];
let reviewAnswer: 'ok' | 'stale' = 'ok';
let continueReply: 'ok' | 'closed' = 'ok';

let agentRunsEnabled = true;
let posts: { path: string; body: unknown }[] = [];
let detail: Record<string, unknown>;
let timelineEvents: Array<{
  seq: number;
  turnId?: string | null;
  type: string;
  payload: Record<string, unknown>;
  truncated: boolean;
  createdAt: string;
}> = EVENTS;
let availability: {
  available: boolean;
  reasons: { code: string; message: string }[];
  issueReasons: { code: string; message: string }[];
};
let runnerTokens: Record<string, unknown>[] = [];
let listNextOffset: number | null = null;
/** The query string of every list request, in order. */
let listRequests: string[] = [];
/** When true, the list answers with no runs. */
let listEmpty = false;
const NO_ACTIVITY = { turns: [], skills: [], tools: [] };
let activity: Record<string, unknown> = NO_ACTIVITY;
let workflows: ReturnType<typeof listed>[] = [];
/** The members list; null leaves the read pending, as for every test that does not need it. */
let members: Array<{ userId: string; email: string; role: string }> | null = null;
let deletes: string[] = [];
/** When set, the next consultant assignment is refused with it. */
let assignRefusal: { status: number; code: string; message: string } | null = null;
let membersStatus = 200;
let listedTitle: string | null = null;
/** What the listed run differs in from the default one. */
let listedRun: Record<string, unknown> = {};

beforeEach(() => {
  agentRunsEnabled = true;
  posts = [];
  detail = run();
  timelineEvents = EVENTS;
  specs = [];
  resultDocuments = [];
  reviewAnswer = 'ok';
  continueReply = 'ok';
  answerReply = 'ok';
  puts = [];
  requested = [];
  putReply = null;
  partRefusal = null;
  workflowRules = { workflowAccess: {}, workflowResponders: {} };
  availability = { available: true, reasons: [], issueReasons: [] };
  runnerTokens = [];
  listNextOffset = null;
  listRequests = [];
  listEmpty = false;
  activity = NO_ACTIVITY;
  workflows = [listed()];
  workspaceRole = 'member';
  members = null;
  deletes = [];
  assignRefusal = null;
  membersStatus = 200;
  listedTitle = null;
  listedRun = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname: path } = new URL(url, 'http://local.test');
      requested.push(path);
      const consultant = path.match(/\/consultants\/([^/]+)$/);
      if (consultant && (init?.method === 'PUT' || init?.method === 'DELETE')) {
        const userId = decodeURIComponent(consultant[1]!);
        const current = detail.consultants as Array<{ userId: string; email: string }>;
        if (init.method === 'PUT' && assignRefusal) {
          const refusal = assignRefusal;
          assignRefusal = null;
          return new Response(JSON.stringify({ statusCode: refusal.status, ...refusal }), { status: refusal.status });
        }
        if (init.method === 'PUT') {
          puts.push({ path, body: undefined });
          const member = members?.find((m) => m.userId === userId);
          if (member && !current.some((c) => c.userId === userId))
            detail = { ...detail, consultants: [...current, { userId, email: member.email }] };
        } else {
          deletes.push(path);
          detail = { ...detail, consultants: current.filter((c) => c.userId !== userId) };
        }
        return new Response(JSON.stringify({ consultants: detail.consultants }));
      }
      if (init?.method === 'PUT' && path.endsWith('/title')) {
        const body = JSON.parse(String(init.body)) as { displayTitle: string | null };
        puts.push({ path, body });
        detail = { ...detail, displayTitle: body.displayTitle };
        return new Response(JSON.stringify(detail));
      }
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        puts.push({ path, body });
        if (putReply)
          return new Response(JSON.stringify({ statusCode: putReply.status, ...putReply }), {
            status: putReply.status,
          });
        const open = (detail.questions as Array<Record<string, unknown>>)[0]!;
        const asked = open.questions as Array<Record<string, unknown>>;
        const audience = path.match(/\/audience\/(\d+)$/);
        const slot = path.match(/\/answers\/(\d+)$/);
        let next: Record<string, unknown> = open;
        if (audience) {
          const index = Number(audience[1]);
          next = {
            ...open,
            questions: asked.map((q, i) => (i === index ? { ...q, audience: body.audience ?? 'team' } : q)),
          };
        } else if (slot) {
          // Like the server: `final` must match whether this save completes the record.
          const index = Number(slot[1]);
          const { final, ...answer } = body;
          const slots = ((open.slots as unknown[] | null | undefined) ?? asked.map(() => null)).map((s, i) =>
            i === index
              ? { ...answer, answeredBy: { userId: 'u1', email: 'm@x.test' }, answeredAt: '2026-10-10T09:04:00.000Z' }
              : s,
          );
          const complete = slots.every((s) => s !== null);
          if (final !== complete) {
            return new Response(
              JSON.stringify({
                statusCode: 409,
                code: 'QUESTION_SLOTS_CHANGED',
                message: 'The saved answers of this group changed. Check them and submit again.',
              }),
              { status: 409 },
            );
          }
          next = complete
            ? {
                ...open,
                state: 'answered',
                slots: null,
                answers: slots.map((s) => {
                  const { answeredBy: _by, answeredAt: _at, ...plain } = s as Record<string, unknown>;
                  return plain;
                }),
                answeredAt: '2026-10-10T09:05:00.000Z',
              }
            : { ...open, slots };
        }
        detail = {
          ...detail,
          questions: [next],
          openQuestion: next.state === 'open' ? next : null,
        };
        return new Response(JSON.stringify(detail));
      }
      if (init?.method === 'POST') {
        posts.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
        if (/\/specs\/\d+\/(accept|request-changes)$/.test(path)) {
          if (reviewAnswer === 'stale') {
            return new Response(
              JSON.stringify({
                statusCode: 409,
                code: 'SPEC_VERSION_STALE',
                message: 'Scope version 2 is not the latest proposed version; reload the run to review the current one',
              }),
              { status: 409 },
            );
          }
          return new Response(JSON.stringify(detail));
        }
        if (path.endsWith('/save-in-part')) {
          if (partRefusal) {
            return new Response(JSON.stringify({ statusCode: partRefusal.status, ...partRefusal }), {
              status: partRefusal.status,
            });
          }
          // Like the server: the request is answered, and a question nobody answered keeps an empty slot.
          const open = (detail.questions as Array<Record<string, unknown>>)[0]!;
          const slots = open.slots as Array<{ labels: string[] } | null>;
          const saved = {
            ...open,
            state: 'answered',
            answers: slots.map((slot) => ({ labels: slot?.labels ?? [] })),
            answeredAt: '2026-10-10T10:30:00.000Z',
            answeredBy: 'u1',
          };
          detail = { ...detail, status: 'running', questions: [saved], openQuestion: null };
          return new Response(JSON.stringify(detail));
        }
        if (/\/questions\/[^/]+\/answer$/.test(path)) {
          if (answerReply === 'already_answered') {
            return new Response(
              JSON.stringify({
                statusCode: 409,
                code: 'QUESTION_ALREADY_ANSWERED',
                message: 'This question has already been answered',
              }),
              { status: 409 },
            );
          }
          return new Response(JSON.stringify(detail));
        }
        if (path.endsWith('/cancel')) {
          detail = { ...detail, status: 'cancelled', currentTurn: null };
          return new Response(JSON.stringify(detail));
        }
        if (path.endsWith('/continue')) {
          if (continueReply === 'closed') {
            return new Response(
              JSON.stringify({
                statusCode: 409,
                code: 'PULL_REQUEST_CLOSED',
                message: 'https://github.com/o/r/pull/1 is merged or closed; start a new run instead',
              }),
              { status: 409 },
            );
          }
          detail = {
            ...detail,
            status: 'running',
            phase: 'implement',
            failureCode: null,
            failureReason: null,
            continuations: 1,
          };
          return new Response(JSON.stringify(detail));
        }
        if (path.endsWith('/rerun')) {
          return new Response(JSON.stringify(run({ id: RERUN_ID, trigger: 'rerun', previousRunId: RUN_ID })), {
            status: 201,
          });
        }
        return new Response(JSON.stringify(run({ issueKey: 'PROJ-9' })), { status: 201 });
      }
      if (path === '/api/v1/me') return new Response(JSON.stringify(me(agentRunsEnabled)));
      if (path === '/api/v1/workspaces/ws1/members' && members)
        return membersStatus === 200
          ? new Response(JSON.stringify(members))
          : new Response(JSON.stringify({ statusCode: membersStatus, message: 'Unavailable' }), {
              status: membersStatus,
            });
      if (path === '/api/v1/workspaces/ws1/cloud-agent-runs') {
        listRequests.push(new URL(url, 'http://local.test').search.slice(1));
        return new Response(
          JSON.stringify({
            runs: listEmpty ? [] : [run({ displayTitle: listedTitle, ...listedRun })],
            nextOffset: listNextOffset,
          }),
        );
      }
      if (path === '/api/v1/workspaces/ws1/cloud-agent-runs/workflows')
        return new Response(JSON.stringify({ workflows }));
      if (path === '/api/v1/workspaces/ws1/cloud-agent-runs/settings')
        return new Response(JSON.stringify({ availability, runnerTokens, ...workflowRules }));
      if (path === `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}`) return new Response(JSON.stringify(detail));
      if (path === `/api/v1/workspaces/ws1/cloud-agent-runs/${RERUN_ID}`)
        return new Response(JSON.stringify(run({ id: RERUN_ID, trigger: 'rerun', previousRunId: RUN_ID })));
      if (path === `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/activity`)
        return new Response(JSON.stringify(activity));
      if (path === `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/specs`)
        return new Response(JSON.stringify({ versions: specs }));
      if (path === `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/result-documents`)
        return new Response(JSON.stringify({ versions: resultDocuments }));
      if (path === `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/events`) {
        const params = new URL(url, 'http://local.test').searchParams;
        const after = Number(params.get('after') ?? 0);
        const limit = Number(params.get('limit') ?? 200);
        const page = [...timelineEvents]
          .sort((a, b) => a.seq - b.seq)
          .filter((event) => event.seq > after)
          .slice(0, limit);
        const lastSeq = Math.max(0, ...timelineEvents.map((event) => event.seq));
        return new Response(JSON.stringify({ events: page, lastSeq }));
      }
      // Unrelated shell reads (repos, members) stay pending.
      return new Promise<Response>(() => undefined);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(path: string) {
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }) });
  render(<RouterProvider router={router} />);
  return router;
}

describe('agent runs routes', () => {
  it('shows the navigation entry only when the /me flag is on', async () => {
    mount('/w/acme/agent-runs');
    expect(await screen.findAllByRole('link', { name: /Agent runs/ })).not.toHaveLength(0);

    cleanup();
    agentRunsEnabled = false;
    mount('/w/acme/agent-runs');
    expect(await screen.findAllByRole('link', { name: /Intent|Settings/ })).not.toHaveLength(0);
    expect(screen.queryByRole('link', { name: /Agent runs/ })).toBeNull();
  });

  it('lists runs and starts one from an issue key', async () => {
    mount('/w/acme/agent-runs');
    expect(await screen.findByRole('link', { name: 'PROJ-7' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Jira issue key'), { target: { value: 'proj-9' } });
    // The only startable workflow is preselected once the list loads.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start run' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }));

    await waitFor(() =>
      expect(posts).toEqual([
        { path: '/api/v1/workspaces/ws1/cloud-agent-runs', body: { workflow: 'default', issueKey: 'PROJ-9' } },
      ]),
    );
  });

  it('starts only a workflow the member may start, without repositories for one that uses none', async () => {
    workflows = [
      listed({ startable: false, reason: 'Your workspace access does not allow starting this workflow.' }),
      listed({ id: 'contract-review', title: 'Contract review', repositories: 'none', delivery: 'none' }),
      listed({ id: 'translations', title: 'Translations' }),
    ];
    mount('/w/acme/agent-runs');
    const select = await screen.findByLabelText('Workflow', { selector: '#agent-run-workflow' });
    const refused = await within(select).findByRole('option', { name: /Jira issue to pull requests/ });
    expect(refused).toBeDisabled();
    expect(refused).toHaveTextContent('Your workspace access does not allow starting this workflow.');

    fireEvent.change(screen.getByLabelText('Jira issue key'), { target: { value: 'PROJ-9' } });
    fireEvent.change(screen.getByLabelText(/Repository keys/), { target: { value: 'orders-api' } });
    // Two workflows are startable, so none is chosen for the member.
    expect(screen.getByRole('button', { name: 'Start run' })).toBeDisabled();

    fireEvent.change(select, { target: { value: 'contract-review' } });
    expect(screen.queryByLabelText(/Repository keys/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }));

    await waitFor(() =>
      expect(posts).toEqual([
        { path: '/api/v1/workspaces/ws1/cloud-agent-runs', body: { workflow: 'contract-review', issueKey: 'PROJ-9' } },
      ]),
    );
  });

  it('deep-links to a run: header, the stage under way, and the waiting note', async () => {
    mount(`/w/acme/agent-runs/${RUN_ID}`);

    expect(await screen.findByRole('heading', { name: 'PROJ-7' })).toBeInTheDocument();
    expect(screen.getByText(/Waiting for an agent runner since/)).toBeInTheDocument();
    const stages = await screen.findByRole('navigation', { name: 'Stages' });
    expect(await within(stages).findByRole('button', { name: /Scope.*so far/ })).toBeInTheDocument();
    expect(within(stages).getByText('Total')).toBeInTheDocument();
    const conversation = screen.getByRole('region', { name: 'Conversation' });
    expect(within(conversation).getByText('Started')).toBeInTheDocument();
    // Raw runner lines stay in the trace.
    expect(within(conversation).queryByText(/no agent configured/)).toBeNull();
  });

  it('heads the run page with the Jira issue link, status and phase, and lists the agent’s current tasks', async () => {
    detail = run({ issueUrl: 'https://example.atlassian.net/browse/PROJ-7' });
    timelineEvents = [
      ...EVENTS,
      { seq: 5, type: 'todos', payload: { items: [{ text: 'Read the PRD', status: 'in_progress' }] } },
      {
        seq: 6,
        type: 'todos',
        payload: {
          items: [
            { text: 'Read the PRD', status: 'completed' },
            { text: 'Draft the spec', status: 'in_progress' },
            { text: 'Propose the scope', status: 'pending' },
          ],
        },
      },
    ].map((event) => ({ ...event, truncated: false, createdAt: '2026-10-10T09:00:00.000Z' }));
    mount(`/w/acme/agent-runs/${RUN_ID}`);

    expect(await screen.findByRole('link', { name: /Open PROJ-7 in Jira/ })).toHaveAttribute(
      'href',
      'https://example.atlassian.net/browse/PROJ-7',
    );
    expect(screen.getByText('Scope phase')).toBeInTheDocument();

    const tasks = await screen.findByRole('list', { name: 'Agent tasks' });
    expect(
      within(tasks)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual([
      expect.stringMatching(/Done.*Read the PRD/),
      expect.stringMatching(/In progress.*Draft the spec/),
      expect.stringMatching(/To do.*Propose the scope/),
    ]);
  });

  it('shows when each runner token last claimed or heartbeated', async () => {
    runnerTokens = [
      {
        id: 'rt1',
        name: 'prod-runner',
        lastSeenAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        lastAction: 'heartbeat',
        refusal: null,
      },
      { id: 'rt2', name: 'spare-runner', lastSeenAt: null, lastAction: null, refusal: null },
      {
        id: 'rt3',
        name: 'new-runner',
        lastSeenAt: new Date(Date.now() - 60_000).toISOString(),
        lastAction: 'startup_check',
        refusal: 'startup_check_failed',
        refusalDetail: 'The bot account can administer acme/orders',
      },
    ];
    mount('/w/acme/agent-runs');

    const runners = await screen.findByRole('list', { name: 'Agent runners' });
    expect(
      within(runners)
        .getByText(/prod-runner/)
        .closest('li')!.textContent,
    ).toMatch(/heartbeat .*2 min/);
    expect(
      within(runners)
        .getByText(/spare-runner/)
        .closest('li')!.textContent,
    ).toMatch(/never connected/i);
    expect(
      within(runners)
        .getByText(/new-runner/)
        .closest('li')!.textContent,
    ).toMatch(/Start-up check failed: The bot account can administer acme\/orders.*1 min/);
  });

  it('keeps the list filters in the URL, asks the API with them, and starts again from the newest run', async () => {
    const router = mount('/w/acme/agent-runs?status=failed&q=PROJ&offset=50');
    await waitFor(() => expect(listRequests).toContain('limit=50&offset=50&status=failed&q=PROJ'));
    expect(await screen.findByLabelText('Issue or title')).toHaveValue('PROJ');
    expect(screen.getByRole('button', { name: 'Failed' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(listRequests.at(-1)).toBe('limit=50&status=done%2Cfailed&q=PROJ'));
    expect(router.state.location.search).toEqual({ status: 'done,failed', q: 'PROJ' });

    fireEvent.change(screen.getByLabelText('Issue or title'), { target: { value: 'orders' } });
    await waitFor(() => expect(listRequests.at(-1)).toBe('limit=50&status=done%2Cfailed&q=orders'));

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(listRequests.at(-1)).toBe('limit=50'));
    expect(screen.getByLabelText('Issue or title')).toHaveValue('');
  });

  it('says when no run matches the filters, and clears them from there', async () => {
    listEmpty = true;
    mount('/w/acme/agent-runs?status=cancelled');
    expect(await screen.findByText(/No run matches these filters/)).toBeInTheDocument();
    listEmpty = false;
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' }).at(-1)!);
    expect(await screen.findByRole('link', { name: 'PROJ-7' })).toBeInTheDocument();
  });

  it('offers the way back to the newest runs from a page past the last run, with the filters kept', async () => {
    listEmpty = true;
    const router = mount('/w/acme/agent-runs?status=failed&offset=100');
    expect(await screen.findByText(/No runs this far back/)).toBeInTheDocument();
    expect(screen.queryByText(/No run matches these filters/)).not.toBeInTheDocument();
    listEmpty = false;
    fireEvent.click(screen.getByRole('button', { name: 'Back to the newest runs' }));
    await waitFor(() => expect(listRequests.at(-1)).toBe('limit=50&status=failed'));
    expect(router.state.location.search).toEqual({ status: 'failed' });
  });

  it('pages through older runs', async () => {
    listNextOffset = 50;
    mount('/w/acme/agent-runs');
    expect(await screen.findByText('Runs 1–1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Newer' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await waitFor(() => expect(listRequests.at(-1)).toBe('limit=50&offset=50'));
  });

  it('reads the whole timeline of a finished run, page after page', async () => {
    detail = run({ status: 'done', currentTurn: null });
    timelineEvents = Array.from({ length: 1_200 }, (_, index) => ({
      seq: index + 1,
      type: index === 1_199 ? 'run_event' : 'raw',
      payload:
        index === 1_199
          ? { code: 'workflow_diff_withheld', text: 'Workflow changes withheld', paths: ['ci.yml'], diff: null }
          : { text: `line ${index + 1}` },
      truncated: false,
      createdAt: '2026-10-10T09:00:00.000Z',
    }));
    mount(`/w/acme/agent-runs/${RUN_ID}`);

    const conversation = await screen.findByRole('region', { name: 'Conversation' });
    expect(await within(conversation).findByText('Workflow changes withheld')).toBeInTheDocument();
  });

  it('starts a run with seed repository keys', async () => {
    mount('/w/acme/agent-runs');
    fireEvent.change(await screen.findByLabelText('Jira issue key'), { target: { value: 'PROJ-9' } });
    fireEvent.change(screen.getByLabelText('Repository keys (optional)'), {
      target: { value: 'orders-api, billing-api' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start run' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }));

    await waitFor(() =>
      expect(posts).toEqual([
        {
          path: '/api/v1/workspaces/ws1/cloud-agent-runs',
          body: { workflow: 'default', issueKey: 'PROJ-9', repositoryKeys: ['orders-api', 'billing-api'] },
        },
      ]),
    );
  });

  it('tells members why runs cannot start', async () => {
    availability = {
      available: false,
      reasons: [{ code: 'license_expired', message: 'The Coredoc license has expired.' }],
      issueReasons: [],
    };
    mount('/w/acme/agent-runs');

    expect(await screen.findByText(/Runs cannot start right now/)).toBeInTheDocument();
    expect(screen.getByText('The Coredoc license has expired.')).toBeInTheDocument();
  });

  it('tells members what stops only the workflows that need a Jira issue', async () => {
    availability = {
      available: true,
      reasons: [],
      issueReasons: [{ code: 'jira_connector_inactive', message: 'The Jira connector is paused.' }],
    };
    mount('/w/acme/agent-runs');

    expect(
      (await screen.findByText(/Workflows that need a Jira issue cannot start right now/)).nextElementSibling,
    ).toHaveTextContent('The Jira connector is paused.');
    expect(screen.queryByText(/^Runs cannot start right now/)).not.toBeInTheDocument();
  });

  it('starts a run with notes for the agent', async () => {
    mount('/w/acme/agent-runs');
    fireEvent.change(await screen.findByLabelText('Jira issue key'), { target: { value: 'PROJ-9' } });
    fireEvent.change(screen.getByLabelText('Notes for the agent (optional)'), {
      target: { value: 'Build on feat/PROJ-1-exports.' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start run' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }));

    await waitFor(() =>
      expect(posts).toEqual([
        {
          path: '/api/v1/workspaces/ws1/cloud-agent-runs',
          body: { workflow: 'default', issueKey: 'PROJ-9', notes: 'Build on feat/PROJ-1-exports.' },
        },
      ]),
    );
  });

  it('shows the notes the run was started with, as plain text', async () => {
    detail = run({ notes: 'Build on <b>feat/PROJ-1</b>.' });
    mount(`/w/acme/agent-runs/${RUN_ID}`);
    expect(await screen.findByText('Build on <b>feat/PROJ-1</b>.')).toBeInTheDocument();
  });

  it('re-runs a finished run and opens the new run, which links back to the previous one', async () => {
    detail = run({ status: 'failed', failureCode: 'no_outcome', failureReason: 'Stopped', currentTurn: null });
    mount(`/w/acme/agent-runs/${RUN_ID}`);

    fireEvent.click(await screen.findByRole('button', { name: 'Re-run' }));

    await waitFor(() =>
      expect(posts).toEqual([{ path: `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/rerun`, body: undefined }]),
    );
    expect(await screen.findByRole('link', { name: 'Previous run' })).toBeInTheDocument();
  });

  it('lists the other runs of the change with links to their documents, and nothing for a run alone in its change', async () => {
    detail = run({
      changeRuns: [
        {
          id: RERUN_ID,
          issueKey: 'PROJ-7',
          displayTitle: 'First pass',
          workflow: { title: 'Requirements', labels: { proposal: 'PRD' } },
          status: 'done',
          failureCode: null,
          createdAt: '2026-10-09T09:00:00.000Z',
        },
      ],
      changeDocuments: [
        { runId: RERUN_ID, version: 3, kind: 'result', title: 'Notes', submittedAt: '2026-10-09T10:00:00.000Z' },
        { runId: RERUN_ID, version: 2, kind: 'spec', title: 'Exports', submittedAt: '2026-10-09T09:30:00.000Z' },
      ],
    });
    const { unmount } = render(
      <RouterProvider
        router={createAppRouter({ history: createMemoryHistory({ initialEntries: [`/w/acme/agent-runs/${RUN_ID}`] }) })}
      />,
    );

    const card = await screen.findByRole('region', { name: 'Other runs of this change' });
    expect(within(card).getByRole('link', { name: 'First pass' })).toHaveAttribute(
      'href',
      `/w/acme/agent-runs/${RERUN_ID}`,
    );
    expect(within(card).getByText('Requirements · Done')).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'PRD v2 · Exports' })).toHaveAttribute(
      'href',
      `/w/acme/agent-runs/${RERUN_ID}?spec=2`,
    );
    expect(within(card).getByRole('link', { name: 'Result v3 · Notes' })).toHaveAttribute(
      'href',
      `/w/acme/agent-runs/${RERUN_ID}?result=3`,
    );

    unmount();
    detail = run({ changeRuns: [], changeDocuments: [] });
    mount(`/w/acme/agent-runs/${RUN_ID}`);
    await screen.findByRole('heading', { name: 'PROJ-7' });
    expect(screen.queryByRole('region', { name: 'Other runs of this change' })).not.toBeInTheDocument();
  });

  it('offers no re-run while the run is active', async () => {
    mount(`/w/acme/agent-runs/${RUN_ID}`);
    expect(await screen.findByRole('heading', { name: 'PROJ-7' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Re-run' })).toBeNull();
  });

  it('cancels an active run once the member confirms, and then offers a re-run', async () => {
    mount(`/w/acme/agent-runs/${RUN_ID}`);

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel run' }));
    expect(posts).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Keep running' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel run' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm cancel' }));

    await waitFor(() =>
      expect(posts).toEqual([{ path: `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/cancel`, body: undefined }]),
    );
    expect(await screen.findByRole('button', { name: 'Re-run' })).toBeInTheDocument();
    expect(screen.getAllByText('Cancelled').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
  });

  it('continues a failed run with an optional message, and a done run only with review feedback', async () => {
    detail = run({ status: 'failed', failureCode: 'github_error', failureReason: 'Push refused', currentTurn: null });
    mount(`/w/acme/agent-runs/${RUN_ID}`);
    const form = await screen.findByRole('form', { name: 'Continue the run' });
    fireEvent.change(within(form).getByRole('textbox'), { target: { value: 'Push again.' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(posts).toEqual([
        { path: `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/continue`, body: { text: 'Push again.' } },
      ]),
    );
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Continue the run' })).toBeNull());

    cleanup();
    posts = [];
    continueReply = 'closed';
    detail = run({ status: 'done', currentTurn: null });
    mount(`/w/acme/agent-runs/${RUN_ID}`);
    const review = await screen.findByRole('form', { name: 'Continue the run' });
    const send = within(review).getByRole('button', { name: 'Continue' });
    expect(send).toBeDisabled();
    fireEvent.change(within(review).getByRole('textbox'), { target: { value: 'Fix the review comments.' } });
    fireEvent.click(send);
    expect(await within(review).findByText(/is merged or closed; start a new run instead/)).toBeInTheDocument();
    expect(posts).toEqual([
      {
        path: `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/continue`,
        body: { text: 'Fix the review comments.' },
      },
    ]);
  });

  it('offers no cancel once the run has ended', async () => {
    detail = run({ status: 'done', currentTurn: null });
    mount(`/w/acme/agent-runs/${RUN_ID}`);
    expect(await screen.findByRole('button', { name: 'Re-run' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
  });

  describe('questions', () => {
    // A run that works on no repository: only such a run can hand questions to a consultant.
    const NO_REPOSITORIES = { ...DEFAULT_WORKFLOW, repositories: 'none', delivery: 'none' };

    beforeEach(() => {
      detail = run({
        workflow: NO_REPOSITORIES,
        status: 'awaiting_answer',
        currentTurn: null,
        openQuestion: openQuestion(),
        questions: [openQuestion()],
        assumptions: [],
      });
    });

    it('shows the open question with headers, option descriptions, previews and the right kind of choice', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });

      const colour = within(card).getByRole('group', { name: /Colour/ });
      expect(within(colour).getByText('Which colour should the export button use?')).toBeInTheDocument();
      expect(within(colour).getByRole('radio', { name: /Blue/ })).toBeInTheDocument();
      expect(within(colour).getByText('Matches the brand')).toBeInTheDocument();
      expect(within(colour).getByText('<button class="blue">Export</button>')).toBeInTheDocument();
      expect(card.querySelector('button.blue')).toBeNull();

      const formats = within(card).getByRole('group', { name: /Formats/ });
      expect(within(formats).getAllByRole('checkbox')).toHaveLength(2);
      expect(within(formats).queryByRole('radio')).toBeNull();
    });

    const questionPath = (tail: string) =>
      `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/questions/${REQUEST_ID}/${tail}`;
    // A saved or handed-over question is a group named by its topic; an open one is its form's fieldset.
    const section = (card: HTMLElement, name: string) => {
      const group = within(card).getByRole('group', { name: (n) => n === name || n.startsWith(`${name} `) });
      return (group.closest('form')?.parentElement ?? group) as HTMLElement;
    };

    it('pins where the run stands over the conversation and opens at the start of the open question', async () => {
      const scrolled: string[] = [];
      vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
        scrolled.push(this.id);
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const strip = await screen.findByRole('region', { name: 'Run status' });
      expect(within(strip).getByRole('status')).toHaveTextContent(
        'Awaiting an answer · open questions: 2 for the team',
      );
      await waitFor(() => expect(scrolled[0]).toBe(`run-question-${REQUEST_ID}`));

      scrolled.length = 0;
      fireEvent.click(within(strip).getByRole('button', { name: 'Go to the open question' }));
      expect(scrolled).toEqual([`run-question-${REQUEST_ID}`]);
    });

    describe('a round of questions asked as one request', () => {
      /** Every fifth question is the consultant's: 40 of 200. The first three of each audience are saved. */
      const round = (count = 200) => {
        const questions = Array.from({ length: count }, (_, index) => ({
          question: `Which layout suits section ${index + 1}?`,
          header: `Section ${index + 1}`,
          options: [
            { label: 'Compact', description: 'One line per item' },
            { label: 'Detailed', description: 'One section per item' },
          ],
          multiSelect: false,
          audience: index % 5 === 0 ? 'consultant' : 'team',
        }));
        const saved = new Set([0, 5, 10, 1, 2, 3]);
        return {
          ...openQuestion(),
          label: 'Round 2',
          questions,
          slots: questions.map((_, index) =>
            saved.has(index)
              ? { labels: ['Compact'], answeredBy: null, answeredAt: `2026-10-10T09:${10 + index}:00.000Z` }
              : null,
          ),
        };
      };

      beforeEach(() => {
        detail = run({
          workflow: NO_REPOSITORIES,
          status: 'awaiting_answer',
          currentTurn: null,
          openQuestion: round(),
          questions: [round()],
          assumptions: [],
        });
      });

      it('heads the request with its label and shows its progress by audience, in the strip and in the card', async () => {
        mount(`/w/acme/agent-runs/${RUN_ID}`);
        const strip = await screen.findByRole('region', { name: 'Run status' });
        const card = screen.getByRole('region', { name: 'Question from the agent' });

        expect(within(strip).getByRole('status')).toHaveTextContent(
          'Awaiting an answer · Consultant 3 of 40 · Team 3 of 160',
        );
        expect(within(card).getByText('Round 2')).toBeInTheDocument();
        expect(within(card).getByText('Consultant 3 of 40 · Team 3 of 160')).toBeInTheDocument();
        // When it was asked, when its last answer was saved, and how long it has waited.
        expect(card).toHaveTextContent(/Asked .+ · last answer saved .+ · waiting \d/);
        expect(within(card).getAllByRole('group')).toHaveLength(200);
      });

      it('leaves only the unanswered questions on request, in full screen too', async () => {
        mount(`/w/acme/agent-runs/${RUN_ID}?focus=true`);
        const card = await screen.findByRole('region', { name: 'Question from the agent' });
        expect(within(screen.getByRole('region', { name: 'Run status' })).getByRole('status')).toHaveTextContent(
          'Consultant 3 of 40 · Team 3 of 160',
        );

        fireEvent.click(within(card).getByRole('checkbox', { name: 'Unanswered only' }));

        expect(within(card).getAllByRole('group')).toHaveLength(194);
        expect(within(card).queryByRole('group', { name: /^Section 1 / })).toBeNull();
        expect(within(card).getByRole('group', { name: /^Section 5 / })).toBeInTheDocument();
        // A consultant's question nobody answered is still to answer.
        expect(within(card).getByRole('button', { name: 'Take back: Section 16' })).toBeInTheDocument();

        fireEvent.click(within(card).getByRole('checkbox', { name: 'Unanswered only' }));
        expect(within(card).getAllByRole('group')).toHaveLength(200);
      });

      it('folds the answered round into one line until its answers are asked for', async () => {
        const asked = round(6);
        const answered = {
          ...asked,
          state: 'answered',
          slots: asked.questions.map(() => ({
            labels: ['Compact'],
            answeredBy: null,
            answeredAt: '2026-10-10T10:30:00.000Z',
          })),
          answers: asked.questions.map(() => ({ labels: ['Compact'] })),
          answeredAt: '2026-10-10T10:30:00.000Z',
          answeredBy: 'u1',
        };
        detail = run({ status: 'running', currentTurn: null, openQuestion: null, questions: [answered] });
        mount(`/w/acme/agent-runs/${RUN_ID}`);

        const conversation = await screen.findByRole('region', { name: 'Conversation' });
        const show = await within(conversation).findByRole('button', { name: 'Show the answers' });
        expect(conversation).toHaveTextContent('Round 2');
        expect(conversation).toHaveTextContent('6 questions · Consultant 2 of 2 · Team 4 of 4');
        expect(conversation).toHaveTextContent(/waited 1 h 30 min/);
        expect(conversation).not.toHaveTextContent('Section 3');

        fireEvent.click(show);
        expect(conversation).toHaveTextContent('Section 3Answer: Compact');
      });

      describe('saved in part', () => {
        const SAVE = 'Save the answers so far';
        const DOWNLOAD = 'Download questions and answers';
        const ADMINS = { minRole: 'admin' };
        const OTHERS = { members: ['u2'] };
        /** Eight questions: five have a saved answer, both of the consultant's among them. */
        const waiting = (question: Record<string, unknown> = { ...round(8), batch: true }) => {
          detail = run({
            workflow: NO_REPOSITORIES,
            status: 'awaiting_answer',
            currentTurn: null,
            openQuestion: question,
            questions: [question],
            assumptions: [],
          });
        };
        const openCard = async () => {
          mount(`/w/acme/agent-runs/${RUN_ID}`);
          return screen.findByRole('region', { name: 'Question from the agent' });
        };

        it('is offered beside an open round, with or without a heading, and not while nothing is answered', async () => {
          waiting({ ...round(8), batch: true, label: null });
          expect(await within(await openCard()).findByRole('button', { name: SAVE })).toBeEnabled();
          expect(screen.getByRole('button', { name: DOWNLOAD })).toBeInTheDocument();

          cleanup();
          waiting({ ...round(8), batch: true, slots: null });
          expect(await within(await openCard()).findByRole('button', { name: SAVE })).toBeDisabled();
        });

        it('is not offered for a round of one question, which nothing can be saved of in part', async () => {
          waiting({ ...round(1), batch: true, slots: null });
          const card = await openCard();
          expect(within(card).getByRole('button', { name: 'Take back: Section 1' })).toBeInTheDocument();
          expect(within(card).queryByRole('button', { name: SAVE })).toBeNull();
          expect(requested).not.toContain('/api/v1/workspaces/ws1/cloud-agent-runs/settings');
        });

        it.each([
          ['may not answer the workflow’s runs', { workflowAccess: {}, workflowResponders: { default: ADMINS } }],
          ['may not start the workflow', { workflowAccess: { default: ADMINS }, workflowResponders: {} }],
          ['is not among the members named to answer', { workflowAccess: {}, workflowResponders: { default: OTHERS } }],
        ])('is not offered to a member who %s, and is to an admin', async (_name, rules) => {
          workflowRules = rules;
          waiting();
          const card = await openCard();
          await waitFor(() => expect(requested).toContain('/api/v1/workspaces/ws1/cloud-agent-runs/settings'));
          // The answer forms stay: the server refuses a save, as before.
          expect(within(card).getAllByRole('button', { name: 'Save answer' }).length).toBeGreaterThan(0);
          expect(within(card).queryByRole('button', { name: SAVE })).toBeNull();

          cleanup();
          workspaceRole = 'admin';
          workflowRules = { workflowAccess: { default: ADMINS }, workflowResponders: { default: ADMINS } };
          expect(await within(await openCard()).findByRole('button', { name: SAVE })).toBeEnabled();
        });

        it('is offered when the rules cannot be read, and the server’s refusal is shown as it is', async () => {
          const answer = fetch;
          vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string, init?: RequestInit) =>
              new URL(url, 'http://local.test').pathname === '/api/v1/workspaces/ws1/cloud-agent-runs/settings'
                ? new Response(JSON.stringify({ statusCode: 500, message: 'Unavailable' }), { status: 500 })
                : answer(url, init),
            ),
          );
          partRefusal = {
            status: 403,
            code: 'WORKFLOW_NOT_ALLOWED',
            message: 'Your workspace access does not allow handing a run of workflow "default" its saved answers',
          };
          waiting();
          const card = await openCard();

          fireEvent.click(await within(card).findByRole('button', { name: SAVE }));
          fireEvent.click(within(card).getByRole('button', { name: 'Hand over the answers' }));

          expect(await within(card).findByRole('alert')).toHaveTextContent(
            'Not handed over: Your workspace access does not allow handing a run of workflow "default" its saved answers',
          );
        });

        it('leaves the page of a run that asked no round as it was', async () => {
          waiting(openQuestion());
          expect(within(await openCard()).queryByRole('button', { name: SAVE })).toBeNull();
          expect(screen.queryByRole('button', { name: DOWNLOAD })).toBeNull();
          // Nor does it read the workspace's rules.
          expect(requested).not.toContain('/api/v1/workspaces/ws1/cloud-agent-runs/settings');
        });

        it('hands the answered questions to the run once confirmed, and keeps the saved part folded with the rest as not answered', async () => {
          waiting();
          const card = await openCard();

          fireEvent.click(await within(card).findByRole('button', { name: SAVE }));
          expect(card).toHaveTextContent(
            'Hand the 5 answered questions to the run now? The 3 open questions leave this page while the run works and return when the run asks them again. An answer typed but not saved is not handed over.',
          );
          // The keyboard's place moves with the buttons: to the choice that changes nothing, then back to the opener.
          const keep = within(card).getByRole('button', { name: 'Keep waiting' });
          expect(keep).toHaveFocus();
          expect(keep).toHaveAccessibleDescription(/^Hand the 5 answered questions to the run now\?/);
          fireEvent.click(keep);
          expect(card).not.toHaveTextContent('Hand the 5 answered questions');
          expect(within(card).getByRole('button', { name: SAVE })).toHaveFocus();
          expect(posts).toEqual([]);

          fireEvent.click(within(card).getByRole('button', { name: SAVE }));
          fireEvent.click(within(card).getByRole('button', { name: 'Hand over the answers' }));

          const conversation = screen.getByRole('region', { name: 'Conversation' });
          const show = await within(conversation).findByRole('button', { name: 'Show the answers' });
          expect(posts).toEqual([{ path: questionPath('save-in-part'), body: undefined }]);
          expect(screen.queryByRole('region', { name: 'Question from the agent' })).toBeNull();
          expect(conversation).toHaveTextContent('8 questions · Consultant 2 of 2 · Team 3 of 6');
          expect(conversation).toHaveTextContent('Handed to the run in part');
          expect(conversation).not.toHaveTextContent('Section 5');

          fireEvent.click(show);
          expect(conversation).toHaveTextContent('Section 4Answer: Compact');
          expect(conversation).toHaveTextContent('Section 5Answer: not answered');
          fireEvent.click(within(conversation).getByRole('button', { name: 'Show the questions and options' }));
          expect(within(conversation).getAllByText('Not answered')).toHaveLength(3);
        });

        it('says one open question in the singular', async () => {
          const one = round(8);
          waiting({
            ...one,
            batch: true,
            slots: one.slots.map((slot, index) => (index === 7 ? null : (slot ?? one.slots[0]))),
          });
          const card = await openCard();

          fireEvent.click(await within(card).findByRole('button', { name: SAVE }));
          expect(card).toHaveTextContent(
            'Hand the 7 answered questions to the run now? The 1 open question leaves this page while the run works and returns when the run asks it again.',
          );
        });

        it('says why when the hand-over is refused, and leaves the round open', async () => {
          waiting();
          partRefusal = { status: 409, code: 'QUESTION_NOTHING_SAVED', message: 'No answer is saved yet.' };
          const card = await openCard();

          fireEvent.click(await within(card).findByRole('button', { name: SAVE }));
          fireEvent.click(within(card).getByRole('button', { name: 'Hand over the answers' }));

          expect(await within(card).findByRole('alert')).toHaveTextContent('Not handed over: No answer is saved yet.');
          expect(within(card).getByRole('button', { name: SAVE })).toBeEnabled();
        });

        it('reads the run again when the hand-over is refused because the run no longer waits', async () => {
          waiting();
          partRefusal = { status: 409, code: 'RUN_STATE_CONFLICT', message: 'The run is not waiting for answers' };
          const card = await openCard();
          const reads = () => requested.filter((url) => url.endsWith(`/cloud-agent-runs/${RUN_ID}`)).length;
          const before = reads();

          fireEvent.click(await within(card).findByRole('button', { name: SAVE }));
          fireEvent.click(within(card).getByRole('button', { name: 'Hand over the answers' }));

          expect(await within(card).findByRole('alert')).toHaveTextContent('The run is not waiting for answers');
          await waitFor(() => expect(reads()).toBeGreaterThan(before));
        });

        /** What a poll shows once somebody else handed the round's saved answers to the run. */
        const handedOverElsewhere = () => {
          const open = (detail.questions as Array<Record<string, unknown>>)[0]!;
          const slots = open.slots as Array<{ labels: string[] } | null>;
          const saved = {
            ...open,
            state: 'answered',
            answers: slots.map((slot) => ({ labels: slot?.labels ?? [] })),
            answeredAt: '2026-10-10T10:30:00.000Z',
            answeredBy: 'u2',
          };
          detail = { ...detail, status: 'running', questions: [saved], openQuestion: null };
        };

        it('says on the closed round what a member had typed and not saved when someone else handed it over', async () => {
          waiting();
          const router = mount(`/w/acme/agent-runs/${RUN_ID}`);
          const card = await screen.findByRole('region', { name: 'Question from the agent' });
          fireEvent.change(within(section(card, 'Section 5')).getByLabelText('Other answer'), {
            target: { value: 'A long typed answer' },
          });
          fireEvent.click(within(section(card, 'Section 7')).getByRole('radio', { name: /Detailed/ }));

          handedOverElsewhere();
          await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'agent-runs', RUN_ID] });

          const conversation = screen.getByRole('region', { name: 'Conversation' });
          expect(await within(conversation).findByRole('alert')).toHaveTextContent(
            'The saved answers of this request were handed to the run meanwhile. What you typed for 2 questions was not saved (Section 5, Section 7). The run asks a question again if it still needs its answer.',
          );
          expect(screen.queryByRole('region', { name: 'Question from the agent' })).toBeNull();
          // It stays when the folded round is opened.
          fireEvent.click(within(conversation).getByRole('button', { name: 'Show the answers' }));
          expect(within(conversation).getByRole('alert')).toHaveTextContent('What you typed for 2 questions');
        });

        it('says nothing of the kind to a member who had typed nothing, nor to the one who handed it over', async () => {
          waiting();
          const router = mount(`/w/acme/agent-runs/${RUN_ID}`);
          await screen.findByRole('region', { name: 'Question from the agent' });
          handedOverElsewhere();
          await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'agent-runs', RUN_ID] });
          const conversation = screen.getByRole('region', { name: 'Conversation' });
          await within(conversation).findByRole('button', { name: 'Show the answers' });
          expect(within(conversation).queryByRole('alert')).toBeNull();

          cleanup();
          waiting();
          const card = await openCard();
          fireEvent.change(within(section(card, 'Section 5')).getByLabelText('Other answer'), {
            target: { value: 'Typed, then left behind knowingly' },
          });
          fireEvent.click(await within(card).findByRole('button', { name: SAVE }));
          fireEvent.click(within(card).getByRole('button', { name: 'Hand over the answers' }));
          const after = screen.getByRole('region', { name: 'Conversation' });
          await within(after).findByRole('button', { name: 'Show the answers' });
          expect(within(after).queryByRole('alert')).toBeNull();
        });

        it('downloads every question of the run with its answer as a CSV file named after the run and the day', async () => {
          waiting();
          const made: Blob[] = [];
          vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
            made.push(blob as Blob);
            return 'blob:questions';
          });
          const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
          const clicked: Array<{ href: string; download: string }> = [];
          vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
            clicked.push({ href: this.href, download: this.download });
          });
          await openCard();

          fireEvent.click(screen.getByRole('button', { name: DOWNLOAD }));

          expect(clicked).toEqual([
            { href: 'blob:questions', download: expect.stringMatching(/^PROJ-7-questions-\d{4}-\d{2}-\d{2}\.csv$/) },
          ]);
          // Only once the click has been handled, so the browser still finds the file.
          expect(revoked).not.toHaveBeenCalled();
          await waitFor(() => expect(revoked).toHaveBeenCalledWith('blob:questions'));
          expect(made[0]!.type).toBe('text/csv;charset=utf-8');
          const bytes = new Uint8Array(await made[0]!.arrayBuffer());
          expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
          const lines = new TextDecoder().decode(bytes).split('\r\n');
          expect(lines).toHaveLength(10);
          expect(lines[1]).toBe(
            '1,Round 2,2026-10-10T09:00:00.000Z,consultant,Section 1,Which layout suits section 1?,"Compact: One line per item\nDetailed: One section per item",answered,Compact,2026-10-10T09:10:00.000Z,',
          );
          expect(lines[5]).toMatch(/^5,Round 2,2026-10-10T09:00:00.000Z,team,Section 5,.*,open,,,$/s);
        });
      });
    });

    it('shows neither progress nor a filter for a request of four questions or fewer', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      expect(within(card).queryByRole('checkbox', { name: 'Unanswered only' })).toBeNull();
      expect(card).not.toHaveTextContent(/\d of \d/);
      // Nor the line of times: a small request reads as it did.
      expect(card).not.toHaveTextContent(/waiting \d/);
      expect(card).not.toHaveTextContent('last answer saved');
      expect(within(card).getByText('The agent is waiting for an answer')).toBeInTheDocument();
    });

    it('shows the open questions full screen and back, keeping what was typed, with the mode in the URL', async () => {
      const router = mount(`/w/acme/agent-runs/${RUN_ID}`);
      const strip = await screen.findByRole('region', { name: 'Run status' });
      const card = screen.getByRole('region', { name: 'Question from the agent' });
      const sections = screen.getByRole('navigation', { name: 'Workspace sections' });
      const sidebar = screen.getByLabelText('Run details').closest('aside')!;
      fireEvent.change(within(section(card, 'Formats')).getByLabelText('Other answer'), {
        target: { value: 'Parquet' },
      });

      fireEvent.click(within(strip).getByRole('button', { name: 'Full screen' }));
      const exit = await within(strip).findByRole('button', { name: 'Exit full screen' });
      expect(router.state.location.search).toEqual({ focus: true });
      expect(sections).toHaveAttribute('hidden');
      expect(screen.queryByRole('navigation', { name: 'Workspace sections' })).toBeNull();
      expect(screen.queryByRole('banner')).toBeNull();
      expect(sidebar).toHaveAttribute('hidden');
      expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
      // Only the open question is left of the conversation, in the same card.
      expect(within(screen.getByRole('region', { name: 'Conversation' })).getAllByRole('listitem')).toHaveLength(1);
      expect(screen.getByRole('region', { name: 'Question from the agent' })).toBe(card);
      expect(within(section(card, 'Formats')).getByLabelText('Other answer')).toHaveValue('Parquet');

      fireEvent.click(exit);
      await within(strip).findByRole('button', { name: 'Full screen' });
      expect(router.state.location.search).toEqual({});
      // The toggle replaces the history entry, so Back leaves the page and does not return to full screen.
      expect(router.history.length).toBe(1);
      expect(sections).not.toHaveAttribute('hidden');
      expect(sidebar).not.toHaveAttribute('hidden');
      expect(screen.getByRole('heading', { level: 1, name: 'PROJ-7' })).toBeInTheDocument();
      expect(within(section(card, 'Formats')).getByLabelText('Other answer')).toHaveValue('Parquet');
    });

    it('opens full screen from a link and leaves it on Escape', async () => {
      const router = mount(`/w/acme/agent-runs/${RUN_ID}?focus=true`);
      const strip = await screen.findByRole('region', { name: 'Run status' });
      expect(within(strip).getByRole('button', { name: 'Exit full screen' })).toBeInTheDocument();
      expect(screen.queryByRole('navigation', { name: 'Workspace sections' })).toBeNull();

      fireEvent.keyDown(document.body, { key: 'Escape' });
      await within(strip).findByRole('button', { name: 'Full screen' });
      expect(router.state.location.search).toEqual({});
      expect(screen.getByRole('navigation', { name: 'Workspace sections' })).toBeInTheDocument();
    });

    it('says so when nothing waits in full screen, and offers full screen only for an open question', async () => {
      detail = run({ status: 'running', questions: [], assumptions: [] });
      mount(`/w/acme/agent-runs/${RUN_ID}?focus=true`);
      const strip = await screen.findByRole('region', { name: 'Run status' });
      expect(screen.getByText('No question is waiting for an answer.')).toBeInTheDocument();

      fireEvent.click(within(strip).getByRole('button', { name: 'Exit full screen' }));
      await waitFor(() => expect(within(strip).queryByRole('button', { name: 'Exit full screen' })).toBeNull());
      expect(within(strip).queryByRole('button', { name: 'Full screen' })).toBeNull();
    });

    it('keeps full screen on Escape pressed in an answer field, and on the Escape that closes a drawer', async () => {
      specs = [spec(2, 'draft', { markdown: '# Plan\n\nTwo ways forward.' })];
      const asked = { ...openQuestion(), draftVersion: 2 };
      detail = { ...detail, openQuestion: asked, questions: [asked] };
      const router = mount(`/w/acme/agent-runs/${RUN_ID}?focus=true`);
      const strip = await screen.findByRole('region', { name: 'Run status' });
      const card = screen.getByRole('region', { name: 'Question from the agent' });

      const field = within(section(card, 'Formats')).getByLabelText('Other answer');
      fireEvent.change(field, { target: { value: 'Parquet' } });
      fireEvent.keyDown(field, { key: 'Escape' });
      fireEvent.keyDown(document.body, { key: 'Escape', isComposing: true });

      fireEvent.click(within(card).getByRole('button', { name: 'Draft v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      expect(router.state.location.search).toEqual({ focus: true, spec: 2 });
      fireEvent.keyDown(drawer, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Spec' })).toBeNull());

      expect(router.state.location.search).toEqual({ focus: true });
      expect(within(strip).getByRole('button', { name: 'Exit full screen' })).toBeInTheDocument();
      expect(field).toHaveValue('Parquet');
    });

    it('keeps the navigation when a run asked for in full screen does not load', async () => {
      const answer = fetch;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) =>
          new URL(url, 'http://local.test').pathname === `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}`
            ? new Response(JSON.stringify({ statusCode: 404, message: 'Run not found' }), { status: 404 })
            : answer(url, init),
        ),
      );
      mount(`/w/acme/agent-runs/${RUN_ID}?focus=true`);
      expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(screen.getByRole('navigation', { name: 'Workspace sections' })).toBeInTheDocument();
      expect(screen.getByRole('banner')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Exit full screen' })).toBeNull();
    });

    it('puts the wrap class over a question, its options and a long unbroken link in them', async () => {
      const link = `https://files.example.test/${'exports-and-reports-'.repeat(12)}guide.html`;
      const asked = {
        ...openQuestion(),
        questions: [
          {
            question: `Which layout from ${link} applies?`,
            header: 'Layout',
            options: [
              { label: 'First', description: `As described at ${link}` },
              { label: 'Second', description: 'The other one' },
            ],
            multiSelect: false,
          },
        ],
      };
      detail = { ...detail, openQuestion: asked, questions: [asked] };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      expect(within(card).getByRole('link', { name: link }).closest('.wrap-anywhere')).not.toBeNull();
      expect(within(card).getByText(`As described at ${link}`).closest('.wrap-anywhere')).not.toBeNull();
      // The row with the free-text field is not a wrapping one: its label keeps its width.
      expect(within(card).getByText('Other').closest('label')).toHaveClass('shrink-0');
    });

    it('saves each question on its own and sends with the last one, after a warning', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      expect(within(section(card, 'Colour')).getByRole('button', { name: 'Save answer' })).toBeDisabled();
      expect(card).not.toHaveTextContent('This is the last open question.');

      fireEvent.click(within(section(card, 'Colour')).getByRole('radio', { name: /Blue/ }));
      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: 'Save answer' }));
      await waitFor(() =>
        expect(puts).toEqual([{ path: questionPath('answers/0'), body: { labels: ['Blue'], final: false } }]),
      );
      expect(await within(section(card, 'Colour')).findByText(/Saved by m@x\.test/)).toBeInTheDocument();
      expect(section(card, 'Colour')).toHaveTextContent('Saved answer: Blue');

      const formats = section(card, 'Formats');
      expect(formats).toHaveTextContent(
        'This is the last open question. Saving it sends all answers to the agent; they cannot be changed afterwards.',
      );
      fireEvent.click(within(formats).getByRole('checkbox', { name: /CSV/ }));
      fireEvent.change(within(formats).getByLabelText('Other answer'), { target: { value: 'Parquet' } });
      fireEvent.click(within(formats).getByRole('button', { name: 'Save and send' }));
      await waitFor(() =>
        expect(puts[1]).toEqual({
          path: questionPath('answers/1'),
          body: { labels: ['CSV'], other: 'Parquet', final: true },
        }),
      );
      // Answered: the record renders folded, with no form.
      expect(await screen.findByRole('button', { name: 'Show the questions and options' })).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Question from the agent' })).toBeNull();
    });

    it('a single-choice question can be answered with free text instead of an option', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      const colour = section(card, 'Colour');
      fireEvent.click(within(colour).getByRole('radio', { name: /Red/ }));
      fireEvent.click(within(colour).getByRole('radio', { name: 'Other' }));
      fireEvent.change(within(colour).getByLabelText('Other answer'), { target: { value: 'Brand green' } });
      fireEvent.click(within(colour).getByRole('button', { name: 'Save answer' }));
      await waitFor(() => expect(puts[0]?.body).toEqual({ labels: [], other: 'Brand green', final: false }));
    });

    it('hands a question to the consultant and takes it back', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: /^Hand to consultant:/ }));
      await waitFor(() =>
        expect(puts).toEqual([{ path: questionPath('audience/0'), body: { audience: 'consultant' } }]),
      );
      const colour = await waitFor(() => {
        const handed = section(card, 'Colour');
        expect(handed).toHaveTextContent('Handed to the consultant; waiting for their answer.');
        return handed;
      });
      expect(within(colour).queryByRole('radio')).toBeNull();
      // With the consultant's question open, the team's other question does not send the record.
      expect(section(card, 'Formats')).not.toHaveTextContent('This is the last open question.');
      expect(within(section(card, 'Formats')).getByRole('button', { name: 'Save answer' })).toBeInTheDocument();

      fireEvent.click(within(colour).getByRole('button', { name: /^Take back:/ }));
      await waitFor(() => expect(puts[1]).toEqual({ path: questionPath('audience/0'), body: { audience: null } }));
      expect(await within(section(card, 'Colour')).findByRole('radio', { name: /Blue/ })).toBeInTheDocument();
    });

    it('changes a saved answer, and holds the last question until the change is done', async () => {
      const withSlot = {
        ...openQuestion(),
        slots: [
          {
            labels: ['Red'],
            answeredBy: { userId: 'u2', email: 'c@example.test' },
            answeredAt: '2026-10-10T09:02:00.000Z',
          },
          null,
        ],
      };
      detail = run({
        workflow: NO_REPOSITORIES,
        status: 'awaiting_answer',
        currentTurn: null,
        openQuestion: withSlot,
        questions: [withSlot],
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      expect(section(card, 'Colour')).toHaveTextContent('Saved answer: Red');
      expect(section(card, 'Colour')).toHaveTextContent('Saved by c@example.test');
      expect(within(section(card, 'Formats')).getByRole('button', { name: 'Save and send' })).toBeInTheDocument();

      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: /^Change:/ }));
      expect(within(section(card, 'Colour')).getByRole('radio', { name: /Red/ })).toBeChecked();
      const formats = section(card, 'Formats');
      fireEvent.click(within(formats).getByRole('checkbox', { name: /JSON/ }));
      expect(within(formats).getByRole('button', { name: 'Save answer' })).toBeDisabled();
      expect(formats).toHaveTextContent('Finish or cancel the change to “Colour” first.');

      fireEvent.click(within(section(card, 'Colour')).getByRole('radio', { name: /Blue/ }));
      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: 'Save answer' }));
      await waitFor(() =>
        expect(puts).toEqual([{ path: questionPath('answers/0'), body: { labels: ['Blue'], final: false } }]),
      );
      await waitFor(() => expect(section(card, 'Colour')).toHaveTextContent('Saved answer: Blue'));
      expect(within(section(card, 'Formats')).getByRole('button', { name: 'Save and send' })).toBeEnabled();
    });

    it('keeps a saved answer when its change is cancelled', async () => {
      const withSlot = { ...openQuestion(), slots: [{ labels: ['Red'], answeredBy: null, answeredAt: null }, null] };
      detail = run({ status: 'awaiting_answer', currentTurn: null, openQuestion: withSlot, questions: [withSlot] });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: /^Change:/ }));
      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: /^Keep saved answer:/ }));
      expect(section(card, 'Colour')).toHaveTextContent('Saved answer: Red');
      expect(puts).toEqual([]);
    });

    it('a repository request offers only "Add" and "Don\'t add", with no free text', async () => {
      const request = {
        ...openQuestion(),
        kind: 'repository_request',
        phase: 'implement',
        questions: [
          {
            question: 'The agent asks to add repository `search-api` to this run. Add it?',
            header: 'Repository',
            options: [
              { label: 'Add', description: "Clone it into the run. The agent's reason: Owns the search index" },
              { label: "Don't add", description: 'The agent continues without it.' },
            ],
            multiSelect: false,
          },
        ],
      };
      detail = run({ status: 'awaiting_answer', currentTurn: null, openQuestion: request, questions: [request] });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Repository request from the agent' });
      expect(within(card).getByText(/Owns the search index/)).toBeInTheDocument();
      expect(within(card).getAllByRole('radio')).toHaveLength(2);
      expect(within(card).queryByLabelText('Other answer')).toBeNull();

      fireEvent.click(within(card).getByRole('radio', { name: /Don't add/ }));
      fireEvent.click(within(card).getByRole('button', { name: 'Send decision' }));
      await waitFor(() => expect(posts[0]?.body).toEqual({ answers: [{ labels: ["Don't add"] }] }));
    });

    it.each([
      ['RUN_STATE_CONFLICT', 'The run is not waiting for answers'],
      ['QUESTION_ALREADY_ANSWERED', 'This question has already been answered'],
      ['QUESTION_SLOTS_CHANGED', 'The saved answers of this group changed. Check them and submit again.'],
      ['RUN_TERMINAL', 'The run has already ended'],
    ])('says so and reloads the run when a save is refused with %s', async (code, message) => {
      putReply = { status: 409, code, message };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      const reads = () => requested.filter((url) => url.endsWith(`/cloud-agent-runs/${RUN_ID}`)).length;
      const before = reads();
      fireEvent.click(within(section(card, 'Colour')).getByRole('radio', { name: /Red/ }));
      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: 'Save answer' }));
      expect(await within(section(card, 'Colour')).findByRole('alert')).toHaveTextContent(`Not saved: ${message}`);
      await waitFor(() => expect(reads()).toBeGreaterThan(before));
    });

    it('groups each question without adding landmarks, and names its actions after it', async () => {
      const withSlot = {
        ...openQuestion(),
        slots: [{ labels: ['Red'], answeredBy: null, answeredAt: null }, null],
      };
      detail = run({
        workflow: NO_REPOSITORIES,
        status: 'awaiting_answer',
        currentTurn: null,
        openQuestion: withSlot,
        questions: [withSlot],
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      expect(within(card).queryAllByRole('region')).toEqual([]);
      expect(within(card).getByRole('group', { name: 'Colour' })).toHaveTextContent('Saved answer: Red');
      expect(within(card).getByRole('button', { name: 'Change: Colour' })).toBeInTheDocument();
      expect(within(card).getByRole('button', { name: 'Hand to consultant: Formats' })).toBeInTheDocument();
    });

    it('keeps a typed answer visible when someone else saves the same question meanwhile', async () => {
      const router = mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      fireEvent.click(within(section(card, 'Colour')).getByRole('radio', { name: /Blue/ }));
      const saved = {
        ...openQuestion(),
        slots: [{ labels: ['Red'], answeredBy: { userId: 'u2', email: 'b@example.test' }, answeredAt: null }, null],
      };
      detail = { ...detail, openQuestion: saved, questions: [saved] };
      await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'agent-runs', RUN_ID] });

      const colour = await waitFor(() => {
        const current = section(card, 'Colour');
        expect(within(current).getByRole('alert')).toHaveTextContent(
          'An answer to this question was saved meanwhile. Keep the saved answer, or save yours to replace it.',
        );
        return current;
      });
      expect(within(colour).getByRole('radio', { name: /Blue/ })).toBeChecked();
      fireEvent.click(within(colour).getByRole('button', { name: 'Save answer' }));
      await waitFor(() => expect(puts[0]?.body).toEqual({ labels: ['Blue'], final: false }));
    });

    it('says so when the question being typed in is handed to the consultant meanwhile', async () => {
      const router = mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      fireEvent.click(within(section(card, 'Colour')).getByRole('radio', { name: /Blue/ }));
      const handed = {
        ...openQuestion(),
        questions: openQuestion().questions.map((q, i) => (i === 0 ? { ...q, audience: 'consultant' } : q)),
      };
      detail = { ...detail, openQuestion: handed, questions: [handed] };
      await router.options.context.queryClient.refetchQueries({ queryKey: ['ws', 'ws1', 'agent-runs', RUN_ID] });

      await waitFor(() =>
        expect(within(section(card, 'Colour')).getByRole('alert')).toHaveTextContent(
          'This question was handed to the consultant meanwhile. Your typed answer was not saved.',
        ),
      );
      expect(section(card, 'Colour')).toHaveTextContent('Handed to the consultant; waiting for their answer.');
    });

    it('shows no notice for this member’s own save or hand-over', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      fireEvent.click(within(section(card, 'Colour')).getByRole('radio', { name: /Blue/ }));
      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: 'Save answer' }));
      await waitFor(() => expect(section(card, 'Colour')).toHaveTextContent('Saved answer: Blue'));
      fireEvent.click(within(section(card, 'Formats')).getByRole('checkbox', { name: /CSV/ }));
      fireEvent.click(within(section(card, 'Formats')).getByRole('button', { name: /^Hand to consultant:/ }));
      await waitFor(() => expect(section(card, 'Formats')).toHaveTextContent('Handed to the consultant'));
      expect(within(card).queryByRole('alert')).toBeNull();
    });

    it('offers no hand-over on a run that works on repositories', async () => {
      detail = run({
        status: 'awaiting_answer',
        currentTurn: null,
        openQuestion: openQuestion(),
        questions: [openQuestion()],
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      expect(within(section(card, 'Colour')).getByRole('button', { name: 'Save answer' })).toBeInTheDocument();
      expect(within(card).queryByRole('button', { name: /^Hand to consultant:/ })).toBeNull();
    });

    it('says so when the server refuses a hand-over because the run works on repositories', async () => {
      putReply = {
        status: 409,
        code: 'RUN_USES_REPOSITORIES',
        message: 'This run works on repositories; its questions cannot go to a consultant.',
      };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: /^Hand to consultant:/ }));
      expect(await within(section(card, 'Colour')).findByRole('alert')).toHaveTextContent(
        'Not changed: This run works on repositories; its questions cannot go to a consultant.',
      );
    });

    it('says so when a hand-over is refused because the question was saved meanwhile', async () => {
      putReply = {
        status: 409,
        code: 'QUESTION_SLOT_SAVED',
        message: 'This question already has a saved answer; its audience cannot change.',
      };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      fireEvent.click(within(section(card, 'Colour')).getByRole('button', { name: /^Hand to consultant:/ }));
      expect(await within(section(card, 'Colour')).findByRole('alert')).toHaveTextContent(
        'Not changed: This question already has a saved answer; its audience cannot change.',
      );
    });

    it('shows an answered question with the chosen options marked, and no answer form', async () => {
      const answered = {
        ...openQuestion(),
        state: 'answered',
        answers: [{ labels: ['Blue'] }, { labels: ['CSV'], other: 'Parquet' }],
        answeredAt: '2026-10-10T09:05:00.000Z',
        answeredBy: 'u1',
      };
      detail = run({ status: 'running', currentTurn: null, openQuestion: null, questions: [answered] });
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      // Folded: each question's topic and the answer given; the text and options open on request.
      const toggle = await screen.findByRole('button', { name: 'Show the questions and options' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByRole('list', { name: 'Options: Colour' })).toBeNull();
      const conversation = screen.getByRole('region', { name: 'Conversation' });
      expect(conversation).toHaveTextContent('ColourAnswer: Blue');
      expect(conversation).toHaveTextContent('FormatsAnswer: CSV · Other: Parquet');
      fireEvent.click(toggle);
      expect(screen.getByRole('button', { name: 'Hide the questions and options' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );

      const colour = screen.getByRole('list', { name: 'Options: Colour' });
      expect(within(colour).getByText('Blue')).toHaveAttribute('aria-current', 'true');
      expect(within(colour).getByText('Red')).not.toHaveAttribute('aria-current');
      const formats = screen.getByRole('list', { name: 'Options: Formats' });
      expect(within(formats).getByText('Parquet').closest('li')).toHaveAttribute('aria-current', 'true');
      expect(screen.queryByRole('region', { name: 'Question from the agent' })).toBeNull();
    });

    it('marks a typed answer in the closed group, and no answer of options only', async () => {
      const answered = {
        ...openQuestion(),
        state: 'answered',
        answers: [{ labels: ['Blue'] }, { labels: ['CSV'], other: 'Parquet' }],
        answeredAt: '2026-10-10T09:05:00.000Z',
        answeredBy: 'u1',
      };
      detail = run({ status: 'running', currentTurn: null, openQuestion: null, questions: [answered] });
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      fireEvent.click(await screen.findByRole('button', { name: 'Show the questions and options' }));
      const colour = screen.getByRole('list', { name: 'Options: Colour' }).parentElement!;
      const formats = screen.getByRole('list', { name: 'Options: Formats' }).parentElement!;
      expect(within(formats).getByText('Typed answer')).toBeInTheDocument();
      expect(within(colour).queryByText('Typed answer')).toBeNull();
    });

    it('marks a typed answer in a saved slot of the open group, and no saved answer of options only', async () => {
      const withSlots = {
        ...openQuestion(),
        questions: [...openQuestion().questions, { ...openQuestion().questions[1]!, header: 'Encodings' }],
        slots: [
          { labels: [], other: 'Brand green', answeredBy: { userId: 'u2', email: 'c@example.test' }, answeredAt: null },
          { labels: ['CSV'], answeredBy: { userId: 'u1', email: 'm@x.test' }, answeredAt: null },
          null,
        ],
      };
      detail = run({
        workflow: NO_REPOSITORIES,
        status: 'awaiting_answer',
        currentTurn: null,
        openQuestion: withSlots,
        questions: [withSlots],
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });

      expect(section(card, 'Colour')).toHaveTextContent('Saved answer: Other: Brand green');
      expect(within(section(card, 'Colour')).getByText('Typed answer')).toBeInTheDocument();
      expect(section(card, 'Formats')).toHaveTextContent('Saved answer: CSV');
      expect(within(section(card, 'Formats')).queryByText('Typed answer')).toBeNull();
      expect(within(section(card, 'Encodings')).queryByText('Typed answer')).toBeNull();
    });
  });

  describe('consultants of a run', () => {
    const NO_REPOSITORIES = { ...DEFAULT_WORKFLOW, repositories: 'none', delivery: 'none' };
    const consultantsPath = (userId: string) =>
      `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/consultants/${userId}`;

    beforeEach(() => {
      detail = run({ workflow: NO_REPOSITORIES, status: 'done', currentTurn: null, consultants: [] });
      members = [
        { userId: 'c1', email: 'first@example.test', role: 'consultant' },
        { userId: 'c2', email: 'second@example.test', role: 'consultant' },
        { userId: 'm2', email: 'member@example.test', role: 'member' },
      ];
    });

    it('counts the run’s questions asked and open for the team and the consultants, and each consultant’s answers', async () => {
      const slot = (userId: string) => ({ labels: ['Blue'], answeredBy: { userId, email: null }, answeredAt: null });
      const asked = openQuestion().questions;
      detail = run({
        workflow: NO_REPOSITORIES,
        status: 'awaiting_answer',
        currentTurn: null,
        consultants: [{ userId: 'c1', email: 'first@example.test' }],
        questions: [
          { ...openQuestion(), requestId: 'r1', state: 'answered', slots: [slot('m1'), slot('c1')] },
          {
            ...openQuestion(),
            requestId: 'r2',
            questions: [asked[0], { ...asked[1], audience: 'consultant' }],
            slots: [null, null],
          },
        ],
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const table = await screen.findByRole('table', { name: 'Questions of this run by who answers them' });
      const rows = within(table)
        .getAllByRole('row')
        .map((row) => [...row.querySelectorAll('th, td')].map((cell) => cell.textContent));
      expect(rows).toEqual([
        ['Who answers', 'Asked', 'Open', 'Answered'],
        ['Team', '3', '1', '2'],
        ['Consultants', '1', '1', '0'],
        ['first@example.test', '', '', '1'],
      ]);
    });

    it('an admin assigns a consultant from the workspace’s consultants and removes one', async () => {
      workspaceRole = 'admin';
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const block = await screen.findByRole('region', { name: 'Consultants' });
      expect(block).toHaveTextContent('No consultant assigned. Consultants do not see this run.');

      const picker = within(block).getByLabelText('Consultant to assign');
      await within(picker).findByRole('option', { name: 'first@example.test' });
      expect(within(picker).queryByRole('option', { name: 'member@example.test' })).toBeNull();
      fireEvent.change(picker, { target: { value: 'c1' } });
      fireEvent.click(within(block).getByRole('button', { name: 'Assign' }));

      await waitFor(() => expect(puts).toEqual([{ path: consultantsPath('c1'), body: undefined }]));
      expect(await within(block).findByText('first@example.test', { selector: 'li > span' })).toBeInTheDocument();
      // An assigned consultant is no longer offered.
      expect(within(picker).queryByRole('option', { name: 'first@example.test' })).toBeNull();

      fireEvent.click(within(block).getByRole('button', { name: 'Remove first@example.test' }));
      await waitFor(() => expect(deletes).toEqual([consultantsPath('c1')]));
      expect(
        await within(block).findByText('No consultant assigned. Consultants do not see this run.'),
      ).toBeInTheDocument();
    });

    it('clears a refused assignment’s error once a later change works', async () => {
      workspaceRole = 'admin';
      detail = { ...detail, consultants: [{ userId: 'c2', email: 'second@example.test' }] };
      assignRefusal = {
        status: 400,
        code: 'NOT_A_CONSULTANT',
        message: 'Only a member whose role is consultant can be assigned to a run.',
      };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const block = await screen.findByRole('region', { name: 'Consultants' });
      const picker = within(block).getByLabelText('Consultant to assign');
      await within(picker).findByRole('option', { name: 'first@example.test' });
      fireEvent.change(picker, { target: { value: 'c1' } });
      fireEvent.click(within(block).getByRole('button', { name: 'Assign' }));
      expect(await within(block).findByRole('alert')).toHaveTextContent(
        'Only a member whose role is consultant can be assigned to a run.',
      );

      fireEvent.click(within(block).getByRole('button', { name: 'Remove second@example.test' }));
      await waitFor(() => expect(deletes).toEqual([consultantsPath('c2')]));
      await waitFor(() => expect(within(block).queryByRole('alert')).toBeNull());
    });

    it('says so when the workspace’s consultants cannot be loaded, instead of saying there are none', async () => {
      workspaceRole = 'admin';
      membersStatus = 500;
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const block = await screen.findByRole('region', { name: 'Consultants' });

      expect(await within(block).findByRole('alert')).toHaveTextContent(
        "The workspace's consultants could not be loaded.",
      );
      expect(block).not.toHaveTextContent('No other consultant in this workspace');
      expect(within(block).queryByLabelText('Consultant to assign')).toBeNull();
      membersStatus = 200;
      fireEvent.click(within(block).getByRole('button', { name: 'Retry' }));
      expect(await within(block).findByLabelText('Consultant to assign')).toBeInTheDocument();
    });

    it('a member who is not an admin gets the controls, and is told when the workflow’s rule refuses them', async () => {
      assignRefusal = {
        status: 403,
        code: 'WORKFLOW_NOT_ALLOWED',
        message: 'Your workspace access does not allow answering or approving runs of workflow "default"',
      };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const block = await screen.findByRole('region', { name: 'Consultants' });
      const picker = within(block).getByLabelText('Consultant to assign');
      await within(picker).findByRole('option', { name: 'first@example.test' });
      fireEvent.change(picker, { target: { value: 'c1' } });
      fireEvent.click(within(block).getByRole('button', { name: 'Assign' }));

      expect(await within(block).findByRole('alert')).toHaveTextContent('does not allow answering or approving');
    });

    it('shows no consultants block on a run that works on repositories', async () => {
      workspaceRole = 'admin';
      detail = run({ status: 'done', currentTurn: null });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      await screen.findByRole('heading', { name: 'PROJ-7' });
      expect(screen.queryByRole('region', { name: 'Consultants' })).toBeNull();
    });
  });

  describe('a workflow that starts from an input', () => {
    const fromLink = {
      id: 'from-link',
      title: 'From a link',
      repositories: 'none',
      delivery: 'none',
      input: {
        fields: [
          { name: 'link', type: 'url', label: 'Source link', required: true },
          { name: 'comment', type: 'text', label: 'Comment', required: false },
        ],
      },
    };
    const started = {
      issueKey: null,
      workflow: { ...DEFAULT_WORKFLOW, ...fromLink },
      input: { link: 'https://example.com/a', comment: 'First draft' },
    };

    it('asks for the workflow’s fields in place of an issue key, and starts once the required ones are filled', async () => {
      workflows = [listed(fromLink)];
      mount('/w/acme/agent-runs');
      const link = await screen.findByLabelText('Source link');
      expect(screen.queryByLabelText('Jira issue key')).toBeNull();
      const start = screen.getByRole('button', { name: 'Start run' });

      fireEvent.change(screen.getByLabelText('Comment (optional)'), { target: { value: ' ' } });
      expect(start).toBeDisabled();
      fireEvent.change(link, { target: { value: ' https://example.com/a ' } });
      expect(start).toBeEnabled();
      fireEvent.click(start);

      await waitFor(() =>
        expect(posts).toEqual([
          {
            path: '/api/v1/workspaces/ws1/cloud-agent-runs',
            body: { workflow: 'from-link', input: { link: 'https://example.com/a' } },
          },
        ]),
      );
    });

    it('offers a select its options and a longtext several lines, and asks for no title when a field is the title', async () => {
      workflows = [
        listed({
          ...fromLink,
          id: 'release-notes',
          input: {
            fields: [
              { name: 'version', type: 'text', label: 'Version', required: true, title: true },
              { name: 'channel', type: 'select', label: 'Channel', required: true, options: ['stable', 'beta'] },
              { name: 'highlights', type: 'longtext', label: 'Highlights', required: false },
            ],
          },
        }),
      ];
      mount('/w/acme/agent-runs');
      const channel = await screen.findByLabelText('Channel');
      expect(screen.queryByLabelText('Title (optional)')).toBeNull();
      expect(
        within(channel)
          .getAllByRole('option', { hidden: true })
          .map((option) => option.textContent),
      ).toEqual(['Choose', 'stable', 'beta']);
      const start = screen.getByRole('button', { name: 'Start run' });

      fireEvent.change(screen.getByLabelText('Version'), { target: { value: 'Release 4.2' } });
      expect(start).toBeDisabled();
      fireEvent.change(channel, { target: { value: 'beta' } });
      fireEvent.change(screen.getByLabelText('Highlights (optional)'), {
        target: { value: 'Faster exports.\n\n# Fixes' },
      });
      fireEvent.click(start);

      await waitFor(() =>
        expect(posts).toEqual([
          {
            path: '/api/v1/workspaces/ws1/cloud-agent-runs',
            body: {
              workflow: 'release-notes',
              input: { version: 'Release 4.2', channel: 'beta', highlights: 'Faster exports.\n\n# Fixes' },
            },
          },
        ]),
      );
    });

    it('forgets the values typed for one workflow when another is chosen', async () => {
      const withChannel = (id: string, options: string[]) =>
        listed({
          ...fromLink,
          id,
          title: id,
          input: { fields: [{ name: 'channel', type: 'select', label: 'Channel', required: true, options }] },
        });
      workflows = [
        withChannel('release-notes', ['stable', 'beta']),
        withChannel('nightly-notes', ['stable', 'nightly']),
      ];
      mount('/w/acme/agent-runs');
      const workflow = await screen.findByLabelText('Workflow', { selector: '#agent-run-workflow' });
      await within(workflow).findByRole('option', { name: /nightly-notes/ });

      fireEvent.change(workflow, { target: { value: 'release-notes' } });
      fireEvent.change(screen.getByLabelText('Channel'), { target: { value: 'beta' } });
      expect(screen.getByRole('button', { name: 'Start run' })).toBeEnabled();

      // `beta` is not an option of the other workflow's field of the same name.
      fireEvent.change(workflow, { target: { value: 'nightly-notes' } });
      expect(screen.getByLabelText('Channel')).toHaveValue('');
      expect(screen.getByRole('button', { name: 'Start run' })).toBeDisabled();
    });

    it('lists a run that has no issue yet under its workflow, or under its title once it has one', async () => {
      listedRun = started;
      mount('/w/acme/agent-runs');
      const cell = (await screen.findByRole('link', { name: 'From a link' })).closest('td')!;
      expect(cell).not.toHaveTextContent('null');

      cleanup();
      listedTitle = 'Order exports';
      mount('/w/acme/agent-runs');
      expect(await screen.findByRole('link', { name: 'Order exports' })).toBeInTheDocument();
    });

    it('heads the run page with the workflow until the run has a title or an issue, and shows what it started from', async () => {
      detail = run({ ...started, issueUrl: null });
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      expect(await screen.findByRole('heading', { name: 'From a link' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open Source link' })).toHaveAttribute('href', 'https://example.com/a');
      expect(screen.getByText('First draft')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /in Jira/ })).toBeNull();
      expect(document.body).not.toHaveTextContent('null');
    });

    it('keeps the input beside the Jira issue once the agent attached one', async () => {
      detail = run({ ...started, issueKey: 'PROJ-7', issueUrl: 'https://example.atlassian.net/browse/PROJ-7' });
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      expect(await screen.findByRole('heading', { name: 'PROJ-7' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open PROJ-7 in Jira' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open Source link' })).toBeInTheDocument();
    });
  });

  describe('the title of a run', () => {
    it('lists a long title cut to the cell, with the whole title on hover', async () => {
      listedTitle = `Report layout ${'and more '.repeat(25)}`.trim();
      mount('/w/acme/agent-runs');
      const cell = (await screen.findByRole('link', { name: 'PROJ-7' })).closest('td')!;
      const title = within(cell).getByText(listedTitle);
      expect(title).toHaveAttribute('title', listedTitle);
      expect(title).toHaveClass('truncate');
    });

    it('starts a run with a title', async () => {
      mount('/w/acme/agent-runs');
      fireEvent.change(await screen.findByLabelText('Jira issue key'), { target: { value: 'PROJ-9' } });
      fireEvent.change(screen.getByLabelText('Title (optional)'), { target: { value: '  Report layout  ' } });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Start run' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Start run' }));

      await waitFor(() =>
        expect(posts).toEqual([
          {
            path: '/api/v1/workspaces/ws1/cloud-agent-runs',
            body: { workflow: 'default', issueKey: 'PROJ-9', displayTitle: 'Report layout' },
          },
        ]),
      );
    });

    it('heads the run page with its title and the issue key; a member cannot rename it', async () => {
      detail = run({ displayTitle: 'Report layout' });
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      expect(await screen.findByRole('heading', { name: 'Report layout' })).toBeInTheDocument();
      expect(screen.getByText('PROJ-7', { selector: 'span' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Rename' })).toBeNull();
    });

    it('an admin renames the run and clears its title', async () => {
      workspaceRole = 'admin';
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Rename' }));
      await waitFor(() => expect(screen.getByLabelText('Run title')).toHaveFocus());
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus());
      fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
      fireEvent.change(screen.getByLabelText('Run title'), { target: { value: ' Report layout ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save title' }));

      await waitFor(() =>
        expect(puts).toEqual([
          { path: `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/title`, body: { displayTitle: 'Report layout' } },
        ]),
      );
      expect(await screen.findByRole('heading', { name: 'Report layout' })).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus());

      fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
      expect(screen.getByLabelText('Run title')).toHaveValue('Report layout');
      fireEvent.change(screen.getByLabelText('Run title'), { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save title' }));
      await waitFor(() => expect(puts[1]?.body).toEqual({ displayTitle: null }));
      expect(await screen.findByRole('heading', { name: 'PROJ-7' })).toBeInTheDocument();
    });
  });

  describe('scope review', () => {
    beforeEach(() => {
      specs = [spec(1, 'changes_requested', { reviewText: 'Cover billing too.' }), spec(2, 'proposed')];
      detail = run({
        status: 'awaiting_scope_acceptance',
        currentTurn: null,
        seeds: ['legacy-tool'],
        latestSpec: specs[1],
        repositories: [],
        droppedSeeds: [],
      });
    });

    it('shows both proposals and the review between them, with the review actions on the latest only', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const conversation = await screen.findByRole('region', { name: 'Conversation' });

      expect(await within(conversation).findByText('Scope v1')).toBeInTheDocument();
      expect(within(conversation).getByText('Scope v2')).toBeInTheDocument();
      expect(within(conversation).getByText('Changes requested on v1')).toBeInTheDocument();
      expect(within(conversation).getByText('Cover billing too.')).toBeInTheDocument();
      expect(within(conversation).getAllByRole('button', { name: /^Review v\d+$/ })).toHaveLength(1);
      expect(
        within(within(conversation).getByText('Scope v2').closest('li')!).getByRole('button', { name: 'Review v2' }),
      ).toBeInTheDocument();
      // The review itself is in the drawer.
      expect(within(conversation).queryByRole('button', { name: 'Accept scope' })).toBeNull();
    });

    /** The drawer the review is done in, opened from the proposal's card. */
    const openReview = async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Review v2' }));
      return within(await screen.findByRole('dialog', { name: 'Spec' }));
    };

    it('opens the spec in a drawer: repositories with eligibility, dropped seeds and candidates', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Spec: v2 · Proposed' }));

      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      const document = within(drawer).getByRole('article', { name: 'Spec v2' });
      const rows = within(within(document).getByRole('table', { name: 'Repositories' }))
        .getAllByRole('row')
        .map((row) => row.textContent);
      expect(rows[1]).toContain('orders-api');
      expect(rows[1]).toContain('Owns the order records');
      expect(rows[1]).toContain('feat/PROJ-1-exports');
      expect(rows[2]).toMatch(/billing-api.*default branch.*Not eligible/);
      expect(within(document).getByText(/legacy-tool/)).toBeInTheDocument();
      expect(within(document).getByText('Should exports include refunds?')).toBeInTheDocument();
    });

    const SOURCE = { kind: 'issue', ref: 'jira:PROJ-1', localId: 'US-1' };
    const rule = (id: string, statement: string) => ({ id, version: 1, title: `Title of ${id}`, statement });

    it('lists the product rule decisions that accepting makes, each with the rule as it is recorded', async () => {
      const intentReview = {
        authorizingSource: SOURCE,
        decisions: [
          { itemId: 'br-refund-window', action: 'accept', reason: 'Ships as the PRD says.' },
          { itemId: 'br-old-limit', action: 'supersede', replacementItemId: 'br-new-limit', reason: 'Reworded.' },
        ],
        subjects: [
          rule('br-refund-window', 'A refund is allowed for 30 days.'),
          rule('br-old-limit', 'The limit is 5.'),
          {
            ...rule('br-new-limit', 'The limit is 10.'),
            body: ['- Except on weekends.'],
            rationale: 'Asked for by support.',
            payload: { outcome: 'The eleventh is refused.' },
            appliesWhen: [{ text: 'Only for trial accounts' }],
          },
        ],
      };
      specs[1] = spec(2, 'proposed', { intentReview });
      detail = { ...detail, latestSpec: specs[1] };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Review v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });

      expect(within(drawer).getByText('Product rule decisions you make by accepting this')).toBeInTheDocument();
      expect(within(drawer).getByText('issue · jira:PROJ-1 · US-1')).toBeInTheDocument();
      const [accept, replace] = within(within(drawer).getByRole('list', { name: 'Product rule decisions' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent);
      expect(accept).toContain('Accept br-refund-window — the run’s reason: Ships as the PRD says.');
      expect(replace).toContain('Replace br-old-limit with br-new-limit — the run’s reason: Reworded.');
      // The wording the person decides on is the recorded rule's, for the replaced rule and its replacement.
      expect(within(drawer).getByRole('blockquote', { name: 'Rule br-refund-window as recorded' })).toHaveTextContent(
        'Title of br-refund-windowA refund is allowed for 30 days.',
      );
      expect(within(drawer).getByRole('blockquote', { name: 'Rule br-old-limit as recorded' })).toHaveTextContent(
        'The limit is 5.',
      );
      // Accepting approves the whole rule, so its exceptions, conditions and outcome are on the page too.
      const replacement = within(drawer).getByRole('blockquote', { name: 'Rule br-new-limit as recorded' });
      for (const part of [
        'The limit is 10.',
        'Except on weekends.',
        'Asked for by support.',
        'The eleventh is refused.',
        'Only for trial accounts',
      ]) {
        expect(replacement).toHaveTextContent(part);
      }
    });

    it('shows which product rule decisions an acceptance made and which it did not', async () => {
      specs[1] = spec(2, 'accepted', {
        intentReview: {
          authorizingSource: SOURCE,
          decisions: [
            { itemId: 'br-a', action: 'accept', reason: 'Ships.' },
            { itemId: 'br-b', action: 'reject', reason: 'Duplicate.' },
          ],
          // A reader intent is not on for gets the rules without their wording.
          subjects: [{ id: 'br-a', version: 1 }],
        },
        intentReviewResult: {
          decisions: [
            { decisionIndex: 0, itemId: 'br-a', outcome: 'accepted' },
            { decisionIndex: 1, itemId: 'br-b', outcome: 'refused', error: { message: 'the rule changed' } },
          ],
        },
      });
      detail = { ...detail, status: 'running', latestSpec: specs[1] };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Open spec v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });

      const items = within(within(drawer).getByRole('list', { name: 'Product rule decisions' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent);
      expect(items).toEqual([
        'Accept br-a — the run’s reason: Ships. (made)Your access does not include br-a, so its wording is not shown and you cannot accept this proposal.',
        'Reject br-b — the run’s reason: Duplicate. (not made: the rule changed)',
      ]);
    });

    it('never renders a remote image from agent-written markdown', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Review v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });

      expect(drawer.querySelector('img')).toBeNull();
      expect(within(drawer).getByText(/architecture/)).toHaveTextContent('https://images.example.com/diagram.png');
    });

    it('accepts the displayed version', async () => {
      const drawer = await openReview();
      fireEvent.click(drawer.getByRole('button', { name: 'Accept scope' }));

      await waitFor(() =>
        expect(posts).toEqual([
          { path: `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/specs/2/accept`, body: undefined },
        ]),
      );
    });

    it('says so when the displayed version is no longer the latest', async () => {
      reviewAnswer = 'stale';
      const drawer = await openReview();
      fireEvent.click(drawer.getByRole('button', { name: 'Accept scope' }));

      expect(await drawer.findByText(/not the latest proposed version/)).toBeInTheDocument();
    });

    it('requests changes with the reviewer’s text on the displayed version', async () => {
      const drawer = await openReview();
      expect(drawer.getByRole('button', { name: 'Request changes' })).toBeDisabled();
      fireEvent.click(drawer.getByRole('button', { name: 'Add general feedback' }));
      fireEvent.change(drawer.getByLabelText('General feedback'), { target: { value: 'Leave billing out.' } });
      fireEvent.click(drawer.getByRole('button', { name: 'Request changes' }));

      await waitFor(() =>
        expect(posts).toEqual([
          {
            path: `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/specs/2/request-changes`,
            body: { text: 'Leave billing out.' },
          },
        ]),
      );
    });

    it('switches the spec drawer to an earlier version with the reviewer’s feedback', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Spec: v2 · Proposed' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      fireEvent.click(await within(drawer).findByRole('button', { name: 'v1' }));

      const document = await within(drawer).findByRole('article', { name: 'Spec v1' });
      expect(within(document).getByText('Changes requested')).toBeInTheDocument();
      expect(within(document).getByText('Cover billing too.')).toBeInTheDocument();
      // An earlier version is read, not reviewed.
      expect(within(drawer).queryByRole('button', { name: 'Accept scope' })).toBeNull();
      expect(within(drawer).queryByRole('button', { name: /^Comment on/ })).toBeNull();
    });

    it('shows what changed since the proposal before, which is not always the version one lower', async () => {
      const before = [
        '# Exports',
        '',
        'CSV only.',
        '',
        ...Array.from({ length: 12 }, (_, index) => `Step ${index + 1}.`),
        '',
        'No refunds.',
      ].join('\n');
      // v2 was a result document: it took a number and is not among the proposals.
      specs = [
        spec(1, 'changes_requested', { reviewText: 'Add JSON.', markdown: before }),
        spec(3, 'proposed', { markdown: before.replace('CSV only.', 'CSV and JSON.') }),
      ];
      detail = { ...detail, latestSpec: specs[1] };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'See what changed since v1' }));

      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      const changes = await within(drawer).findByRole('region', { name: 'Changes since v1' });
      expect(within(changes).getByText(/^1 added, 1 removed/)).toBeInTheDocument();
      expect(changes.querySelector('del')).toHaveTextContent('- CSV only.');
      expect(changes.querySelector('ins')).toHaveTextContent('+ CSV and JSON.');
      expect(within(changes).getByText('Step 2.')).toBeInTheDocument();
      expect(within(changes).queryByText('Step 12.')).toBeNull();
      fireEvent.click(within(changes).getByRole('button', { name: '… 12 unchanged lines' }));
      expect(within(changes).getByText('Step 12.')).toBeInTheDocument();

      expect(within(drawer).getByRole('button', { name: 'Changes since v1' })).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(within(drawer).getByRole('button', { name: 'v1' }));
      expect(await within(drawer).findByRole('article', { name: 'Spec v1' })).toBeInTheDocument();
      expect(within(drawer).queryByRole('button', { name: /Changes since/ })).toBeNull();
    });

    const DOCUMENT = [
      '# Exports',
      '',
      'Orders are exported as CSV.',
      'One file per day.',
      '',
      '| Column | Source |',
      '| --- | --- |',
      '| total | orders |',
      '',
      'Refunds are left out.',
    ].join('\n');
    const reviewOf = (markdown: string) => {
      specs[1] = spec(2, 'proposed', { markdown });
      detail = { ...detail, latestSpec: specs[1] };
      return openReview();
    };
    type Review = Awaited<ReturnType<typeof openReview>>;
    const bar = (review: Review) => within(review.getByRole('region', { name: 'Scope review' }));
    const comment = (review: Review, lines: string, text: string) => {
      fireEvent.click(review.getByRole('button', { name: `Comment on ${lines}` }));
      const box = review.getByRole('textbox', { name: `Comment on ${lines}` });
      expect(box).toHaveFocus();
      fireEvent.change(box, { target: { value: text } });
      fireEvent.click(review.getByRole('button', { name: 'Save comment' }));
    };

    it('sends the comments on blocks with their lines and quotes, in document order, then the general feedback', async () => {
      const review = await reviewOf(DOCUMENT);
      comment(review, 'lines 6-8', 'Add the currency column.');
      comment(review, 'lines 3-4', 'One file per export, not per day.');
      fireEvent.click(review.getByRole('button', { name: 'Add general feedback' }));
      fireEvent.change(review.getByLabelText('General feedback'), { target: { value: 'Keep it short.' } });
      fireEvent.click(review.getByRole('button', { name: 'Request changes' }));

      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]!.path).toBe(`/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/specs/2/request-changes`);
      expect((posts[0]!.body as { text: string }).text).toBe(
        [
          'On lines 3-4:',
          '',
          '> Orders are exported as CSV.',
          '> One file per day.',
          '',
          'One file per export, not per day.',
          '',
          'On lines 6-8:',
          '',
          '> | Column | Source |',
          '> | --- | --- |',
          '> | total | orders |',
          '',
          'Add the currency column.',
          '',
          'General feedback:',
          '',
          'Keep it short.',
        ].join('\n'),
      );
    });

    it('sends a review of comments alone, and asks before an acceptance leaves them unsent', async () => {
      const review = await reviewOf(DOCUMENT);
      expect(review.getByRole('button', { name: 'Request changes' })).toBeDisabled();

      comment(review, 'line 10', 'Say why.');
      expect(review.getByRole('button', { name: 'Request changes' })).toBeEnabled();

      fireEvent.click(review.getByRole('button', { name: 'Accept scope' }));
      expect(review.getByText('1 comment is not sent to the agent by accepting.')).toBeInTheDocument();
      fireEvent.click(review.getByRole('button', { name: 'Keep reviewing' }));
      expect(posts).toEqual([]);
      expect(review.getByText('Say why.')).toBeInTheDocument();

      fireEvent.click(review.getByRole('button', { name: 'Accept scope' }));
      fireEvent.click(review.getByRole('button', { name: 'Accept without the comments' }));
      await waitFor(() =>
        expect(posts).toEqual([
          { path: `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/specs/2/accept`, body: undefined },
        ]),
      );
    });

    it('says so before sending when the comments with their quotes are longer than a review may be', async () => {
      const review = await reviewOf(DOCUMENT);
      comment(review, 'line 10', 'x'.repeat(20_000));

      expect(review.getByText(/a review holds 20,000/)).toBeInTheDocument();
      expect(review.getByRole('button', { name: 'Request changes' })).toBeDisabled();
    });

    it('holds a comment once it is saved, counts it in the bar, and lets it be edited or removed', async () => {
      const review = await reviewOf(DOCUMENT);
      expect(bar(review).getByRole('status')).toHaveTextContent(/^Accept this version, or say what should change/);

      // Nothing is held until it is saved, and an empty comment cannot be.
      fireEvent.click(review.getByRole('button', { name: 'Comment on line 1' }));
      expect(review.getByRole('button', { name: 'Save comment' })).toBeDisabled();
      fireEvent.change(review.getByRole('textbox', { name: 'Comment on line 1' }), { target: { value: 'Rename.' } });
      fireEvent.click(review.getByRole('button', { name: 'Cancel' }));
      expect(review.getByRole('button', { name: 'Comment on line 1' })).toHaveFocus();
      expect(review.queryByText('Rename.')).toBeNull();

      fireEvent.click(review.getByRole('button', { name: 'Comment on line 1' }));
      fireEvent.change(review.getByRole('textbox', { name: 'Comment on line 1' }), { target: { value: 'Rename.' } });
      fireEvent.keyDown(review.getByRole('textbox', { name: 'Comment on line 1' }), { key: 'Enter', ctrlKey: true });
      expect(review.getByText('Your comment on line 1, not sent yet')).toBeInTheDocument();
      expect(review.getByRole('button', { name: 'Edit the comment on line 1' })).toHaveFocus();
      expect(bar(review).getByRole('status')).toHaveTextContent(/^1 comment to send. “Request changes” sends it/);

      comment(review, 'line 10', 'Say why.');
      expect(bar(review).getByRole('status')).toHaveTextContent(/^2 comments to send/);

      fireEvent.click(review.getByRole('button', { name: 'Edit the comment on line 1' }));
      const box = review.getByRole('textbox', { name: 'Comment on line 1' });
      expect(box).toHaveFocus();
      expect(box).toHaveValue('Rename.');
      fireEvent.change(box, { target: { value: 'Rename to “Order exports”.' } });
      fireEvent.click(review.getByRole('button', { name: 'Save comment' }));
      expect(review.getByText('Rename to “Order exports”.')).toBeInTheDocument();

      // Closing the drawer does not drop what is held.
      fireEvent.click(review.getByRole('button', { name: 'Close' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Review v2' }));
      const reopened = within(await screen.findByRole('dialog', { name: 'Spec' }));
      expect(bar(reopened).getByRole('status')).toHaveTextContent(/^2 comments to send/);

      fireEvent.click(reopened.getByRole('button', { name: 'Remove the comment on line 10' }));
      expect(reopened.getByRole('button', { name: 'Comment on line 10' })).toHaveFocus();
      expect(bar(reopened).getByRole('status')).toHaveTextContent(/^1 comment to send/);
    });

    it('names the person who wrote a version, in the conversation and in the drawer', async () => {
      specs = [spec(1, 'superseded'), spec(2, 'accepted', { authoredBy: 'ana@example.test' })];
      detail = run({ status: 'running', phase: 'implement', latestSpec: specs[1] });
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      expect(await screen.findByText('Scope v2, edited by ana@example.test')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Open spec v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      expect(within(drawer).getByText('v2, edited by ana@example.test')).toBeInTheDocument();
    });

    it('words the default workflow’s proposal, open items, status and acceptance as before', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const conversation = await screen.findByRole('region', { name: 'Conversation' });
      expect(await within(conversation).findAllByText(/1 candidate for the PRD/)).toHaveLength(2);
      // The status badge, and the status strip over the conversation.
      expect(screen.getAllByText('Awaiting scope acceptance')).toHaveLength(2);
      fireEvent.click(screen.getByRole('button', { name: 'Review v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      expect(
        within(drawer).getByRole('heading', { name: 'Candidates for the PRD (open product questions)' }),
      ).toBeInTheDocument();
      expect(within(drawer).getByRole('heading', { name: 'Specification' })).toBeInTheDocument();
      fireEvent.click(within(drawer).getByRole('button', { name: 'Add general feedback' }));
      expect(
        screen.getByPlaceholderText('What should the agent change in the scope or the specification?'),
      ).toBeVisible();

      cleanup();
      specs = [spec(1, 'accepted')];
      detail = run({ status: 'running', phase: 'implement', latestSpec: specs[0] });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      expect(await screen.findByText('Spec v1 accepted')).toBeInTheDocument();
    });

    it('uses the words the run’s workflow chose for its proposal and its open items', async () => {
      const workflow = {
        id: 'doc-review',
        title: 'Document review',
        repositories: 'none',
        delivery: 'none',
        phases: [
          { id: 'review', gate: 'acceptance' },
          { id: 'record', gate: 'none' },
        ],
        labels: { proposal: 'Review', candidates: 'Before the next phase' },
      };
      detail = { ...detail, workflow, phase: 'review' };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const conversation = await screen.findByRole('region', { name: 'Conversation' });

      expect(await within(conversation).findByText('Review v1')).toBeInTheDocument();
      // The card's heading, and the button that opens the review.
      expect(within(conversation).getAllByText('Review v2')).toHaveLength(2);
      expect(within(conversation).getAllByText(/Before the next phase: 1/)).toHaveLength(2);
      expect(screen.getAllByText('Awaiting acceptance')).toHaveLength(2);
      expect(screen.getByRole('button', { name: 'Review: v2 · Proposed' })).toBeInTheDocument();

      fireEvent.click(within(conversation).getByRole('button', { name: 'Review v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Review' });
      const document = within(drawer).getByRole('article', { name: 'Review v2' });
      expect(within(document).getByRole('heading', { name: 'Before the next phase' })).toBeInTheDocument();
      expect(within(document).getByRole('heading', { name: 'Review' })).toBeInTheDocument();
      const review = within(within(drawer).getByRole('region', { name: 'Review v2: accept or request changes' }));
      expect(review.getByRole('button', { name: 'Accept Review' })).toBeEnabled();
      fireEvent.click(review.getByRole('button', { name: 'Add general feedback' }));
      expect(review.getByPlaceholderText('What should the agent change?')).toBeVisible();
      expect(screen.queryByText(/candidate|PRD|Scope v|scope acceptance/)).toBeNull();

      cleanup();
      specs = [spec(1, 'accepted')];
      detail = run({ workflow, status: 'running', phase: 'record', latestSpec: specs[0] });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      expect(await screen.findByText('Review v1 accepted')).toBeInTheDocument();
    });
  });

  describe('a question about a draft', () => {
    const draft = () => spec(2, 'draft', { markdown: '# Plan\n\nTwo ways forward.' });

    it('opens the draft from the open question, read only and never as a proposal', async () => {
      specs = [spec(1, 'changes_requested', { reviewText: 'Cover billing too.' }), draft()];
      const asked = { ...openQuestion(), draftVersion: 2 };
      detail = run({ status: 'awaiting_answer', currentTurn: null, openQuestion: asked, questions: [asked] });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      expect(await screen.findByText('Scope v1')).toBeInTheDocument();
      expect(screen.queryByText('Scope v2')).toBeNull();

      fireEvent.click(within(card).getByRole('button', { name: 'Draft v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      const document = await within(drawer).findByRole('article', { name: 'Spec v2' });
      expect(within(document).getByText('Draft')).toBeInTheDocument();
      expect(within(document).getByText('Two ways forward.')).toBeInTheDocument();
      expect(within(drawer).getByRole('button', { name: 'v2 draft' })).toBeInTheDocument();
      expect(within(drawer).queryByRole('button', { name: 'Accept scope' })).toBeNull();
      expect(within(drawer).queryByRole('button', { name: /^Comment on/ })).toBeNull();
    });

    it('stays beside the answered question while the proposal after it is reviewed against the last proposal', async () => {
      specs = [spec(1, 'changes_requested', { reviewText: 'Cover billing too.' }), draft(), spec(3, 'proposed')];
      const answered = {
        ...openQuestion(),
        state: 'answered',
        answers: [{ labels: ['Blue'] }, { labels: ['CSV'] }],
        answeredAt: '2026-10-10T09:30:00.000Z',
        answeredBy: 'u1',
        draftVersion: 2,
      };
      detail = run({
        status: 'awaiting_scope_acceptance',
        currentTurn: null,
        latestSpec: specs[2],
        questions: [answered],
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      expect(await screen.findByRole('button', { name: 'See what changed since v1' })).toBeInTheDocument();
      expect(screen.queryByText('Scope v2')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Draft v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      expect(await within(drawer).findByRole('article', { name: 'Spec v2' })).toBeInTheDocument();
      expect(within(drawer).queryByRole('button', { name: 'Accept scope' })).toBeNull();

      fireEvent.click(within(drawer).getByRole('button', { name: 'v3' }));
      expect(await within(drawer).findByRole('button', { name: 'Accept scope' })).toBeInTheDocument();
      expect(within(drawer).getByRole('button', { name: 'Changes since v1' })).toBeInTheDocument();
    });

    it('has no link on a question that is about no draft', async () => {
      detail = run({ status: 'awaiting_answer', openQuestion: openQuestion(), questions: [openQuestion()] });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      const card = await screen.findByRole('region', { name: 'Question from the agent' });
      expect(within(card).queryByRole('button', { name: /^Draft v/ })).toBeNull();
    });
  });

  describe('result documents', () => {
    const document = (version: number, title: string, markdown: string) => ({
      version,
      phase: 'report',
      title,
      submittedAt: '2026-10-10T09:30:00.000Z',
      markdown,
    });
    const finished = (overrides: Record<string, unknown> = {}) => {
      specs = [spec(1, 'accepted')];
      return run({
        status: 'done',
        currentTurn: null,
        latestSpec: specs[0],
        // As the server lists them: without their text.
        resultDocuments: resultDocuments.map(({ markdown: _text, images: _images, ...listed }) => listed),
        ...overrides,
      });
    };

    it('opens the newest in a drawer, switches to an earlier one, and offers no review', async () => {
      // Proposals and documents share the run's version numbers, so a document's can skip.
      resultDocuments = [
        document(2, 'First pass', '# Findings\n\nSection 3 is unclear.'),
        document(4, 'Second pass', '# Findings, revised\n\nSection 3 now reads well.'),
      ];
      detail = finished();
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Result: v4' }));

      const drawer = await screen.findByRole('dialog', { name: 'Result' });
      const newest = await within(drawer).findByRole('article', { name: 'Result v4' });
      expect(within(newest).getByRole('heading', { name: 'Second pass' })).toBeInTheDocument();
      expect(within(newest).getByText('Section 3 now reads well.')).toBeInTheDocument();
      expect(
        within(drawer)
          .getAllByRole('button', { name: /^v\d+$/ })
          .map((button) => button.textContent),
      ).toEqual(['v4', 'v2']);
      const download = () => within(drawer).getByTitle('Download this version as markdown');
      expect(download()).toHaveAttribute('download', 'PROJ-7-v4.md');
      expect(decodeURIComponent(download().getAttribute('href')!)).toContain('# Findings, revised');

      fireEvent.click(within(drawer).getByRole('button', { name: 'Changes since v2' }));
      const changes = within(drawer).getByRole('region', { name: 'Changes since v2' });
      expect([...changes.querySelectorAll('del')].map((line) => line.textContent)).toEqual([
        '- # Findings',
        '- Section 3 is unclear.',
      ]);
      expect([...changes.querySelectorAll('ins')].map((line) => line.textContent)).toEqual([
        '+ # Findings, revised',
        '+ Section 3 now reads well.',
      ]);

      fireEvent.click(within(drawer).getByRole('button', { name: 'v2' }));
      const earlier = await within(drawer).findByRole('article', { name: 'Result v2' });
      expect(within(drawer).queryByRole('button', { name: /Changes since/ })).toBeNull();
      expect(within(earlier).getByText('Section 3 is unclear.')).toBeInTheDocument();
      expect(download()).toHaveAttribute('download', 'PROJ-7-v2.md');
      expect(within(drawer).queryByRole('button', { name: /accept|request changes/i })).toBeNull();
      expect(within(drawer).queryByRole('textbox')).toBeNull();
    });

    it('names the card and the drawer with the workflow’s word, and shows no card for a run without a document', async () => {
      resultDocuments = [document(2, 'Layout review', 'Looks right.')];
      detail = finished({ workflow: { ...DEFAULT_WORKFLOW, labels: { result: 'Report' } } });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Report: v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Report' });
      expect(await within(drawer).findByRole('article', { name: 'Report v2' })).toBeInTheDocument();
      // One version: nothing to pick.
      expect(within(drawer).queryByRole('button', { name: 'v2' })).toBeNull();

      cleanup();
      resultDocuments = [];
      detail = finished();
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      expect(await screen.findByRole('button', { name: 'Spec: v1 · Accepted' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^(Result|Report):/ })).toBeNull();
    });

    it('shows an image the document carries, and names every other image as text', async () => {
      const sha256 = 'ab'.repeat(32);
      resultDocuments = [
        {
          ...document(
            2,
            'Login review',
            '![Login page](./evidence/login%20page.png)\n\n![Tracker](https://elsewhere.example/pixel.png)\n\n![Missing](evidence/other.png)',
          ),
          images: [{ path: 'evidence/login page.png', sha256 }],
        },
      ];
      detail = finished();
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Result: v2' }));
      const article = await within(await screen.findByRole('dialog', { name: 'Result' })).findByRole('article', {
        name: 'Result v2',
      });

      expect(within(article).getAllByRole('img')).toHaveLength(1);
      expect(within(article).getByRole('img', { name: 'Login page' })).toHaveAttribute(
        'src',
        `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/result-documents/2/images/${sha256}`,
      );
      expect(within(article).getByText('[image: Tracker] https://elsewhere.example/pixel.png')).toBeInTheDocument();
      expect(within(article).getByText('[image: Missing] evidence/other.png')).toBeInTheDocument();
    });
  });

  describe('a link to a document version', () => {
    const report = (version: number) => ({
      version,
      phase: 'report',
      title: `Pass ${version}`,
      submittedAt: '2026-10-10T09:30:00.000Z',
      markdown: `# Report v${version}`,
    });
    beforeEach(() => {
      specs = [spec(1, 'changes_requested', { reviewText: 'Cover billing too.' }), spec(2, 'proposed')];
      resultDocuments = [report(3), report(4)];
      detail = run({
        status: 'awaiting_scope_acceptance',
        currentTurn: null,
        latestSpec: specs[1],
        resultDocuments: resultDocuments.map(({ markdown: _text, images: _images, ...listed }) => listed),
      });
    });

    it('opens the spec version the URL names, with its own markdown to download, or on the changes', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}?spec=1`);
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      expect(await within(drawer).findByRole('article', { name: 'Spec v1' })).toBeInTheDocument();
      const download = within(drawer).getByTitle('Download this version as markdown');
      expect(download).toHaveAttribute('download', 'PROJ-7-v1.md');
      expect(decodeURIComponent(download.getAttribute('href')!)).toContain('# Spec v1');

      cleanup();
      mount(`/w/acme/agent-runs/${RUN_ID}?spec=2&changes=1`);
      expect(await screen.findByRole('region', { name: 'Changes since v1' })).toBeInTheDocument();
    });

    it('puts the version being shown in the URL, clears it on close, and reopens it on back', async () => {
      const router = mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Review v2' }));
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      expect(router.state.location.search).toEqual({ spec: 2 });

      fireEvent.click(await within(drawer).findByRole('button', { name: 'v1' }));
      expect(await within(drawer).findByRole('article', { name: 'Spec v1' })).toBeInTheDocument();
      expect(router.state.location.search).toEqual({ spec: 1 });

      fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(router.state.location.search).toEqual({});

      router.history.back();
      const reopened = await screen.findByRole('dialog', { name: 'Spec' });
      expect(within(reopened).getByRole('article', { name: 'Spec v1' })).toBeInTheDocument();
    });

    it('opens the result document the URL names, and the rail’s entry on the newest', async () => {
      const router = mount(`/w/acme/agent-runs/${RUN_ID}?result=3`);
      const drawer = await screen.findByRole('dialog', { name: 'Result' });
      expect(await within(drawer).findByRole('article', { name: 'Result v3' })).toBeInTheDocument();

      fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Result: v4' }));
      expect(
        await within(await screen.findByRole('dialog', { name: 'Result' })).findByRole('article', {
          name: 'Result v4',
        }),
      ).toBeInTheDocument();
      expect(router.state.location.search).toEqual({ result: 4 });
    });

    it('shows the default for a version that does not exist, and copies a link to what is shown', async () => {
      const writeText = vi.fn(async (_text: string) => undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      mount(`/w/acme/agent-runs/${RUN_ID}?spec=9`);
      const drawer = await screen.findByRole('dialog', { name: 'Spec' });
      expect(await within(drawer).findByRole('article', { name: 'Spec v2' })).toBeInTheDocument();
      fireEvent.click(within(drawer).getByRole('button', { name: 'Copy link' }));
      expect(await within(drawer).findByRole('button', { name: 'Copied' })).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/w/acme/agent-runs/${RUN_ID}?spec=2`);

      cleanup();
      mount(`/w/acme/agent-runs/${RUN_ID}?result=2`);
      const result = await screen.findByRole('dialog', { name: 'Result' });
      expect(await within(result).findByRole('article', { name: 'Result v4' })).toBeInTheDocument();
      fireEvent.click(within(result).getByRole('button', { name: 'Copy link' }));
      await waitFor(() =>
        expect(writeText).toHaveBeenLastCalledWith(`${window.location.origin}/w/acme/agent-runs/${RUN_ID}?result=4`),
      );
    });
  });

  describe('implementation', () => {
    const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

    it('shows the result with what is not built or tested, what was withheld, the assumptions and the withheld workflow diff', async () => {
      detail = run({
        status: 'delivering',
        phase: 'delivery',
        currentTurn: null,
        openQuestion: null,
        questions: [],
        assumptions: [{ phase: 'implement', text: 'Exports are CSV only' }],
        result: { summary: 'Added the orders export.', repositories: [], notes: '' },
        repositories: [
          {
            key: 'billing-api',
            reason: 'Owns invoices',
            mergeOrder: 0,
            origin: 'proposal',
            eligible: true,
            branchCreated: false,
            touched: false,
            lastPushedHead: null,
            notBuiltOrTested: 'Its tests need Docker compose',
            withheldPaths: ['.env'],
          },
          {
            key: 'orders-api',
            reason: 'Owns orders',
            mergeOrder: 1,
            origin: 'label',
            eligible: true,
            branchCreated: true,
            touched: true,
            lastPushedHead: HEAD,
            notBuiltOrTested: null,
            withheldPaths: ['.github/workflows/ci.yml'],
          },
        ],
      });
      timelineEvents = [
        ...EVENTS,
        {
          seq: 5,
          type: 'run_event',
          payload: { code: 'branch_pushed', text: 'Pushed coredoc/PROJ-7 in orders-api', head: HEAD },
          truncated: false,
          createdAt: '2026-10-10T09:00:00.000Z',
        },
        {
          seq: 6,
          type: 'run_event',
          payload: {
            code: 'workflow_diff_withheld',
            text: 'Workflow changes in orders-api were withheld from the push for a person to apply',
            repository: 'orders-api',
            paths: ['.github/workflows/ci.yml'],
            diff: '+    runs-on: ubuntu-latest',
            note: null,
          },
          truncated: false,
          createdAt: '2026-10-10T09:00:00.000Z',
        },
      ] as typeof EVENTS;
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      const conversation = await screen.findByRole('region', { name: 'Conversation' });
      const result = (await within(conversation).findByText('Result')).closest('li')!;
      expect(within(result).getByText('Added the orders export.')).toBeInTheDocument();
      expect(within(result).getByText(/Exports are CSV only/)).toBeInTheDocument();
      expect(
        within(result)
          .getAllByRole('listitem')
          .map((row) => row.textContent),
      ).toEqual([
        'billing-api: not built or tested in the runner (Its tests need Docker compose)',
        'billing-api: left out of the push: .env',
        'orders-api: left out of the push: .github/workflows/ci.yml',
        'Exports are CSV only',
      ]);

      expect(await within(conversation).findByText(/Workflow changes in orders-api were withheld/)).toBeInTheDocument();
      expect(
        within(conversation).getByText('+    runs-on: ubuntu-latest', { normalizer: (text) => text }),
      ).toBeInTheDocument();
    });
  });

  describe('trace', () => {
    const at = (minute: number) => `2026-10-10T09:${String(minute).padStart(2, '0')}:00.000Z`;
    const event = (seq: number, turnId: string | null, type: string, payload: Record<string, unknown>) => ({
      seq,
      turnId,
      type,
      payload,
      truncated: false,
      createdAt: at(seq),
    });

    beforeEach(() => {
      activity = {
        turns: [
          {
            id: 'turn-1',
            ordinal: 1,
            kind: 'scope',
            state: 'completed',
            outcome: 'no_outcome',
            startedAt: at(1),
            endedAt: at(12),
            durationSeconds: 660,
            spendUsd: 0.4,
            toolCalls: 3,
            failedToolCalls: 1,
          },
          {
            id: 'turn-2',
            ordinal: 2,
            kind: 'scope',
            state: 'claimed',
            outcome: null,
            startedAt: at(13),
            endedAt: null,
            durationSeconds: null,
            spendUsd: null,
            toolCalls: 1,
            failedToolCalls: 0,
          },
        ],
        skills: [{ name: 'coredoc-workflows:coredoc-spec', count: 2 }],
        tools: [
          { name: 'Read', server: null, count: 2 },
          { name: 'Bash', server: null, count: 1 },
          { name: 'search_symbols', server: 'coredoc', count: 1 },
        ],
      };
      timelineEvents = [
        event(1, 'turn-1', 'turn_started', { kind: 'scope', attempt: 1 }),
        event(2, 'turn-1', 'raw', { text: '[init] model=default' }),
        event(3, 'turn-1', 'skill', { name: 'coredoc-workflows:coredoc-spec' }),
        event(4, 'turn-1', 'tool', { name: 'Read', target: 'PRD.md', summary: '42 lines', isError: false }),
        event(5, 'turn-1', 'message', { text: 'The PRD names one service.' }),
        event(6, 'turn-1', 'tool', {
          name: 'Bash',
          target: 'pnpm test',
          summary: '2 failed',
          isError: true,
          errorOutput: 'FAIL orders.test.ts > exports CSV',
        }),
        event(7, 'turn-1', 'tool', {
          name: 'search_symbols',
          server: 'coredoc',
          target: 'order export',
          summary: '6 symbols',
          isError: false,
        }),
        event(8, 'turn-1', 'turn_ended', { outcome: 'no_outcome', spendUsd: 0.4 }),
        event(9, 'turn-2', 'turn_started', { kind: 'scope', attempt: 1 }),
        event(10, 'turn-2', 'skill', { name: 'coredoc-workflows:coredoc-spec' }),
        event(11, 'turn-2', 'tool', { name: 'Read', target: 'src/orders.ts', summary: '10 lines', isError: false }),
      ];
    });

    it('opens every turn’s trace in a drawer: tool rows with results, failures with their output, messages, and the transcript download', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: /^Trace: / }));

      const drawer = await screen.findByRole('dialog', { name: 'Trace' });
      const first = within(drawer).getByRole('list', { name: 'Scope 1 trace' });
      expect(
        within(first)
          .getAllByRole('listitem')
          .map((row) => row.textContent),
      ).toEqual([
        expect.stringContaining('[init] model=default'),
        expect.stringMatching(/Skill.*coredoc-spec/),
        expect.stringMatching(/Read.*PRD\.md.*42 lines/),
        expect.stringContaining('The PRD names one service.'),
        expect.stringMatching(/Bash.*pnpm test.*2 failed.*FAIL orders\.test\.ts > exports CSV/),
        expect.stringMatching(/MCP.*search_symbols order export.*6 symbols/),
      ]);
      expect(within(first).getByText('FAIL orders.test.ts > exports CSV').closest('li')).toHaveAttribute(
        'data-failed',
        'true',
      );
      expect(within(drawer).getByRole('list', { name: 'Scope 2 trace' })).toBeInTheDocument();
      expect(within(drawer).getByRole('link', { name: /Download transcript/ })).toHaveAttribute(
        'href',
        `/api/v1/workspaces/ws1/cloud-agent-runs/${RUN_ID}/transcript?phase=scope`,
      );
    });

    it('opens a turn’s trace from its timeline line, with only that turn expanded', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Trace of turn 2' }));

      const drawer = await screen.findByRole('dialog', { name: 'Trace' });
      expect(within(drawer).getByRole('list', { name: 'Scope 2 trace' }).closest('details')).toHaveAttribute('open');
      expect(within(drawer).getByRole('list', { name: 'Scope 1 trace' }).closest('details')).not.toHaveAttribute(
        'open',
      );
    });

    it('shows a question the turn asked, with the options the person chose', async () => {
      detail = run({
        status: 'running',
        currentTurn: null,
        questions: [
          {
            ...openQuestion(),
            state: 'answered',
            answers: [{ labels: ['Blue'] }, { labels: ['CSV'], other: 'Parquet' }],
            askedAt: at(5),
            answeredAt: at(9),
            answeredBy: 'u1',
            askedInTurnId: 'turn-1',
          },
        ],
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Trace of turn 1' }));

      const first = within(await screen.findByRole('dialog', { name: 'Trace' })).getByRole('list', {
        name: 'Scope 1 trace',
      });
      const rows = within(first)
        .getAllByRole('listitem')
        .map((row) => row.textContent);
      expect(rows.indexOf(rows.find((row) => row?.includes('Colour · Formats'))!)).toBe(4);
      expect(rows[4]).toMatch(/Ask.*Colour · Formats.*answered.*Colour.*Blue.*Formats.*CSV, Other: Parquet/);
    });

    it('says of a round handed to the run in part that it was saved in part, with no answer where none was saved', async () => {
      detail = run({
        status: 'running',
        currentTurn: null,
        questions: [
          {
            ...openQuestion(),
            state: 'answered',
            batch: true,
            answers: [{ labels: ['Blue'] }, { labels: [] }],
            slots: [{ labels: ['Blue'], answeredBy: null, answeredAt: at(8) }, null],
            askedAt: at(5),
            answeredAt: at(9),
            answeredBy: 'u1',
            askedInTurnId: 'turn-1',
          },
        ],
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Trace of turn 1' }));

      const first = within(await screen.findByRole('dialog', { name: 'Trace' })).getByRole('list', {
        name: 'Scope 1 trace',
      });
      const row = within(first)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
        .find((text) => text?.includes('Colour · Formats'));
      expect(row).toMatch(/Ask.*Colour · Formats.*saved in part \d\d:\d\d.*Colour.*Blue.*Formats—$/);
      expect(row).not.toMatch(/Colour · Formats\s*answered/);
    });

    it('counts the skills and tools the agent used', async () => {
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: /^Skills and tools: / }));

      const drawer = await screen.findByRole('dialog', { name: 'Skills and tools' });
      const rows = (name: string) =>
        within(within(drawer).getByRole('list', { name }))
          .getAllByRole('listitem')
          .map((row) => row.textContent);
      expect(rows('Skills')).toEqual(['coredoc-spec2']);
      expect(rows('Tools')).toEqual(['Read2', 'Bash1', 'search_symbols1']);
    });
  });

  describe('product intent and stages', () => {
    const ref = (id: string, title: string | null, authority: string | null, location: string | null) => ({
      id,
      title,
      kind: title ? 'business_rule' : null,
      authority,
      location,
    });

    it('lists the intent the agent read and the candidates it proposed, linking to Intent review', async () => {
      activity = {
        ...NO_ACTIVITY,
        turns: [
          {
            id: 'turn-1',
            ordinal: 1,
            kind: 'implement',
            state: 'completed',
            outcome: 'result_submitted',
            startedAt: '2026-10-10T09:00:00.000Z',
            endedAt: '2026-10-10T09:10:00.000Z',
            durationSeconds: 600,
            spendUsd: 1,
            toolCalls: 4,
            failedToolCalls: 0,
          },
        ],
        intent: {
          read: [
            ref('br-default-table', 'Status output stays human-readable by default', 'accepted', 'CLI · Status'),
            ref('br-gone', null, null, null),
          ],
          proposed: [ref('br-json-opt-in', 'JSON status output is opt-in', 'candidate', 'CLI · Status')],
        },
      };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Product intent: 2 items read' }));

      const drawer = await screen.findByRole('dialog', { name: 'Product intent' });
      expect(
        within(within(drawer).getByRole('list', { name: 'Read by the agent' }))
          .getAllByRole('listitem')
          .map((row) => row.textContent),
      ).toEqual([
        'Status output stays human-readable by defaultCLI · Status',
        'br-goneNo longer in the product intent',
      ]);
      expect(within(drawer).getByRole('list', { name: 'Proposed' }).textContent).toBe(
        'JSON status output is opt-inCLI · StatusWaiting for Intent review',
      );
      const candidate = within(drawer).getByRole('link', { name: 'JSON status output is opt-in' });
      expect(candidate).toHaveAttribute('href', '/w/acme/intent?item=br-json-opt-in');
      expect(candidate).toHaveAttribute('target', '_blank');
      expect(within(drawer).queryByRole('link', { name: 'br-gone' })).toBeNull();
      expect(within(drawer).getByRole('link', { name: 'Open Intent review' })).toHaveAttribute(
        'href',
        `/w/acme/intent?run=${RUN_ID}`,
      );
    });

    it('still offers the candidates of a run whose turns are gone', async () => {
      activity = {
        ...NO_ACTIVITY,
        turns: [],
        intent: {
          read: [],
          proposed: [ref('br-json-opt-in', 'JSON status output is opt-in', 'candidate', 'CLI · Status')],
        },
      };
      mount(`/w/acme/agent-runs/${RUN_ID}`);
      fireEvent.click(await screen.findByRole('button', { name: 'Product intent: 0 items read' }));

      const drawer = await screen.findByRole('dialog', { name: 'Product intent' });
      expect(within(drawer).getByRole('link', { name: 'JSON status output is opt-in' })).toBeInTheDocument();
    });

    it('scrolls the conversation to a stage when it is clicked', async () => {
      const scrolled: string[] = [];
      vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
        scrolled.push(this.id);
      });
      specs = [
        spec(1, 'changes_requested', { reviewText: 'Cover billing too.', reviewedAt: '2026-10-10T09:20:00.000Z' }),
      ];
      detail = run({ status: 'running', latestSpec: specs[0], currentTurn: null });
      timelineEvents = [
        { seq: 1, type: 'status_changed', payload: { to: 'scoping' }, createdAt: '2026-10-10T09:00:00.000Z' },
        {
          seq: 2,
          type: 'status_changed',
          payload: { to: 'awaiting_scope_acceptance' },
          createdAt: '2026-10-10T09:00:00.000Z',
        },
        { seq: 3, type: 'status_changed', payload: { to: 'scoping' }, createdAt: '2026-10-10T09:20:00.000Z' },
      ].map((event) => ({ ...event, truncated: false }));
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      const stages = await screen.findByRole('navigation', { name: 'Stages' });
      fireEvent.click(await within(stages).findByRole('button', { name: /^Review/ }));
      expect(scrolled).toEqual(['run-review-1']);
    });
  });

  describe('delivery', () => {
    const pull = (repository: string, number: number, state = 'open') => ({
      repository,
      number,
      url: `https://github.com/example-org/${repository}/pull/${number}`,
      state,
      draft: state === 'open',
      created: true,
      verifiedAt: '2026-10-10T09:00:00.000Z',
    });

    it('links the verified pull requests in merge order and shows the Jira outcome', async () => {
      detail = run({
        status: 'done',
        phase: 'delivery',
        currentTurn: null,
        openQuestion: null,
        questions: [],
        assumptions: [],
        repositories: [],
        pullRequests: [pull('billing-api', 4), pull('orders-api', 9, 'merged')],
        jiraOutcome: {
          done: { state: 'posted', attempts: 0, nextAttemptAt: null, commentId: '20001' },
          transition: { outcome: 'warning', reason: 'No transition to Done is available for the issue.' },
        },
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      const links = await screen.findAllByRole('link', { name: /^Pull request #/ });
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        'https://github.com/example-org/billing-api/pull/4',
        'https://github.com/example-org/orders-api/pull/9',
      ]);
      expect(links.map((link) => link.textContent)).toEqual([
        expect.stringContaining('#4 · Draft'),
        expect.stringContaining('#9 · Merged'),
      ]);
      const conversation = screen.getByRole('region', { name: 'Conversation' });
      expect(within(conversation).getByText('PR #4, PR #9')).toBeInTheDocument();
      expect(within(conversation).getByText(/Done comment posted on Jira/)).toBeInTheDocument();
      expect(within(conversation).getByText(/No transition to Done is available/)).toBeInTheDocument();
    });

    it('says when the Jira failure comment could not be posted', async () => {
      detail = run({
        status: 'failed',
        failureCode: 'delivery_failed',
        failureReason: 'GitHub refused.',
        phase: 'delivery',
        currentTurn: null,
        openQuestion: null,
        questions: [],
        assumptions: [],
        repositories: [],
        pullRequests: [],
        jiraOutcome: {
          failure: { state: 'not_posted', attempts: 5, nextAttemptAt: null, reason: 'Jira answered 503.' },
        },
      });
      mount(`/w/acme/agent-runs/${RUN_ID}`);

      const conversation = await screen.findByRole('region', { name: 'Conversation' });
      expect(
        within(conversation).getByText(/Failure comment not posted on Jira: Jira answered 503\./),
      ).toBeInTheDocument();
    });
  });
});
