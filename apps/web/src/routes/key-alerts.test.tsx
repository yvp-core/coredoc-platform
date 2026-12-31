import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyAlertLimit, KeyAlertsView } from '@/features/agent-runs/types';
import { KeyAlertsContent } from './key-alerts';

const BASE = '/api/v1/workspaces/ws1/cloud-agent-runs/key-alerts';
let view: KeyAlertsView;
let posts: string[];
let refusal: string | null;

const limit = (overrides: Partial<KeyAlertLimit> = {}): KeyAlertLimit => ({
  id: 'fiveHour',
  name: '5-hour',
  used: 84.6,
  threshold: 80,
  over: true,
  alerting: true,
  silencedUntil: null,
  acceptedBy: null,
  ...overrides,
});
const key = (label: string) => ({
  label,
  active: false,
  exhaustedUntil: null,
  fiveHour: { utilization: 84.6, resetsAt: null },
  sevenDay: null,
  checkedAt: null,
});

beforeEach(() => {
  posts = [];
  refusal = null;
  view = {
    sending: true,
    mode: 'average',
    runners: [{ tokenId: 'tok1', name: 'runner-prod', keys: [key('alpha')], limits: [limit()], sendError: null }],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname } = new URL(url, 'http://local.test');
      if (init?.method === 'POST') {
        posts.push(pathname);
        if (refusal) return new Response(JSON.stringify({ message: refusal }), { status: 403 });
        const silencedUntil = new Date(Date.now() + 7 * 3_600_000).toISOString();
        view = {
          ...view,
          runners: view.runners.map((runner) => ({
            ...runner,
            limits: [limit({ silencedUntil, acceptedBy: 'ada@x.test' })],
          })),
        };
      }
      return new Response(JSON.stringify(view));
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <KeyAlertsContent wsId="ws1" />
    </QueryClientProvider>,
  );
}

describe('the key usage page', () => {
  it('accepts an alert, then says who did and when the silence ends', async () => {
    mount();
    expect(await screen.findByText('5-hour: 84% used on average, alert at 80%')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Accept and silence for 7 hours' }));

    expect(await screen.findByText(/accepted by ada@x\.test, silence ends in 7 hours/)).toBeInTheDocument();
    expect(posts).toEqual([`${BASE}/tok1/accept`]);
    expect(screen.queryByRole('button', { name: /Accept/ })).not.toBeInTheDocument();
  });

  it('shows the keys with nothing to accept while no alert is raised, and says when alerts are off', async () => {
    view = {
      ...view,
      sending: false,
      mode: 'every',
      runners: [{ ...view.runners[0]!, limits: [limit({ used: 20, over: false, alerting: false })] }],
    };
    mount();
    expect(await screen.findByText('5-hour: every key at 20% or more, alert at 80%')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Keys' })).getByText(/^alpha · standby/)).toBeInTheDocument();
    expect(screen.getByText(/Alerts are off/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Accept/ })).not.toBeInTheDocument();
  });

  it('names a recipient the last alert did not reach, and keeps the button when accepting is refused', async () => {
    view = { ...view, runners: [{ ...view.runners[0]!, sendError: '#agent-keys: Slack refused it (not_in_channel)' }] };
    refusal = 'Not allowed';
    mount();
    expect(await screen.findByText(/did not reach #agent-keys: Slack refused it/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Accept and silence for 7 hours' }));
    expect(await screen.findByText('Not allowed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept and silence for 7 hours' })).toBeEnabled();
  });
});
