import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRunsPanel } from './AgentRunsPanel';

const SETTINGS_PATH = '/api/v1/workspaces/ws1/cloud-agent-runs/settings';
const STATUSES_PATH = '/api/v1/workspaces/ws1/cloud-agent-runs/settings/jira-statuses';

let settings: Record<string, unknown>;
let writes: { method: string; path: string; body: unknown }[];
let workflows: Record<string, unknown>[];
let members: Record<string, unknown>[];

function runnerToken(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tok1',
    name: 'runner-prod',
    tokenPrefix: 'cdt_ab12cd34',
    createdBy: 'u1',
    createdByEmail: 'admin@x.test',
    createdAt: '2026-10-01T09:00:00.000Z',
    lastSeenAt: null,
    lastAction: null,
    protocolVersion: null,
    versions: null,
    refusal: null,
    refusalDetail: null,
    ...overrides,
  };
}

beforeEach(() => {
  writes = [];
  workflows = [];
  members = [];
  settings = {
    workflowAccess: {},
    workflowResponders: {},
    workflowTriggers: {},
    enabled: false,
    runOwner: null,
    triggerLabel: 'coredoc-agent',
    startedStatus: null,
    doneStatus: null,
    failedStatus: null,
    cancelledStatus: null,
    scopeQuestionsPolicy: 'pause',
    implementQuestionsPolicy: 'pause',
    scopeAcceptancePolicy: 'required',
    maxSpendUsd: 25,
    maxTurnDurationSeconds: 3 * 3600,
    maxActiveSeconds: 24 * 3600,
    waitingLimitSeconds: 7 * 86_400,
    maxStartedRuns: 2,
    maxRepositories: 5,
    autoContinueChecks: [],
    autoContinueOnReview: false,
    maxAutoContinuations: 3,
    model: null,
    keyAlertMode: 'average',
    keyAlertFiveHourPercent: 80,
    keyAlertSevenDayPercent: 80,
    keyAlertRecipients: [],
    slack: { configured: true },
    google: { configured: false, sharedDriveId: null },
    availability: { available: true, reasons: [], repositoryReasons: [], issueReasons: [] },
    trigger: { ready: false, projectKeys: ['ORD'], reasons: [] },
    repositories: [],
    runnerTokens: [],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname: path } = new URL(url, 'http://local.test');
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        writes.push({ method, path, body });
        if (path === SETTINGS_PATH) {
          // The server records the caller as run owner on a takeover.
          settings = { ...settings, ...body, runOwner: { userId: 'u1', email: 'admin@x.test', valid: true } };
          return new Response(JSON.stringify(settings));
        }
        if (method === 'POST') {
          settings = { ...settings, runnerTokens: [runnerToken({ name: body.name })] };
          return new Response(JSON.stringify({ id: 'tok1', name: body.name, token: 'cdt_secret_value' }), {
            status: 201,
          });
        }
        settings = { ...settings, runnerTokens: [] };
        return new Response(JSON.stringify({ revoked: true }));
      }
      if (path === SETTINGS_PATH) return new Response(JSON.stringify(settings));
      if (path === STATUSES_PATH) return new Response(JSON.stringify({ statuses: ['Done', 'In Progress', 'To Do'] }));
      if (path === '/api/v1/workspaces/ws1/cloud-agent-runs/workflows')
        return new Response(JSON.stringify({ workflows }));
      if (path === '/api/v1/workspaces/ws1/members') return new Response(JSON.stringify(members));
      return new Promise<Response>(() => undefined);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function choose(select: string, option: string) {
  await userEvent.selectOptions(await screen.findByRole('combobox', { name: select }), option);
}

function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AgentRunsPanel wsId="ws1" slug="acme" />
    </QueryClientProvider>,
  );
}

describe('AgentRunsPanel', () => {
  it('offers no way to switch agent runs on from the web', async () => {
    mount();
    await screen.findByText(/Agent runs are not enabled for this workspace/);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Take over ownership' })).not.toBeInTheDocument();
  });

  it('an enabled workspace without a run owner lets an admin take ownership', async () => {
    settings = { ...settings, enabled: true };
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Take over ownership' }));

    await waitFor(() =>
      expect(writes).toEqual([{ method: 'PUT', path: SETTINGS_PATH, body: { takeOverOwnership: true } }]),
    );
    expect(await screen.findByText(/Jira-triggered runs act as admin@x.test/)).toBeInTheDocument();
  });

  it('saves whom to alert about the subscription keys, and when', async () => {
    settings = { ...settings, enabled: true, slack: { configured: false } };
    mount();
    expect(await screen.findByText(/Slack is not set up on this server/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Every key' }));
    fireEvent.change(screen.getByLabelText('5-hour limit (%)'), { target: { value: '70' } });
    fireEvent.change(screen.getByLabelText('Weekly limits (%)'), { target: { value: '90' } });
    fireEvent.change(screen.getByLabelText('Send alerts to'), {
      target: { value: '#agent-keys\n\n ops@x.test ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() =>
      expect(writes[0]?.body).toMatchObject({
        keyAlertMode: 'every',
        keyAlertFiveHourPercent: 70,
        keyAlertSevenDayPercent: 90,
        keyAlertRecipients: ['#agent-keys', 'ops@x.test'],
      }),
    );
    expect(screen.getByRole('link', { name: 'Key usage and alerts' })).toHaveAttribute('href', '/w/acme/key-alerts');
  });

  it('mints a runner token shown once, lists it, and revokes it', async () => {
    settings = { ...settings, enabled: true, runOwner: { userId: 'u1', email: 'admin@x.test', valid: true } };
    mount();

    fireEvent.click(await screen.findByRole('button', { name: 'Create runner token' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'runner-prod' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }));

    expect(await screen.findByText('cdt_secret_value')).toBeInTheDocument();
    expect(writes[0]).toEqual({
      method: 'POST',
      path: '/api/v1/workspaces/ws1/tokens',
      body: { name: 'runner-prod', scope: 'agent-runner' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('cdt_secret_value')).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'Revoke runner-prod' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    await waitFor(() =>
      expect(writes.at(-1)).toEqual({ method: 'DELETE', path: '/api/v1/workspaces/ws1/tokens/tok1', body: undefined }),
    );
  });

  it('shows when each runner last reported, with its versions, or why it is refused', async () => {
    settings = {
      ...settings,
      enabled: true,
      runnerTokens: [
        runnerToken({
          lastSeenAt: new Date().toISOString(),
          lastAction: 'heartbeat',
          versions: { runner: '1.1.0', sdk: '0.3.285' },
        }),
        runnerToken({ id: 'tok2', name: 'runner-old', refusal: 'creator_not_admin' }),
        runnerToken({
          id: 'tok3',
          name: 'runner-misconfigured',
          lastSeenAt: new Date().toISOString(),
          lastAction: 'startup_check',
          refusal: 'startup_check_failed',
          refusalDetail: 'The coredoc-workflows plugin did not load',
        }),
      ],
    };
    mount();

    expect(await screen.findByText(/heartbeat just now/)).toBeInTheDocument();
    expect(screen.getByText(/runner 1\.1\.0 · sdk 0\.3\.285/)).toBeInTheDocument();
    expect(screen.getByText(/creator is no longer an admin/)).toBeInTheDocument();
    expect(screen.getByText('runner-misconfigured').closest('tr')!.textContent).toMatch(
      /Start-up check failed: The coredoc-workflows plugin did not load.*just now/,
    );
  });

  it('lists what keeps runs from starting, why the trigger is idle, and each repository’s eligibility', async () => {
    settings = {
      ...settings,
      enabled: true,
      runOwner: { userId: 'u1', email: 'admin@x.test', valid: true },
      availability: {
        available: false,
        reasons: [{ code: 'license_expired', message: 'The Coredoc license has expired.' }],
        repositoryReasons: [{ code: 'github_connector_inactive', message: 'The GitHub connector is paused.' }],
        issueReasons: [{ code: 'jira_connector_inactive', message: 'The Jira connector is paused.' }],
      },
      trigger: {
        ready: false,
        projectKeys: [],
        reasons: [{ code: 'no_project_keys', message: 'The Jira connector has no project keys; nothing is searched.' }],
      },
      repositories: [
        { key: 'orders-api', name: 'orders-api', eligible: true, reason: null },
        { key: null, name: 'legacy-billing', eligible: false, reason: 'repository_key_missing' },
      ],
    };
    mount();

    expect(await screen.findByText('The Coredoc license has expired.')).toBeInTheDocument();
    // Jira is listed apart: it stops only the workflows whose runs need an issue.
    expect(
      screen.getByText(/Workflows whose runs need a Jira issue cannot start/).nextElementSibling,
    ).toHaveTextContent('The Jira connector is paused.');
    // GitHub is listed apart: it stops only the workflows that use repositories.
    expect(screen.getByText(/Workflows that use repositories cannot start/).nextElementSibling).toHaveTextContent(
      'The GitHub connector is paused.',
    );
    expect(screen.getByText(/nothing is searched/)).toBeInTheDocument();
    const rows = within(screen.getByRole('region', { name: 'Repositories' })).getAllByRole('row');
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('Key'),
      expect.stringMatching(/orders-api.*Eligible/),
      expect.stringMatching(/legacy-billing.*push again with a current CLI or desktop/),
    ]);
  });

  it('saves the trigger label, policies, budgets and model in one update', async () => {
    settings = { ...settings, enabled: true, runOwner: { userId: 'u1', email: 'admin@x.test', valid: true } };
    mount();

    fireEvent.change(await screen.findByLabelText('Trigger label'), { target: { value: 'ai-build' } });
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Implement questions' })).getByRole('button', { name: 'Assume' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Automatic' }));
    fireEvent.change(screen.getByLabelText('Spend per run (USD)'), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText('Turn duration (hours)'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Active time per run (hours)'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('Waiting limit (days)'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Started runs at once'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('Repositories per run'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'test-model' } });
    fireEvent.change(screen.getByLabelText('Checks whose failure continues the run'), {
      target: { value: 'test (linux, node22)\n  lint \n\n' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /when a review requests changes/ }));
    fireEvent.change(screen.getByLabelText('Automatic continuations per run'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() =>
      expect(writes).toEqual([
        {
          method: 'PUT',
          path: SETTINGS_PATH,
          body: {
            triggerLabel: 'ai-build',
            startedStatus: null,
            doneStatus: null,
            failedStatus: null,
            cancelledStatus: null,
            scopeQuestionsPolicy: 'pause',
            implementQuestionsPolicy: 'assume',
            scopeAcceptancePolicy: 'automatic',
            maxSpendUsd: 40,
            maxTurnDurationSeconds: 7200,
            maxActiveSeconds: 43_200,
            waitingLimitSeconds: 259_200,
            maxStartedRuns: 4,
            maxRepositories: 3,
            autoContinueChecks: ['test (linux, node22)', 'lint'],
            autoContinueOnReview: true,
            maxAutoContinuations: 2,
            model: 'test-model',
            keyAlertMode: 'average',
            keyAlertFiveHourPercent: 80,
            keyAlertSevenDayPercent: 80,
            keyAlertRecipients: [],
          },
        },
      ]),
    );
  });

  it('limits one workflow to named members and saves the whole access map, other workflows included', async () => {
    const workflow = (id: string, title: string) => ({
      id,
      title,
      repositories: 'write',
      delivery: 'pull-request',
      phases: [{ id: 'run', gate: 'none' }],
      access: { minRole: 'member' },
      startable: true,
      reason: null,
    });
    workflows = [workflow('default', 'Jira issue to pull requests'), workflow('translations', 'Translations')];
    members = [
      { workspaceId: 'ws1', userId: 'u1', email: 'admin@x.test', displayName: null, role: 'admin', pending: false },
      { workspaceId: 'ws1', userId: 'u2', email: 'pm@x.test', displayName: 'Pat', role: 'member', pending: false },
      { workspaceId: 'ws1', userId: 'u3', email: 'new@x.test', displayName: null, role: 'member', pending: true },
    ];
    settings = { ...settings, enabled: true, workflowAccess: { default: { minRole: 'admin' } } };
    mount();

    expect(await screen.findByRole('combobox', { name: 'Access to Jira issue to pull requests' })).toHaveDisplayValue(
      'Admins only',
    );
    await choose('Access to Translations', 'Named members');
    // The server refuses an empty list, so the form does not send one.
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    const people = screen.getByRole('group', { name: 'Members who may start Translations' });
    expect(within(people).queryByLabelText('new@x.test')).toBeNull();
    fireEvent.click(await within(people).findByLabelText('Pat'));
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({
      workflowAccess: { default: { minRole: 'admin' }, translations: { members: ['u2'] } },
    });
  });

  it('an admin sets the status and issue types that start a workflow; no issue type blocks the save', async () => {
    const workflow = (id: string, title: string) => ({
      id,
      title,
      repositories: 'none' as const,
      delivery: 'none' as const,
      tools: { jira: [], google: [] },
      phases: [],
      access: { minRole: 'member' as const },
      startable: true,
      reason: null,
    });
    workflows = [workflow('release-review', 'Release review')];
    settings = { ...settings, enabled: true, runOwner: { userId: 'u1', email: 'admin@x.test', valid: true } };
    mount();

    await choose('Responders of Release review', 'Product members and admins');
    await choose('Status that starts Release review', 'Done');
    const types = screen.getByRole('textbox', { name: 'Issue types that start Release review' });
    expect(types).toHaveValue('Epic');
    fireEvent.change(types, { target: { value: ' ' } });
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    fireEvent.change(types, { target: { value: 'Epic, Story ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({
      workflowTriggers: { 'release-review': { status: 'Done', issueTypes: ['Epic', 'Story'] } },
      workflowResponders: { 'release-review': { roles: ['product'] } },
    });
  });

  it('saving keeps a trigger’s child issues, and the status chosen for the parent goes with them', async () => {
    workflows = [];
    settings = {
      ...settings,
      enabled: true,
      runOwner: { userId: 'u1', email: 'admin@x.test', valid: true },
      workflowTriggers: {
        review: { status: 'Done', issueTypes: ['Epic'], children: { status: 'In Progress', issueTypes: ['Story'] } },
      },
    };
    mount();

    await choose('Status the parent moves to while review (no runner advertises it) reviews part of it', 'To Do');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({
      workflowTriggers: {
        review: {
          status: 'Done',
          issueTypes: ['Epic'],
          children: { status: 'In Progress', issueTypes: ['Story'], parentStatus: 'To Do' },
        },
      },
    });
  });

  it('a saved trigger of a workflow no runner advertises any more stays listed, so an admin can turn it off', async () => {
    workflows = [];
    settings = {
      ...settings,
      enabled: true,
      runOwner: { userId: 'u1', email: 'admin@x.test', valid: true },
      workflowTriggers: { retired: { status: 'Done', issueTypes: ['Epic'] } },
    };
    mount();

    await choose('Status that starts retired (no runner advertises it)', 'Not started by a status');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({ workflowTriggers: {} });
  });

  it('offers the Jira connector’s known statuses for each event and saves the chosen ones', async () => {
    settings = { ...settings, enabled: true, runOwner: { userId: 'u1', email: 'admin@x.test', valid: true } };
    mount();

    const started = await screen.findByRole('combobox', { name: 'Started status' });
    expect(started).toHaveDisplayValue('No change');
    expect(
      within(started)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['No change', 'Done', 'In Progress', 'To Do']);
    await userEvent.selectOptions(started, 'In Progress');
    await choose('Done status', 'Done');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({
      startedStatus: 'In Progress',
      doneStatus: 'Done',
      failedStatus: null,
      cancelledStatus: null,
    });
  });

  it('clearing a status saves no transition for that event, even for a status the connector no longer lists', async () => {
    settings = { ...settings, enabled: true, failedStatus: 'Blocked', cancelledStatus: 'To Do' };
    mount();

    expect(await screen.findByRole('combobox', { name: 'Failed status' })).toHaveDisplayValue('Blocked');
    await choose('Failed status', 'No change');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({ failedStatus: null, cancelledStatus: 'To Do' });
  });
});
