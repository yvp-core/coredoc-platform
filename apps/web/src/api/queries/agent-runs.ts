import { keepPreviousData, type QueryClient, queryOptions } from '@tanstack/react-query';
import { mergeTimeline, pollInterval } from '../../features/agent-runs/agent-run-presentation.js';
import { type RunListSearch, runListQuery } from '../../features/agent-runs/run-list-filters.js';
import type {
  AgentRun,
  AgentRunActivity,
  AgentRunDetail,
  AgentRunEvent,
  AgentRunEventPage,
  AgentRunList,
  AgentRunResultDocument,
  AgentRunSettings,
  AgentRunSettingsUpdate,
  AgentRunSpec,
  AgentRunWorkflow,
  JiraStatusChoices,
  KeyAlertsView,
  QuestionAnswer,
  RunConsultant,
} from '../../features/agent-runs/types.js';
import { request } from '../client.js';

// The desktop telemetry ingest owns `/agent-runs`; cloud agent runs live under their own prefix.
const base = (wsId: string) => `/api/v1/workspaces/${wsId}/cloud-agent-runs`;

export const AGENT_RUN_LIST_LIMIT = 50;

export const agentRunsQueryOptions = (wsId: string, search: RunListSearch = {}) =>
  queryOptions({
    // Under the `list` prefix every change to a run invalidates, whatever the filters.
    queryKey: ['ws', wsId, 'agent-runs', 'list', runListQuery(search, AGENT_RUN_LIST_LIMIT)] as const,
    queryFn: () => request<AgentRunList>(`${base(wsId)}?${runListQuery(search, AGENT_RUN_LIST_LIMIT)}`),
    // The rows of the previous filter stay while the next one loads, instead of a blank list.
    placeholderData: keepPreviousData,
    // Runs move on their own (runners, sweeps), so the list refreshes while open.
    refetchInterval: 10_000,
  });

export const agentRunQueryOptions = (wsId: string, runId: string) =>
  queryOptions({
    queryKey: ['ws', wsId, 'agent-runs', runId] as const,
    queryFn: () => request<AgentRunDetail>(`${base(wsId)}/${runId}`),
    refetchInterval: (query) => pollInterval(query.state.data?.status),
  });

const timelineKey = (wsId: string, runId: string) => ['ws', wsId, 'agent-runs', runId, 'timeline'] as const;

const TIMELINE_PAGE = 500;

/** Each fetch asks only for events after the cached last seq, page by page until caught up. */
export const agentRunTimelineQueryOptions = (
  queryClient: QueryClient,
  wsId: string,
  runId: string,
  status: AgentRun['status'] | undefined,
) =>
  queryOptions({
    queryKey: timelineKey(wsId, runId),
    queryFn: async () => {
      let events = queryClient.getQueryData<AgentRunEvent[]>(timelineKey(wsId, runId)) ?? [];
      for (;;) {
        const after = events.at(-1)?.seq ?? 0;
        const page = await request<AgentRunEventPage>(
          `${base(wsId)}/${runId}/events?after=${after}&limit=${TIMELINE_PAGE}`,
        );
        events = mergeTimeline(events, page.events);
        if (page.events.length < TIMELINE_PAGE || (events.at(-1)?.seq ?? 0) >= page.lastSeq) return events;
      }
    },
    refetchInterval: pollInterval(status),
  });

export const agentRunActivityQueryOptions = (wsId: string, runId: string, status: AgentRun['status'] | undefined) =>
  queryOptions({
    queryKey: ['ws', wsId, 'agent-runs', runId, 'activity'] as const,
    queryFn: () => request<AgentRunActivity>(`${base(wsId)}/${runId}/activity`),
    refetchInterval: pollInterval(status),
  });

/** A plain link: the session cookie authenticates the download, which the browser streams to disk. */
export function agentRunTranscriptUrl(wsId: string, runId: string, phase: string): string {
  return `${base(wsId)}/${runId}/transcript?phase=${encodeURIComponent(phase)}`;
}

export const agentRunWorkflowsQueryOptions = (wsId: string) =>
  queryOptions({
    queryKey: ['ws', wsId, 'agent-runs-workflows'] as const,
    queryFn: async () => (await request<{ workflows: AgentRunWorkflow[] }>(`${base(wsId)}/workflows`)).workflows,
    staleTime: 0,
  });

export function startAgentRun(params: {
  wsId: string;
  workflow: string;
  issueKey?: string;
  input?: Record<string, string>;
  repositoryKeys?: string[];
  notes?: string;
  displayTitle?: string;
}): Promise<AgentRun> {
  const { wsId, ...body } = params;
  return request<AgentRun>(base(wsId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export const agentRunSpecsQueryOptions = (wsId: string, runId: string, latestVersion: number | undefined) =>
  queryOptions({
    // The latest version is in the key, so a new proposal refetches the list.
    queryKey: ['ws', wsId, 'agent-runs', runId, 'specs', latestVersion ?? 0] as const,
    queryFn: async () => (await request<{ versions: AgentRunSpec[] }>(`${base(wsId)}/${runId}/specs`)).versions,
  });

export const agentRunResultDocumentsQueryOptions = (wsId: string, runId: string, latestVersion: number | undefined) =>
  queryOptions({
    // The latest version is in the key, so a new document refetches the list.
    queryKey: ['ws', wsId, 'agent-runs', runId, 'result-documents', latestVersion ?? 0] as const,
    queryFn: async () =>
      (
        await request<{ versions: Array<AgentRunResultDocument & { markdown: string }> }>(
          `${base(wsId)}/${runId}/result-documents`,
        )
      ).versions,
  });

/** A plain address for an `img`: the session cookie authenticates it. */
export function agentRunResultImageUrl(wsId: string, runId: string, version: number, sha256: string): string {
  return `${base(wsId)}/${runId}/result-documents/${version}/images/${sha256}`;
}

/** Accept the version the reviewer saw; anything but the latest proposed one is refused as stale. */
export function acceptAgentRunScope(params: { wsId: string; runId: string; version: number }): Promise<AgentRunDetail> {
  return request<AgentRunDetail>(`${base(params.wsId)}/${params.runId}/specs/${params.version}/accept`, {
    method: 'POST',
  });
}

export function requestAgentRunScopeChanges(params: {
  wsId: string;
  runId: string;
  version: number;
  text: string;
}): Promise<AgentRunDetail> {
  return request<AgentRunDetail>(`${base(params.wsId)}/${params.runId}/specs/${params.version}/request-changes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: params.text }),
  });
}

export function answerAgentRunQuestion(params: {
  wsId: string;
  runId: string;
  requestId: string;
  answers: QuestionAnswer[];
}): Promise<AgentRunDetail> {
  return request<AgentRunDetail>(`${base(params.wsId)}/${params.runId}/questions/${params.requestId}/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers: params.answers }),
  });
}

/** Saves one question's answer of a clarification; `final` says this save is expected to complete it. */
export function saveAgentRunAnswer(params: {
  wsId: string;
  runId: string;
  requestId: string;
  index: number;
  answer: QuestionAnswer;
  final: boolean;
}): Promise<AgentRunDetail> {
  return request<AgentRunDetail>(
    `${base(params.wsId)}/${params.runId}/questions/${params.requestId}/answers/${params.index}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...params.answer, final: params.final }),
    },
  );
}

/** Hands the answers saved so far on an open round of questions to the run, which resumes with them. */
export function saveAgentRunAnswersInPart(params: {
  wsId: string;
  runId: string;
  requestId: string;
}): Promise<AgentRunDetail> {
  return request<AgentRunDetail>(`${base(params.wsId)}/${params.runId}/questions/${params.requestId}/save-in-part`, {
    method: 'POST',
  });
}

/** Hands an unsaved question to the consultant, or takes it back with null. */
export function setAgentRunQuestionAudience(params: {
  wsId: string;
  runId: string;
  requestId: string;
  index: number;
  audience: 'consultant' | null;
}): Promise<AgentRunDetail> {
  return request<AgentRunDetail>(
    `${base(params.wsId)}/${params.runId}/questions/${params.requestId}/audience/${params.index}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audience: params.audience }),
    },
  );
}

/** Sets the name the run is shown under, or clears it with null. Admins and owners only. */
export function renameAgentRun(params: {
  wsId: string;
  runId: string;
  displayTitle: string | null;
}): Promise<AgentRunDetail> {
  return request<AgentRunDetail>(`${base(params.wsId)}/${params.runId}/title`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayTitle: params.displayTitle }),
  });
}

/** Assigns a consultant to a run that works on no repository; assigning twice changes nothing. The workflow's responders only. */
export function assignRunConsultant(params: {
  wsId: string;
  runId: string;
  userId: string;
}): Promise<{ consultants: RunConsultant[] }> {
  return request<{ consultants: RunConsultant[] }>(
    `${base(params.wsId)}/${params.runId}/consultants/${encodeURIComponent(params.userId)}`,
    {
      method: 'PUT',
    },
  );
}

export function unassignRunConsultant(params: {
  wsId: string;
  runId: string;
  userId: string;
}): Promise<{ consultants: RunConsultant[] }> {
  return request<{ consultants: RunConsultant[] }>(
    `${base(params.wsId)}/${params.runId}/consultants/${encodeURIComponent(params.userId)}`,
    {
      method: 'DELETE',
    },
  );
}

export function cancelAgentRun(params: { wsId: string; runId: string }): Promise<AgentRunDetail> {
  return request<AgentRunDetail>(`${base(params.wsId)}/${params.runId}/cancel`, { method: 'POST' });
}

export function continueAgentRun(params: { wsId: string; runId: string; text: string }): Promise<AgentRunDetail> {
  return request<AgentRunDetail>(`${base(params.wsId)}/${params.runId}/continue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: params.text }),
  });
}

export function rerunAgentRun(params: { wsId: string; runId: string }): Promise<AgentRun> {
  return request<AgentRun>(`${base(params.wsId)}/${params.runId}/rerun`, { method: 'POST' });
}

export const agentRunSettingsQueryOptions = (wsId: string) =>
  queryOptions({
    queryKey: ['ws', wsId, 'agent-runs-settings'] as const,
    queryFn: () => request<AgentRunSettings>(`${base(wsId)}/settings`),
    staleTime: 0,
  });

export const keyAlertsQueryOptions = (wsId: string) =>
  queryOptions({
    queryKey: ['ws', wsId, 'key-alerts'] as const,
    queryFn: () => request<KeyAlertsView>(`${base(wsId)}/key-alerts`),
    refetchInterval: 30_000,
  });

export function acceptKeyAlerts(params: { wsId: string; tokenId: string }): Promise<KeyAlertsView> {
  return request<KeyAlertsView>(`${base(params.wsId)}/key-alerts/${params.tokenId}/accept`, { method: 'POST' });
}

export const agentRunJiraStatusesQueryOptions = (wsId: string) =>
  queryOptions({
    queryKey: ['ws', wsId, 'agent-runs-settings', 'jira-statuses'] as const,
    queryFn: () => request<JiraStatusChoices>(`${base(wsId)}/settings/jira-statuses`),
  });

export function updateAgentRunSettings(params: { wsId: string } & AgentRunSettingsUpdate): Promise<AgentRunSettings> {
  const { wsId, ...body } = params;
  return request<AgentRunSettings>(`${base(wsId)}/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
