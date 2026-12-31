import { QueryClient } from '@tanstack/react-query';
import {
  type RouterHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  redirect,
} from '@tanstack/react-router';
import { lazy } from 'react';
import { meQueryOptions } from './api/queries/me.js';
import { parseRunListSearch } from './features/agent-runs/run-list-filters.js';
import { canOpenConsultantView, isConsultant } from './lib/roles.js';
import { IndexPage, soleWorkspaceSlug } from './routes/index.js';
import { WorkspaceKeyAlerts } from './routes/key-alerts.js';
import { LoginPage } from './routes/login.js';
import { WorkspaceOverview } from './routes/overview.js';
import { WorkspaceRepos } from './routes/repos.js';
import { RootLayout } from './routes/root.js';
import { DefaultRoutePending, RouteErrorCard } from './routes/route-error.js';
import { WorkspaceSettings } from './routes/settings.js';
import { WorkspaceTeams } from './routes/teams.js';
import { WorkspaceShell, findWorkspace } from './routes/workspace.js';

// Analytics and Intent are the two chart/graph-heavy pages — lazy so their
// weight lands in chunks fetched only when opened, never on the critical
// path. The router's defaultPendingComponent covers the chunk fetch.
const WorkspaceAnalytics = lazy(() => import('./routes/analytics.js').then((m) => ({ default: m.WorkspaceAnalytics })));
const WorkspaceIntent = lazy(() => import('./routes/intent.js').then((m) => ({ default: m.WorkspaceIntent })));
// Agent runs render agent-written markdown; lazy keeps the renderer out of the main bundle.
const WorkspaceAgentRuns = lazy(() =>
  import('./routes/agent-runs.js').then((m) => ({ default: m.WorkspaceAgentRuns })),
);
const WorkspaceAgentRun = lazy(() => import('./routes/agent-run.js').then((m) => ({ default: m.WorkspaceAgentRun })));
const ConsultantPage = lazy(() => import('./routes/consultant.js').then((m) => ({ default: m.ConsultantPage })));

interface RouterContext {
  queryClient: QueryClient;
}

// Code-based route tree (no file-based router codegen — YAGNI until the
// route surface justifies it).
const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  validateSearch: (search: Record<string, unknown>): { redirect?: string } => ({
    redirect: typeof search.redirect === 'string' ? search.redirect : undefined,
  }),
  component: LoginPage,
});

// Protected pattern, implemented once per guarded subtree: `beforeLoad`
// awaits the `me` query through the shared queryClient (ensureQueryData is
// cache-first — one fetch per session, not one per navigation) and decides
// where to go. A 401 CAN reach this await, but the api client handles it
// in-flight: refresh-then-retry on success, and on auth failure it starts
// the login redirect and suspends the chain (src/api/client.ts), so this
// beforeLoad never resolves while the page navigates away.
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  beforeLoad: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQueryOptions);
    const slug = soleWorkspaceSlug(me);
    if (slug) {
      throw redirect({ to: '/w/$slug', params: { slug } });
    }
  },
  component: IndexPage,
});

const workspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/w/$slug',
  beforeLoad: async ({ context, params }) => {
    const me = await context.queryClient.ensureQueryData(meQueryOptions);
    const workspace = findWorkspace(me, params.slug);
    if (!workspace) {
      throw redirect({ to: '/' });
    }
    // Every other workspace read is refused to a consultant, so no page under /w/$slug can render for one.
    if (isConsultant(workspace.role)) {
      throw redirect({ to: '/consultant/$slug', params: { slug: params.slug } });
    }
  },
  component: WorkspaceShell,
});

// A sibling of the workspace route, so WorkspaceShell and its workspace reads never mount for a consultant.
const consultantRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/consultant/$slug',
  validateSearch: (search: Record<string, unknown>): { run?: string; offset?: number } => {
    const offset = Number(search.offset);
    return {
      run: typeof search.run === 'string' && search.run !== '' ? search.run : undefined,
      offset: Number.isInteger(offset) && offset > 0 ? offset : undefined,
    };
  },
  beforeLoad: async ({ context, params }) => {
    const me = await context.queryClient.ensureQueryData(meQueryOptions);
    const workspace = findWorkspace(me, params.slug);
    if (!workspace) {
      throw redirect({ to: '/' });
    }
    if (!canOpenConsultantView(workspace.role)) {
      throw redirect({ to: '/w/$slug', params: { slug: params.slug } });
    }
  },
  component: ConsultantPage,
});

const workspaceIndexRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/',
  component: WorkspaceOverview,
});

const workspaceReposRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/repos',
  component: WorkspaceRepos,
});

const workspaceTeamsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/teams',
  component: WorkspaceTeams,
});

const workspaceAnalyticsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/analytics',
  component: WorkspaceAnalytics,
});

const workspaceIntentRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/intent',
  // The tree node and open item live in the URL so a link to them can be shared.
  validateSearch: (
    search: Record<string, unknown>,
  ): { domain?: string; feature?: string; item?: string; run?: string } => {
    const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);
    const domain = text(search.domain);
    // A feature is only addressable under its domain. `run` opens the list on what that agent run proposed.
    return {
      domain,
      feature: domain ? text(search.feature) : undefined,
      item: text(search.item),
      run: text(search.run),
    };
  },
  component: WorkspaceIntent,
});

// Siblings, not nested: the list page renders no <Outlet/>.
const workspaceAgentRunsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/agent-runs',
  // The filters and the page live in the URL so a filtered list can be linked and survives a reload.
  validateSearch: parseRunListSearch,
  component: WorkspaceAgentRuns,
});

const workspaceAgentRunRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/agent-runs/$runId',
  // The open document and its version live in the URL so a link to them can be shared; so does the full-screen view of the open questions.
  validateSearch: (
    search: Record<string, unknown>,
  ): { spec?: number; changes?: boolean; result?: number; focus?: boolean } => {
    const version = (value: unknown) => {
      const number = Number(value);
      return Number.isInteger(number) && number > 0 ? number : undefined;
    };
    const spec = version(search.spec);
    return {
      spec,
      changes: spec !== undefined && (search.changes === true || search.changes === 1) ? true : undefined,
      result: spec === undefined ? version(search.result) : undefined,
      focus: search.focus === true || search.focus === 1 ? true : undefined,
    };
  },
  component: WorkspaceAgentRun,
});

const workspaceKeyAlertsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/key-alerts',
  component: WorkspaceKeyAlerts,
});

const workspaceSettingsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/settings',
  component: WorkspaceSettings,
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  indexRoute,
  workspaceRoute.addChildren([
    workspaceIndexRoute,
    workspaceReposRoute,
    workspaceTeamsRoute,
    workspaceAnalyticsRoute,
    workspaceIntentRoute,
    workspaceAgentRunsRoute,
    workspaceAgentRunRoute,
    workspaceKeyAlertsRoute,
    workspaceSettingsRoute,
  ]),
  consultantRoute,
]);

export function createAppRouter(options: { history?: RouterHistory } = {}) {
  // retry: false — a failed request has already been through the api
  // client's own 401 refresh-then-redirect flow (src/api/client.ts); by the
  // time a query's queryFn rejects, retrying client-side buys nothing but
  // latency.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return createRouter({
    routeTree,
    context: { queryClient },
    // Router-wide defaults: each route resolves its own option ?? the router
    // default independently (a parent route's errorComponent is NOT inherited
    // by children), so setting them once here covers the whole tree.
    defaultErrorComponent: RouteErrorCard,
    defaultPendingComponent: DefaultRoutePending,
    ...(options.history ? { history: options.history } : {}),
  });
}

export const router = createAppRouter();

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
