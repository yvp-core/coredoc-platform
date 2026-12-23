import { DownloadIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';

import { ApiError } from '@/api/client';
import {
  agentRunActivityQueryOptions,
  agentRunQueryOptions,
  agentRunSpecsQueryOptions,
  agentRunTimelineQueryOptions,
  cancelAgentRun,
  continueAgentRun,
  renameAgentRun,
  rerunAgentRun,
  startAgentRun,
} from '@/api/queries/agent-runs';
import { meQueryOptions } from '@/api/queries/me';
import { PageHead } from '@/components/page-head';
import { QueryBoundary } from '@/components/query-boundary';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  conversationItems,
  isProposal,
  newestSpecVersion,
  openQuestionItemId,
  type RunStage,
  runSpan,
  runStages,
  stageTarget,
} from '@/features/agent-runs/agent-run-page';
import {
  currentTasks,
  isTerminalStatus,
  phaseLabel,
  runName,
  spendText,
  statusLabel,
  statusTone,
  waitingForRunnerSince,
} from '@/features/agent-runs/agent-run-presentation';
import { type ActivityDrawer, RunActivityDrawer } from '@/features/agent-runs/RunActivityDrawers';
import { isBatch } from '@/features/agent-runs/question-counts';
import { downloadQuestionsCsv } from '@/features/agent-runs/questions-csv';
import { RunConsultants } from '@/features/agent-runs/RunConsultants';
import { RunConversation } from '@/features/agent-runs/RunConversation';
import { RunStatusStrip } from '@/features/agent-runs/RunStatusStrip';
import { askForRunNotifications } from '@/features/agent-runs/RunNotifications';
import { ArtifactCards, ChangeCard, EpicCard, StageRail } from '@/features/agent-runs/RunRail';
import type { AgentRun, AgentRunDetail } from '@/features/agent-runs/types';
import { useStickToBottom } from '@/features/agent-runs/use-stick-to-bottom';
import { hasAdminAccess } from '@/lib/roles';

import { findWorkspace, useHideShellChrome } from './workspace';

const TRIGGER_LABELS: Record<string, string> = {
  jira_label: 'Jira label',
  jira_status: 'Jira status',
  manual: 'Manual',
  rerun: 'Re-run',
};

function Field({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className={`flex flex-col gap-0.5${wide ? ' col-span-2' : ''}`}>
      <dt className="text-[11.5px] uppercase tracking-[0.04em] text-ink-4">{label}</dt>
      <dd className="break-words text-[13px] text-ink-2">{children}</dd>
    </div>
  );
}

function RerunAction({ wsId, slug, run }: { wsId: string; slug: string; run: AgentRun }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const mutation = useMutation({
    mutationFn: rerunAgentRun,
    onSuccess: (next) => {
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', 'list'] });
      void navigate({ to: '/w/$slug/agent-runs/$runId', params: { slug, runId: next.id } });
    },
  });
  if (!isTerminalStatus(run.status)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={mutation.isPending}
        onClick={() => {
          askForRunNotifications();
          mutation.mutate({ wsId, runId: run.id });
        }}
      >
        {mutation.isPending ? 'Starting…' : 'Re-run'}
      </Button>
      {mutation.error && (
        <span className="text-[13px] text-danger-text">
          {mutation.error instanceof ApiError ? mutation.error.message : 'Failed to re-run'}
        </span>
      )}
    </div>
  );
}

/** One click starts a run of the workflow a Jira trigger starts, on every story of the plan that is ready for one. */
function StartReadyStories({ wsId, run }: { wsId: string; run: AgentRunDetail }) {
  const queryClient = useQueryClient();
  const ready = (run.epic?.stories ?? []).filter((story) => story.ready).map(({ key }) => key);
  const mutation = useMutation({
    mutationFn: async (keys: string[]) => {
      const results = await Promise.allSettled(
        keys.map((issueKey) => startAgentRun({ wsId, workflow: 'default', issueKey })),
      );
      const refused = results.flatMap((result, index) =>
        result.status === 'rejected'
          ? [`${keys[index]}: ${result.reason instanceof ApiError ? result.reason.message : 'failed to start'}`]
          : [],
      );
      if (refused.length) throw new Error(refused.join(' '));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', run.id] });
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', 'list'] });
    },
  });
  if (ready.length === 0 && !mutation.error) return null;
  return (
    <div className="mt-2 flex flex-col gap-1">
      {ready.length > 0 && (
        <Button
          size="sm"
          variant="outline"
          disabled={mutation.isPending}
          onClick={() => {
            askForRunNotifications();
            mutation.mutate(ready);
          }}
        >
          {mutation.isPending ? 'Starting…' : `Start ready stories (${ready.length})`}
        </Button>
      )}
      <span className="text-[12px] text-ink-3">{ready.join(', ')}</span>
      {mutation.error && <span className="text-[12px] text-danger-text">{mutation.error.message}</span>}
    </div>
  );
}

function ContinueForm({ wsId, run, hidden }: { wsId: string; run: AgentRun; hidden: boolean }) {
  const queryClient = useQueryClient();
  const textId = useId();
  const [text, setText] = useState('');
  const mutation = useMutation({
    mutationFn: continueAgentRun,
    onSuccess: () => {
      setText('');
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', run.id] });
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', 'list'] });
    },
  });
  if (run.status !== 'failed' && run.status !== 'done') return null;
  const done = run.status === 'done';
  return (
    <form
      aria-label="Continue the run"
      hidden={hidden}
      className="flex flex-col gap-2 rounded-xl border border-border-soft p-3"
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate({ wsId, runId: run.id, text: text.trim() });
      }}
    >
      <label htmlFor={textId} className="text-[12.5px] text-ink-3">
        {done ? 'Review feedback for the agent' : 'Message for the agent (optional)'}
      </label>
      <Textarea
        id={textId}
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={
          !done
            ? 'Leave empty to continue where it stopped.'
            : run.workflow.delivery === 'none'
              ? 'What should change in the result?'
              : 'What should change in the pull requests? "Read the PR comments and fix them" works too.'
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={mutation.isPending || (done && !text.trim())}>
          {mutation.isPending ? 'Continuing…' : 'Continue'}
        </Button>
        {mutation.error && (
          <span className="text-[13px] text-danger-text">
            {mutation.error instanceof ApiError ? mutation.error.message : 'Failed to continue'}
          </span>
        )}
      </div>
    </form>
  );
}

/** Admins and owners name the run; an empty title clears it and the issue key shows again. */
function RenameAction({ wsId, run }: { wsId: string; run: AgentRunDetail }) {
  const queryClient = useQueryClient();
  const titleId = useId();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const opener = useRef<HTMLButtonElement>(null);
  // Focus follows the swap: into the field on open, back to Rename when the form closes.
  const wasEditing = useRef(false);
  useEffect(() => {
    // The shared Input forwards no ref under React 18, so the field is found by its id.
    if (editing) document.getElementById(titleId)?.focus();
    else if (wasEditing.current) opener.current?.focus();
    wasEditing.current = editing;
  }, [editing, titleId]);
  const mutation = useMutation({
    mutationFn: renameAgentRun,
    onSuccess: (data) => {
      setEditing(false);
      queryClient.setQueryData(['ws', wsId, 'agent-runs', run.id], data);
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', 'list'] });
      // The consultant page shows the run under this name.
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'consultant-runs'] });
    },
  });
  if (!editing) {
    return (
      <Button
        ref={opener}
        size="sm"
        variant="outline"
        onClick={() => {
          setTitle(run.displayTitle ?? '');
          mutation.reset();
          setEditing(true);
        }}
      >
        Rename
      </Button>
    );
  }
  return (
    <form
      aria-label="Rename the run"
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = title.trim();
        mutation.mutate({ wsId, runId: run.id, displayTitle: trimmed || null });
      }}
    >
      <label htmlFor={titleId} className="sr-only">
        Run title
      </label>
      <Input
        id={titleId}
        value={title}
        maxLength={255}
        placeholder={run.issueKey ?? run.workflow.title}
        className="w-[220px]"
        onChange={(event) => setTitle(event.target.value)}
      />
      <Button type="submit" size="sm" disabled={mutation.isPending}>
        {mutation.isPending ? 'Saving…' : 'Save title'}
      </Button>
      <Button type="button" size="sm" variant="ghost" disabled={mutation.isPending} onClick={() => setEditing(false)}>
        Cancel
      </Button>
      {mutation.error && (
        <span role="alert" className="text-[13px] text-danger-text">
          {mutation.error instanceof ApiError ? mutation.error.message : 'Failed to rename'}
        </span>
      )}
    </form>
  );
}

/** Only for a run that asked a round of questions as one request: every question asked in the run, with its answer. */
function DownloadQuestionsAction({ run }: { run: AgentRunDetail }) {
  const questions = run.questions ?? [];
  if (!questions.some(isBatch)) return null;
  return (
    <Button size="sm" variant="outline" onClick={() => downloadQuestionsCsv(run, questions)}>
      <DownloadIcon aria-hidden="true" />
      Download questions and answers
    </Button>
  );
}

/** Any member can cancel; a runner working on the run stops at its next heartbeat. */
function CancelAction({ wsId, run }: { wsId: string; run: AgentRun }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const mutation = useMutation({
    mutationFn: cancelAgentRun,
    onSuccess: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', run.id] });
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', 'list'] });
    },
  });
  if (isTerminalStatus(run.status)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {confirming ? (
        <>
          <span className="text-[13px] text-ink-2">Cancel this run? Work already pushed stays on its branches.</span>
          <Button
            size="sm"
            variant="destructive"
            disabled={mutation.isPending}
            onClick={() => mutation.mutate({ wsId, runId: run.id })}
          >
            {mutation.isPending ? 'Cancelling…' : 'Confirm cancel'}
          </Button>
          <Button size="sm" variant="ghost" disabled={mutation.isPending} onClick={() => setConfirming(false)}>
            Keep running
          </Button>
        </>
      ) : (
        <Button size="sm" variant="outline" onClick={() => setConfirming(true)}>
          Cancel run
        </Button>
      )}
      {mutation.error && (
        <span className="text-[13px] text-danger-text">
          {mutation.error instanceof ApiError ? mutation.error.message : 'Failed to cancel'}
        </span>
      )}
    </div>
  );
}

function RunDetails({ run }: { run: AgentRunDetail }) {
  return (
    <dl
      aria-label="Run details"
      className="grid grid-cols-2 gap-3 rounded-xl border border-border bg-surface px-3 py-3 shadow-card"
    >
      <Field label="Workflow" wide>
        {run.workflow.title}
      </Field>
      <Field label="Acts as">{run.runOwner.email ?? run.runOwner.userId}</Field>
      <Field label="Trigger">{TRIGGER_LABELS[run.trigger] ?? run.trigger}</Field>
      <Field label="Scope questions">{run.scopeQuestionsPolicy}</Field>
      <Field label="Implement questions">{run.implementQuestionsPolicy}</Field>
      <Field label="Scope acceptance">{run.scopeAcceptancePolicy}</Field>
      <Field label="Model">{run.model ?? 'Claude Code default'}</Field>
      {run.workflow.repositories !== 'none' && (
        <Field label="Branch">
          <span className="break-all font-mono text-[12px]">{run.branch}</span>
        </Field>
      )}
      {run.seeds.length > 0 && (
        <Field label="Seed repositories">
          <span className="font-mono text-[12px]">{run.seeds.join(', ')}</span>
        </Field>
      )}
      {run.notes && (
        <Field label="Notes for the agent" wide>
          <span className="whitespace-pre-wrap">{run.notes}</span>
        </Field>
      )}
    </dl>
  );
}

function RunPage({
  wsId,
  slug,
  run,
  canManage,
}: {
  wsId: string;
  slug: string;
  run: AgentRunDetail;
  canManage: boolean;
}) {
  const queryClient = useQueryClient();
  const timeline = useQuery(agentRunTimelineQueryOptions(queryClient, wsId, run.id, run.status));
  const activity = useQuery(agentRunActivityQueryOptions(wsId, run.id, run.status));
  const specs = useQuery(agentRunSpecsQueryOptions(wsId, run.id, newestSpecVersion(run)));
  const proposals = (specs.data ?? []).filter(isProposal);
  // A document drawer and its version are in the URL, so they have a link; the other drawers are kept here.
  const search = useSearch({ from: '/w/$slug/agent-runs/$runId' });
  const navigate = useNavigate({ from: '/w/$slug/agent-runs/$runId' });
  const [panel, setPanel] = useState<ActivityDrawer>(null);
  const drawer: ActivityDrawer =
    search.spec !== undefined
      ? { kind: 'spec', version: search.spec, changes: search.changes }
      : search.result !== undefined
        ? { kind: 'result', version: search.result }
        : panel;
  const setDrawer = (next: ActivityDrawer) => {
    const spec = next?.kind === 'spec' ? (next.version ?? run.latestSpec?.version) : undefined;
    const result = next?.kind === 'result' ? (next.version ?? run.resultDocuments?.at(-1)?.version) : undefined;
    const linked = spec !== undefined || result !== undefined;
    setPanel(linked ? null : next);
    if (linked || drawer !== panel)
      void navigate({
        search: (prev) => ({
          focus: prev.focus,
          spec,
          changes: (next?.kind === 'spec' && next.changes) || undefined,
          result,
        }),
      });
  };
  // Full screen is a view of this page, not another page: what is typed in a question stays as it is.
  // Replacing the entry keeps Back for leaving the page, not for undoing the toggle.
  const focus = search.focus === true;
  const setFocus = (on: boolean) =>
    void navigate({ search: (prev) => ({ ...prev, focus: on || undefined }), replace: true });
  useHideShellChrome(focus);
  const drawerOpen = drawer !== null;
  useEffect(() => {
    if (!focus || drawerOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      // Escape in a field belongs to the field: it cancels a composition or closes a suggestion list.
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select')))
        return;
      void navigate({ search: (prev) => ({ ...prev, focus: undefined }), replace: true });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [focus, drawerOpen, navigate]);
  const { refetch } = timeline;
  const shownStatus = useRef(run.status);
  // Polling stops when the run ends; the events written as it ended are read once more.
  useEffect(() => {
    if (shownStatus.current !== run.status && isTerminalStatus(run.status)) void refetch();
    shownStatus.current = run.status;
  }, [run.status, refetch]);

  // The workspace shell's <main> is what scrolls. A question waiting for an answer is where the page opens.
  const openItemId = openQuestionItemId(run);
  const page = useStickToBottom<HTMLDivElement>(
    true,
    (node) => node.closest('main'),
    openItemId && `run-${openItemId}`,
  );
  // Entering or leaving full screen changes what is above the open question; keep it in view.
  const shownFocus = useRef(focus);
  useEffect(() => {
    if (shownFocus.current === focus) return;
    shownFocus.current = focus;
    if (openItemId) document.getElementById(`run-${openItemId}`)?.scrollIntoView?.({ block: 'start' });
  }, [focus, openItemId]);

  const now = new Date();
  const events = timeline.data ?? [];
  const turns = activity.data?.turns ?? [];
  const stages = runStages(run, events, now);
  const items = conversationItems(run, proposals, turns, events);
  const jump = (stage: RunStage) => {
    const target = stageTarget(stage, items);
    if (target) document.getElementById(`run-${target}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  };

  return (
    <>
      <PageHead
        hidden={focus}
        title={runName(run)}
        sub={
          <>
            {run.displayTitle && run.issueKey && <span className="font-mono">{run.issueKey}</span>}
            <Badge variant={statusTone(run.status, run.failureCode)}>
              {statusLabel(run.status, run.phase, run.workflow, run.failureCode)}
            </Badge>
            <Badge variant="neutral">{phaseLabel(run.phase)}</Badge>
            <span className="tabular-nums">{spendText(run.spend)}</span>
            {run.previousRunId && (
              <Link
                to="/w/$slug/agent-runs/$runId"
                params={{ slug, runId: run.previousRunId }}
                className="hover:underline"
              >
                Previous run
              </Link>
            )}
            <Link to="/w/$slug/agent-runs" params={{ slug }} className="hover:underline">
              All agent runs
            </Link>
          </>
        }
        right={
          <>
            {canManage && <RenameAction wsId={wsId} run={run} />}
            <DownloadQuestionsAction run={run} />
            <CancelAction wsId={wsId} run={run} />
            <RerunAction wsId={wsId} slug={slug} run={run} />
          </>
        }
      />
      <div
        ref={page}
        className={
          focus ? 'mx-auto w-full max-w-[1100px]' : 'grid items-start gap-5 md:grid-cols-[260px_minmax(0,1fr)]'
        }
      >
        <aside hidden={focus} className="flex flex-col gap-3 md:sticky md:top-3">
          <StageRail
            stages={stages}
            span={runSpan(run, stages, now)}
            running={!isTerminalStatus(run.status)}
            onJump={jump}
          />
          <ArtifactCards run={run} specs={proposals} activity={activity.data} onOpen={setDrawer} />
          <ChangeCard slug={slug} run={run} />
          <EpicCard slug={slug} run={run}>
            <StartReadyStories wsId={wsId} run={run} />
          </EpicCard>
          {run.workflow.repositories === 'none' && <RunConsultants wsId={wsId} run={run} />}
          <RunDetails run={run} />
        </aside>
        <div className="flex min-w-0 flex-col gap-3">
          <RunStatusStrip run={run} focus={focus} onFocus={setFocus} />
          <RunConversation
            wsId={wsId}
            run={run}
            items={items}
            tasks={isTerminalStatus(run.status) ? [] : currentTasks(events)}
            waitingSince={waitingForRunnerSince(run)}
            now={now}
            focus={focus}
            onOpen={setDrawer}
          />
          <ContinueForm wsId={wsId} run={run} hidden={focus} />
        </div>
      </div>
      <RunActivityDrawer
        wsId={wsId}
        slug={slug}
        run={run}
        drawer={drawer}
        onOpen={setDrawer}
        onClose={() => setDrawer(null)}
      />
    </>
  );
}

export function WorkspaceAgentRun() {
  const { slug, runId } = useParams({ from: '/w/$slug/agent-runs/$runId' });
  const { data: me } = useSuspenseQuery(meQueryOptions);
  const workspace = findWorkspace(me, slug);
  const run = useQuery({ ...agentRunQueryOptions(workspace?.id ?? '', runId), enabled: Boolean(workspace) });
  if (!workspace) return null;

  return (
    <div className="flex flex-col gap-4">
      <QueryBoundary query={run}>
        {(data) => <RunPage wsId={workspace.id} slug={slug} run={data} canManage={hasAdminAccess(workspace.role)} />}
      </QueryBoundary>
    </div>
  );
}
