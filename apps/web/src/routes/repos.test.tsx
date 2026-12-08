import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReposContent } from './repos';

let repos: Record<string, unknown>[];
let posts: { url: string; body: Record<string, unknown> }[];
let refusal: string | null;

function mount(canManage = true) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ReposContent wsId="ws1" canManage={canManage} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  repos = [];
  posts = [];
  refusal = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        posts.push({ url, body });
        if (refusal) return new Response(JSON.stringify({ message: refusal }), { status: 409 });
        const row = {
          id: 'r1',
          repoKey: 'abc123abc123',
          ...body,
          nodeCount: null,
          edgeCount: null,
          lastPushedAt: null,
        };
        repos = [row];
        return new Response(JSON.stringify(row));
      }
      if (url.endsWith('/repos')) return new Response(JSON.stringify(repos));
      return new Response(JSON.stringify({ currentSummaryVersion: null }));
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Connect repository', () => {
  it('connects by git URL under the suggested name, and lists the repository as not parsed', async () => {
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'Connect repository' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Git URL'), 'git@github.com:acme/orders-api.git');
    expect(within(dialog).getByLabelText('Name')).toHaveValue('orders-api');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(posts).toEqual([
      {
        url: '/api/v1/workspaces/ws1/repos',
        body: { repoName: 'orders-api', gitUrl: 'git@github.com:acme/orders-api.git' },
      },
    ]);
    const row = (await screen.findByText('orders-api')).closest('tr') as HTMLElement;
    expect(within(row).getByText('not parsed yet')).toBeInTheDocument();
  });

  it('sends a typed name and key instead of the suggestion', async () => {
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'Connect repository' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Git URL'), 'https://github.com/acme/orders-api');
    await userEvent.clear(within(dialog).getByLabelText('Name'));
    await userEvent.type(within(dialog).getByLabelText('Name'), 'orders');
    await userEvent.type(within(dialog).getByLabelText('Key (optional)'), 'github.com/acme/orders-api');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toEqual({
      repoName: 'orders',
      gitUrl: 'https://github.com/acme/orders-api',
      intentRepoKey: 'github.com/acme/orders-api',
    });
  });

  it("keeps the form open with the server's reason when the connect is refused", async () => {
    refusal = 'A repo named "orders-api" is already connected to this workspace';
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'Connect repository' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Git URL'), 'https://github.com/acme/orders-api');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));

    expect(await within(dialog).findByText(refusal)).toBeInTheDocument();
  });

  it('is not offered to a member who cannot manage the workspace', async () => {
    mount(false);
    await screen.findByText(/A workspace admin can connect a repository/);
    expect(screen.queryByRole('button', { name: 'Connect repository' })).not.toBeInTheDocument();
  });
});
