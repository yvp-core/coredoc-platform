import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';

import { ApiError } from '@/api/client';
import {
  AGENT_RUN_LIST_LIMIT,
  agentRunSettingsQueryOptions,
  agentRunsQueryOptions,
  agentRunWorkflowsQueryOptions,
  startAgentRun,
} from '@/api/queries/agent-runs';
import { meQueryOptions } from '@/api/queries/me';
import { membersQueryOptions } from '@/api/queries/members';
import { EmptyNote } from '@/components/empty-note';
import { PageHead } from '@/components/page-head';
import { QueryBoundary } from '@/components/query-boundary';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardBody, CardHead } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import {
  RUN_STATUSES,
  runName,
  runnerRefusalText,
  statusLabel,
  statusTone,
  waitingForRunnerSince,
} from '@/features/agent-runs/agent-run-presentation';
import { askForRunNotifications } from '@/features/agent-runs/RunNotifications';
import {
  hasRunFilters,
  MAX_RUN_SEARCH_LENGTH,
  type RunListSearch,
  statusList,
  withFilter,
} from '@/features/agent-runs/run-list-filters';
import type { RunStatus } from '@/features/agent-runs/types';
import { Table, Td, Th, Tr } from '@/features/teams/table';
import { canPreviewConsultantView } from '@/lib/roles';
import { formatRelativeTime } from '@/lib/time';

import { findWorkspace } from './workspace';

const ERROR_CLASS = 'text-[13px] text-danger-text';

const TRIGGER_LABELS: Record<string, string> = {
  jira_label: 'Jira label',
  jira_status: 'Jira status',
  manual: 'Manual',
  rerun: 'Re-run',
};

function StartRunCard({ wsId, slug }: { wsId: string; slug: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { issue } = useSearch({ from: '/w/$slug/agent-runs' });
  const [issueKey, setIssueKey] = useState(issue ?? '');
  const [inputValues, setInputValues] = useState<Record<string, string>>({});
  const [repositories, setRepositories] = useState('');
  const [notes, setNotes] = useState('');
  const [title, setTitle] = useState('');
  const workflows = useQuery(agentRunWorkflowsQueryOptions(wsId));
  const [chosen, setChosen] = useState('');
  const startable = (workflows.data ?? []).filter((workflow) => workflow.startable);
  const workflow = startable.find(({ id }) => id === chosen) ?? (startable.length === 1 ? startable[0] : undefined);
  const usesRepositories = workflow?.repositories !== 'none';
  // A workflow with a declared input starts from it; its agent finds or creates the issue.
  const inputFields = workflow?.input?.fields;
  // One of the fields names the run, so the form asks for no separate title.
  const titledByInput = inputFields?.some((field) => field.title) ?? false;
  const input = Object.fromEntries(
    (inputFields ?? [])
      .map(({ name }) => [name, (inputValues[name] ?? '').trim()] as const)
      .filter(([, value]) => value !== ''),
  );
  const ready = inputFields
    ? inputFields.every(({ name, required }) => !required || name in input)
    : issueKey.trim() !== '';
  const mutation = useMutation({
    mutationFn: startAgentRun,
    onSuccess: (run) => {
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', 'list'] });
      void navigate({ to: '/w/$slug/agent-runs/$runId', params: { slug, runId: run.id } });
    },
  });

  return (
    <Card>
      <CardHead title="Start a run" sub="The agent scopes the Jira issue, then waits for your review" />
      <CardBody className="pt-2">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const key = issueKey.trim().toUpperCase();
            const repositoryKeys = repositories
              .split(',')
              .map((value) => value.trim())
              .filter(Boolean);
            const trimmedNotes = notes.trim();
            const trimmedTitle = titledByInput ? '' : title.trim();
            if (ready && workflow) {
              askForRunNotifications();
              mutation.mutate({
                wsId,
                workflow: workflow.id,
                ...(inputFields ? { input } : { issueKey: key }),
                ...(usesRepositories && repositoryKeys.length ? { repositoryKeys } : {}),
                ...(trimmedNotes ? { notes: trimmedNotes } : {}),
                ...(trimmedTitle ? { displayTitle: trimmedTitle } : {}),
              });
            }
          }}
        >
          <div className="flex min-w-[200px] flex-col gap-1.5">
            <Label htmlFor="agent-run-workflow">Workflow</Label>
            <Select
              id="agent-run-workflow"
              value={workflow?.id ?? ''}
              onValueChange={(id) => {
                setChosen(id);
                // Values are kept by field name, and another workflow's field of that name may not take them.
                setInputValues({});
              }}
            >
              <option value="" disabled>
                {workflows.isPending
                  ? 'Loading…'
                  : workflows.data?.length
                    ? 'Choose a workflow'
                    : 'No runner advertises a workflow'}
              </option>
              {(workflows.data ?? []).map((item) => (
                <option key={item.id} value={item.id} disabled={!item.startable}>
                  {item.startable || !item.reason ? item.title : `${item.title} — ${item.reason}`}
                </option>
              ))}
            </Select>
          </div>
          {inputFields ? (
            inputFields.map(({ name, type, label, required, options }) => {
              const id = `agent-run-input-${name}`;
              const value = inputValues[name] ?? '';
              const setValue = (next: string) => setInputValues((values) => ({ ...values, [name]: next }));
              return (
                <div key={name} className={`flex flex-col gap-1.5 ${type === 'longtext' ? 'w-full' : 'min-w-[240px]'}`}>
                  <Label htmlFor={id}>{required ? label : `${label} (optional)`}</Label>
                  {type === 'select' ? (
                    <Select id={id} value={value} onValueChange={setValue}>
                      <option value="" disabled={required}>
                        {required ? 'Choose' : 'None'}
                      </option>
                      {(options ?? []).map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </Select>
                  ) : type === 'longtext' ? (
                    <Textarea
                      id={id}
                      value={value}
                      maxLength={20000}
                      rows={5}
                      onChange={(event) => setValue(event.target.value)}
                    />
                  ) : (
                    <Input
                      id={id}
                      type={type === 'url' ? 'url' : 'text'}
                      value={value}
                      maxLength={type === 'url' ? 2048 : 2000}
                      placeholder={type === 'url' ? 'https://' : undefined}
                      onChange={(event) => setValue(event.target.value)}
                    />
                  )}
                </div>
              );
            })
          ) : (
            <div className="flex min-w-[200px] flex-col gap-1.5">
              <Label htmlFor="agent-run-issue">Jira issue key</Label>
              <Input
                id="agent-run-issue"
                value={issueKey}
                placeholder="PROJ-123"
                onChange={(event) => setIssueKey(event.target.value)}
              />
            </div>
          )}
          {!titledByInput && (
            <div className="flex min-w-[240px] flex-col gap-1.5">
              <Label htmlFor="agent-run-title">Title (optional)</Label>
              <Input
                id="agent-run-title"
                value={title}
                maxLength={255}
                placeholder="Shown instead of the issue key"
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
          )}
          {usesRepositories && (
            <div className="flex min-w-[240px] flex-col gap-1.5">
              <Label htmlFor="agent-run-repositories">Repository keys (optional)</Label>
              <Input
                id="agent-run-repositories"
                value={repositories}
                placeholder="orders-api, billing-api"
                onChange={(event) => setRepositories(event.target.value)}
              />
            </div>
          )}
          <div className="flex w-full flex-col gap-1.5">
            <Label htmlFor="agent-run-notes">Notes for the agent (optional)</Label>
            <Textarea
              id="agent-run-notes"
              value={notes}
              maxLength={4000}
              rows={3}
              placeholder="What the agent should know: a base branch, repositories to leave alone, where the tests are"
              onChange={(event) => setNotes(event.target.value)}
            />
          </div>
          <Button type="submit" disabled={mutation.isPending || !ready || !workflow}>
            {mutation.isPending ? 'Starting…' : 'Start run'}
          </Button>
        </form>
        {workflows.isError && (
          <p className={`mt-2 ${ERROR_CLASS}`}>
            {workflows.error instanceof ApiError ? workflows.error.message : 'Failed to load the workflows'}
          </p>
        )}
        {mutation.error && (
          <p className={`mt-2 ${ERROR_CLASS}`}>
            {mutation.error instanceof ApiError ? mutation.error.message : 'Failed to start the run'}
          </p>
        )}
      </CardBody>
    </Card>
  );
}

function AvailabilityBanner({ wsId }: { wsId: string }) {
  const settings = useQuery(agentRunSettingsQueryOptions(wsId));
  const availability = settings.data?.availability;
  const blocked = [
    { text: 'Runs cannot start right now; queued runs wait until this is fixed:', reasons: availability?.reasons },
    {
      text: 'Workflows that need a Jira issue cannot start right now; their queued runs wait until this is fixed:',
      reasons: availability?.issueReasons,
    },
  ].filter(({ reasons }) => reasons?.length);
  if (blocked.length === 0) return null;
  return (
    <div className="rounded-lg bg-warn-wash px-3 py-2 text-[13px] text-warn-text">
      {blocked.map(({ text, reasons }) => (
        <div key={text}>
          <p>{text}</p>
          <ul className="mt-1 list-disc pl-5">
            {reasons?.map((reason) => (
              <li key={reason.code}>{reason.message}</li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** Informational only: runs queue without a runner. */
function RunnerStatus({ wsId }: { wsId: string }) {
  const settings = useQuery(agentRunSettingsQueryOptions(wsId));
  const tokens = settings.data?.runnerTokens ?? [];
  if (tokens.length === 0) return null;
  return (
    <ul aria-label="Agent runners" className="flex flex-col gap-1 text-[13px] text-ink-3">
      {tokens.map((token) => (
        <li key={token.id}>
          <span className="text-ink-2">{token.name}</span>:{' '}
          {token.refusal ? (
            <span className="text-danger-text">
              {runnerRefusalText(token)}
              {token.refusal === 'startup_check_failed' &&
                token.lastSeenAt &&
                ` (reported ${formatRelativeTime(token.lastSeenAt)})`}
            </span>
          ) : token.lastSeenAt ? (
            `last ${token.lastAction ?? 'seen'} ${formatRelativeTime(token.lastSeenAt)}`
          ) : (
            'never connected'
          )}
        </li>
      ))}
    </ul>
  );
}

const SEARCH_DELAY_MS = 300;

/** Workflows from the runners, statuses from the badge's words, authors from the workspace's members. */
function RunFilters({
  wsId,
  search,
  onChange,
}: {
  wsId: string;
  search: RunListSearch;
  onChange: (next: RunListSearch) => void;
}) {
  const workflows = useQuery(agentRunWorkflowsQueryOptions(wsId));
  const members = useQuery(membersQueryOptions(wsId));
  const [text, setText] = useState(search.q ?? '');
  const statuses = statusList(search.status);
  const set = (change: Omit<RunListSearch, 'offset'>) => onChange(withFilter(search, change));

  // The URL changes from outside too (Clear filters, back and forward): the field follows it.
  useEffect(
    () => setText((current) => ((current.trim() || undefined) === search.q ? current : (search.q ?? ''))),
    [search.q],
  );
  useEffect(() => {
    const q = text.trim() || undefined;
    if (q === search.q) return;
    const timer = setTimeout(() => onChange(withFilter(search, { q })), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text, search, onChange]);

  const authors = (members.data ?? [])
    .filter((member) => member.role !== 'consultant' && !member.pending)
    .sort((a, b) => a.email.localeCompare(b.email));
  const toggleStatus = (status: RunStatus) => {
    const next = statuses.includes(status)
      ? statuses.filter((current) => current !== status)
      : statusList([...statuses, status].join(','));
    set({ status: next.length > 0 ? next.join(',') : undefined });
  };

  return (
    <section aria-label="Filter runs" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-[220px] flex-1 flex-col gap-1.5">
          <Label htmlFor="agent-runs-search">Issue or title</Label>
          <Input
            id="agent-runs-search"
            type="search"
            value={text}
            maxLength={MAX_RUN_SEARCH_LENGTH}
            placeholder="PROJ-123 or words of the title"
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        <div className="flex min-w-[180px] flex-col gap-1.5">
          <Label htmlFor="agent-runs-workflow">Workflow</Label>
          <Select
            id="agent-runs-workflow"
            value={search.workflow ?? ''}
            onValueChange={(value) => set({ workflow: value || undefined })}
          >
            <option value="">Any workflow</option>
            {(workflows.data ?? []).map((workflow) => (
              <option key={workflow.id} value={workflow.id}>
                {workflow.title}
              </option>
            ))}
            {search.workflow && !workflows.data?.some((workflow) => workflow.id === search.workflow) && (
              <option value={search.workflow}>{search.workflow}</option>
            )}
          </Select>
        </div>
        <div className="flex min-w-[200px] flex-col gap-1.5">
          <Label htmlFor="agent-runs-author">Started by</Label>
          <Select
            id="agent-runs-author"
            value={search.author ?? ''}
            onValueChange={(value) => set({ author: value || undefined })}
          >
            <option value="">Anyone</option>
            {authors.map((member) => (
              <option key={member.userId} value={member.userId}>
                {member.email}
              </option>
            ))}
            {search.author && !authors.some((member) => member.userId === search.author) && (
              <option value={search.author}>{search.author}</option>
            )}
          </Select>
        </div>
        {hasRunFilters(search) && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange({})}>
            Clear filters
          </Button>
        )}
      </div>
      {search.epic && (
        <div className="flex items-center gap-1.5 text-[12.5px] text-ink-3">
          Epic
          <button
            type="button"
            aria-label={`Stop filtering by epic ${search.epic}`}
            onClick={() => set({ epic: undefined })}
            className="rounded-full border border-brand bg-brand-wash px-2.5 py-0.5 font-mono text-brand-text"
          >
            {search.epic} ×
          </button>
        </div>
      )}
      <fieldset className="flex flex-wrap items-center gap-1.5">
        <legend className="sr-only">Status</legend>
        <span aria-hidden className="mr-1 text-[12.5px] text-ink-3">
          Status
        </span>
        {RUN_STATUSES.map((status) => {
          const on = statuses.includes(status);
          return (
            <button
              key={status}
              type="button"
              aria-pressed={on}
              onClick={() => toggleStatus(status)}
              className={`rounded-full border px-2.5 py-0.5 text-[12.5px] transition-colors ${
                on ? 'border-brand bg-brand-wash text-brand-text' : 'border-border-soft text-ink-3 hover:bg-surface-2'
              }`}
            >
              {statusLabel(status)}
            </button>
          );
        })}
      </fieldset>
    </section>
  );
}

export function WorkspaceAgentRuns() {
  const { slug } = useParams({ strict: false });
  const { data: me } = useSuspenseQuery(meQueryOptions);
  const workspace = slug ? findWorkspace(me, slug) : undefined;
  const search = useSearch({ from: '/w/$slug/agent-runs' });
  const navigate = useNavigate({ from: '/w/$slug/agent-runs' });
  const setSearch = useCallback((next: RunListSearch) => void navigate({ search: next, replace: true }), [navigate]);
  const runs = useQuery({ ...agentRunsQueryOptions(workspace?.id ?? '', search), enabled: Boolean(workspace) });
  // Unreachable in practice: the parent route redirects an unknown slug.
  if (!workspace || !slug) return null;
  const offset = search.offset ?? 0;
  const page = (next: number) => setSearch({ ...search, offset: next || undefined });

  return (
    <div className="flex flex-col gap-4">
      <PageHead
        title="Agent runs"
        sub="Jira issues taken to draft pull requests by your agent runner"
        right={
          canPreviewConsultantView(workspace.role) && (
            <Link
              to="/consultant/$slug"
              params={{ slug }}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              Consultant view
            </Link>
          )
        }
      />
      <AvailabilityBanner wsId={workspace.id} />
      <RunnerStatus wsId={workspace.id} />
      <StartRunCard wsId={workspace.id} slug={slug} />
      <Card>
        <CardHead title="Runs" sub="Newest first" />
        <CardBody className="flex flex-col gap-3 pt-2">
          <RunFilters wsId={workspace.id} search={search} onChange={setSearch} />
          <QueryBoundary query={runs}>
            {(data) =>
              data.runs.length === 0 ? (
                offset > 0 ? (
                  <EmptyNote>
                    No runs this far back.{' '}
                    <button type="button" className="underline underline-offset-2" onClick={() => page(0)}>
                      Back to the newest runs
                    </button>
                  </EmptyNote>
                ) : hasRunFilters(search) ? (
                  <EmptyNote>
                    No run matches these filters.{' '}
                    <button type="button" className="underline underline-offset-2" onClick={() => setSearch({})}>
                      Clear filters
                    </button>
                  </EmptyNote>
                ) : (
                  <EmptyNote>No agent runs yet.</EmptyNote>
                )
              ) : (
                <>
                  <Table minWidth={640}>
                    <thead>
                      <tr>
                        <Th>Issue</Th>
                        <Th>Workflow</Th>
                        <Th>Status</Th>
                        <Th>Trigger</Th>
                        <Th>Acts as</Th>
                        <Th>Created</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.runs.map((run) => {
                        const waiting = waitingForRunnerSince(run);
                        return (
                          <Tr key={run.id}>
                            <Td className="text-left">
                              <Link
                                to="/w/$slug/agent-runs/$runId"
                                params={{ slug, runId: run.id }}
                                className={`${run.issueKey ? 'font-mono ' : ''}text-ink-1 hover:underline`}
                              >
                                {run.issueKey ?? runName(run)}
                              </Link>
                              {run.issueKey && run.displayTitle && (
                                <span
                                  title={run.displayTitle}
                                  className="ml-2 inline-block max-w-[240px] truncate align-bottom text-[12.5px] text-ink-3"
                                >
                                  {run.displayTitle}
                                </span>
                              )}
                              {run.epicKey && (
                                <button
                                  type="button"
                                  title={`Show the runs of epic ${run.epicKey}`}
                                  onClick={() => setSearch(withFilter(search, { epic: run.epicKey ?? undefined }))}
                                  className="ml-2 rounded-full border border-border-soft px-2 py-0.5 font-mono text-[11.5px] text-ink-3 hover:bg-surface-2"
                                >
                                  {run.epicKey === run.issueKey ? 'epic' : run.epicKey}
                                </button>
                              )}
                            </Td>
                            <Td>{run.workflow.title}</Td>
                            <Td>
                              <span className="inline-flex items-center gap-1.5">
                                <Badge variant={statusTone(run.status, run.failureCode)}>
                                  {statusLabel(run.status, run.phase, run.workflow, run.failureCode)}
                                </Badge>
                                {waiting && <span className="text-[12px] text-ink-4">waiting for a runner</span>}
                              </span>
                            </Td>
                            <Td>{TRIGGER_LABELS[run.trigger] ?? run.trigger}</Td>
                            <Td>{run.runOwner.email ?? run.runOwner.userId}</Td>
                            <Td>{formatRelativeTime(run.createdAt)}</Td>
                          </Tr>
                        );
                      })}
                    </tbody>
                  </Table>
                  {(offset > 0 || data.nextOffset !== null) && (
                    <div className="flex items-center gap-2">
                      <span aria-live="polite" className="flex-1 text-[12.5px] tabular-nums text-ink-3">
                        Runs {offset + 1}–{offset + data.runs.length}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={offset === 0}
                        onClick={() => page(Math.max(0, offset - AGENT_RUN_LIST_LIMIT))}
                      >
                        Newer
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={data.nextOffset === null}
                        onClick={() => data.nextOffset !== null && page(data.nextOffset)}
                      >
                        Older
                      </Button>
                    </div>
                  )}
                </>
              )
            }
          </QueryBoundary>
        </CardBody>
      </Card>
    </div>
  );
}
