import {
  AlignLeftIcon,
  ArrowUpRightIcon,
  ChevronRightIcon,
  FileCheckIcon,
  FileTextIcon,
  GitPullRequestIcon,
  LinkIcon,
  LightbulbIcon,
  TicketIcon,
  WrenchIcon,
} from 'lucide-react';

import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { plural } from '@coredoc/core/browser/format';
import { cn } from '@/lib/utils';

import { durationText, jiraOutcomeLines, type RunStage } from './agent-run-page';
import { isTerminalStatus, runName, statusLabel, workflowLabels } from './agent-run-presentation';
import { clockTime } from './agent-run-trace';
import type { ActivityDrawer } from './RunActivityDrawers';
import { SPEC_STATUS_LABELS } from './ScopeReview';
import type { AgentRunActivity, AgentRunDetail, AgentRunEpicRun, AgentRunSpec } from './types';

export function StageRail({
  stages,
  span,
  running,
  onJump,
}: {
  stages: RunStage[];
  span: { startedAt: string; endedAt: string | null; durationSeconds: number };
  running: boolean;
  onJump: (stage: RunStage) => void;
}) {
  return (
    <nav aria-label="Stages" className="rounded-xl border border-border bg-surface px-3 pt-3 shadow-card">
      {stages.length === 0 ? (
        <p className="pb-3 text-[13px] text-ink-4">Not started yet.</p>
      ) : (
        <ol className="flex flex-col">
          {stages.map((stage, index) => {
            const last = index === stages.length - 1;
            const live = last && running && stage.endedAt === null;
            const waiting =
              stage.kind === 'review'
                ? 'waiting for a review'
                : stage.waitingSeconds > 0
                  ? `${durationText(stage.waitingSeconds)} waiting for an answer`
                  : null;
            return (
              <li key={stage.key} className="relative">
                {!last && <span aria-hidden className="absolute top-4 bottom-0 left-[6px] w-0.5 bg-border" />}
                <button
                  type="button"
                  onClick={() => onJump(stage)}
                  className="grid w-full grid-cols-[14px_minmax(0,1fr)] gap-2.5 pb-3 text-left"
                >
                  <span
                    aria-hidden
                    className={cn(
                      'z-[1] mt-[3px] size-3.5 rounded-full',
                      stage.kind === 'review' ? 'bg-blue' : 'bg-brand',
                      live && 'ring-4 ring-brand-wash',
                    )}
                  />
                  <span className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-2">
                    <span className="text-[13px] font-semibold text-ink-1">{stage.name}</span>
                    <span className="text-[12px] tabular-nums text-ink-3">{clockTime(stage.startedAt)}</span>
                    <span className="col-span-2 text-[12px] tabular-nums text-ink-3">
                      {live ? `${durationText(stage.durationSeconds)} so far` : durationText(stage.durationSeconds)}
                      {waiting ? ` · ${waiting}` : ''}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
      <div className="flex justify-between gap-2 border-t border-border-soft px-0.5 pt-2 pb-2.5 text-[12px] tabular-nums text-ink-3">
        <span className="font-semibold text-ink-2">Total</span>
        <span>
          {clockTime(span.startedAt)} – {span.endedAt ? clockTime(span.endedAt) : 'now'} ·{' '}
          {durationText(span.durationSeconds)}
        </span>
      </div>
    </nav>
  );
}

const ICON_TONES = {
  pr: 'bg-brand-wash text-brand-text',
  jira: 'bg-blue-wash text-blue',
  spec: 'bg-violet-wash text-violet-text',
  intent: 'bg-warn-wash text-warn-text',
  plain: 'bg-surface-2 text-ink-2',
} as const;

const CARD =
  'grid w-full grid-cols-[32px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-xl border border-border bg-surface px-3 py-2.5 text-left shadow-card transition-colors hover:border-ink-4';

function CardInner({
  icon: Icon,
  tone,
  label,
  name,
  sub,
  external,
}: {
  icon: typeof FileTextIcon;
  tone: keyof typeof ICON_TONES;
  label: string;
  name: string;
  sub: string | null;
  external: boolean;
}) {
  return (
    <>
      <span className={cn('grid size-8 place-items-center rounded-lg', ICON_TONES[tone])}>
        <Icon className="size-[17px]" />
      </span>
      <span className="min-w-0">
        <span className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-3">{label}</span>
        <span className="block truncate text-[13.5px] font-semibold text-ink-1">{name}</span>
        {sub && <span className="block truncate text-[12px] text-ink-3">{sub}</span>}
      </span>
      {external ? (
        <ArrowUpRightIcon aria-hidden className="size-3.5 text-ink-4" />
      ) : (
        <ChevronRightIcon aria-hidden className="size-3.5 text-ink-4" />
      )}
    </>
  );
}

const INPUT_CARD = 'rounded-xl border border-border bg-surface px-3 py-2.5 shadow-card';

/** What the run was started from, under the start form's labels; a link opens only when it is http(s). */
function inputCards(run: AgentRunDetail): Array<{ name: string; label: string; value: string; href: string | null }> {
  const fields = run.workflow.input?.fields ?? [];
  return Object.entries(run.input ?? {}).map(([name, value]) => {
    const field = fields.find((candidate) => candidate.name === name);
    return {
      name,
      label: field?.label ?? name,
      value,
      href: field?.type === 'url' && /^https?:\/\//i.test(value) ? value : null,
    };
  });
}

/** The other runs of the run's change, each with its accepted proposals and result documents. */
export function ChangeCard({ slug, run }: { slug: string; run: AgentRunDetail }) {
  const runs = run.changeRuns ?? [];
  if (runs.length === 0) return null;
  const documents = run.changeDocuments ?? [];
  return (
    <section aria-label="Other runs of this change" className={INPUT_CARD}>
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-3">Same change</h2>
      <ul className="mt-1 flex flex-col gap-2">
        {runs.map((other) => {
          const labels = workflowLabels(other.workflow);
          return (
            <li key={other.id} className="min-w-0">
              <Link
                to="/w/$slug/agent-runs/$runId"
                params={{ slug, runId: other.id }}
                className="block truncate text-[13.5px] font-semibold text-ink-1 hover:underline"
              >
                {runName(other)}
              </Link>
              <span className="block truncate text-[12px] text-ink-3">
                {other.workflow.title} · {statusLabel(other.status, undefined, other.workflow, other.failureCode)}
              </span>
              {documents
                .filter((document) => document.runId === other.id)
                .map((document) => (
                  <Link
                    key={document.version}
                    to="/w/$slug/agent-runs/$runId"
                    params={{ slug, runId: other.id }}
                    search={document.kind === 'spec' ? { spec: document.version } : { result: document.version }}
                    className="block truncate text-[12px] text-ink-2 hover:underline"
                  >
                    {document.kind === 'spec' ? (labels.proposal ?? 'Spec') : (labels.result ?? 'Result')} v
                    {document.version} · {document.title}
                  </Link>
                ))}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The epic of the run's issue: each story with its runs and their pull requests, and where to start the next one. */
export function EpicCard({ slug, run, children }: { slug: string; run: AgentRunDetail; children?: ReactNode }) {
  const epic = run.epic;
  if (!epic) return null;
  const runLine = (other: AgentRunEpicRun) => {
    const text = `${other.workflow.title} · ${statusLabel(other.status, undefined, other.workflow, other.failureCode)}`;
    return (
      <li key={other.id} className="min-w-0">
        {other.id === run.id ? (
          <span className="block truncate text-[12.5px] text-ink-3">This run · {text}</span>
        ) : (
          <Link
            to="/w/$slug/agent-runs/$runId"
            params={{ slug, runId: other.id }}
            className="block truncate text-[12.5px] text-ink-2 hover:underline"
          >
            {text}
          </Link>
        )}
        {other.pullRequests.map((pull) => (
          <a
            key={pull.url}
            href={pull.url}
            target="_blank"
            rel="noreferrer"
            className="block truncate text-[12px] text-ink-2 hover:underline"
          >
            {pull.repository} #{pull.number} · {pull.state}
            {pull.stackedOn ? ` · on ${pull.stackedOn}` : ''}
          </a>
        ))}
      </li>
    );
  };
  return (
    <section aria-label="Runs of this epic" className={INPUT_CARD}>
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-3">
        Epic{' '}
        <Link
          to="/w/$slug/agent-runs"
          params={{ slug }}
          search={{ epic: epic.key }}
          className="font-mono normal-case hover:underline"
        >
          {epic.key}
        </Link>
      </h2>
      {epic.planRun && epic.planRun.id !== run.id && (
        <Link
          to="/w/$slug/agent-runs/$runId"
          params={{ slug, runId: epic.planRun.id }}
          search={{ spec: epic.planRun.version }}
          className="block truncate text-[12.5px] text-ink-2 hover:underline"
        >
          Plan v{epic.planRun.version}
        </Link>
      )}
      <ul className="mt-1 flex flex-col gap-2">
        {epic.stories.map((story) => (
          <li key={story.key} className="min-w-0">
            <span className="block truncate text-[13.5px] font-semibold text-ink-1">
              <span className="font-mono">{story.key}</span>
              {story.title ? ` ${story.title}` : ''}
            </span>
            {story.dependsOn.length > 0 && (
              <span className="block truncate text-[12px] text-ink-3">after {story.dependsOn.join(', ')}</span>
            )}
            <ul>{story.runs.map(runLine)}</ul>
            {story.runs.every((other) => isTerminalStatus(other.status)) && (
              <Link
                to="/w/$slug/agent-runs"
                params={{ slug }}
                search={{ issue: story.key }}
                className="block text-[12.5px] text-brand-text hover:underline"
              >
                Start a run
              </Link>
            )}
            {story.deviations.map((deviation) => (
              <p key={`${deviation.runId}-${deviation.text}`} className="text-[12px] text-ink-3">
                Changed by another story’s run: {deviation.text}
              </p>
            ))}
          </li>
        ))}
      </ul>
      {children}
      {epic.otherRuns.length > 0 && (
        <>
          <h3 className="mt-2 text-[12px] font-medium text-ink-3">Other runs of the epic</h3>
          <ul>{epic.otherRuns.map(runLine)}</ul>
        </>
      )}
    </section>
  );
}

function specSub(latest: AgentRunSpec, versions: readonly AgentRunSpec[]): string | null {
  const previous = versions.filter((spec) => spec.version < latest.version).sort((a, b) => b.version - a.version)[0];
  return previous ? `v${previous.version} ${SPEC_STATUS_LABELS[previous.status].toLowerCase()}` : latest.title;
}

export function ArtifactCards({
  run,
  specs,
  activity,
  onOpen,
}: {
  run: AgentRunDetail;
  specs: readonly AgentRunSpec[];
  activity: AgentRunActivity | undefined;
  onOpen: (drawer: ActivityDrawer) => void;
}) {
  const pulls = run.pullRequests ?? [];
  const jira = jiraOutcomeLines(run.jiraOutcome).find((line) => line.text.startsWith('Jira'))?.text ?? null;
  const turns = activity?.turns ?? [];
  const calls = turns.reduce((sum, turn) => sum + turn.toolCalls, 0);
  const intent = activity?.intent ?? { read: [], proposed: [] };
  const result = run.resultDocuments?.at(-1);
  const drawers = [
    run.latestSpec && {
      key: 'spec',
      icon: FileTextIcon,
      tone: 'spec' as const,
      label: workflowLabels(run.workflow).proposal ?? 'Spec',
      name: `v${run.latestSpec.version} · ${SPEC_STATUS_LABELS[run.latestSpec.status]}`,
      sub: specSub(run.latestSpec, specs),
      drawer: { kind: 'spec' } as const,
    },
    result && {
      key: 'result',
      icon: FileCheckIcon,
      tone: 'spec' as const,
      label: workflowLabels(run.workflow).result ?? 'Result',
      name: `v${result.version}`,
      sub: result.title,
      drawer: { kind: 'result' } as const,
    },
    (turns.length > 0 || intent.proposed.length > 0) && {
      key: 'intent',
      icon: LightbulbIcon,
      tone: 'intent' as const,
      label: 'Product intent',
      name: `${plural(intent.read.length, 'item', 'items')} read`,
      sub: `${plural(intent.proposed.length, 'candidate', 'candidates')} proposed`,
      drawer: { kind: 'intent' } as const,
    },
    turns.length > 0 && {
      key: 'skills',
      icon: WrenchIcon,
      tone: 'plain' as const,
      label: 'Skills and tools',
      name: `${plural(activity?.skills.length ?? 0, 'skill', 'skills')} · ${plural(activity?.tools.length ?? 0, 'tool', 'tools')}`,
      sub: plural(calls, 'call', 'calls'),
      drawer: { kind: 'skills' } as const,
    },
    turns.length > 0 && {
      key: 'trace',
      icon: AlignLeftIcon,
      tone: 'plain' as const,
      label: 'Trace',
      name: plural(turns.length, 'turn', 'turns'),
      sub: 'with the session transcripts',
      drawer: { kind: 'trace' } as const,
    },
  ].filter((card) => Boolean(card)) as Array<{
    key: string;
    icon: typeof FileTextIcon;
    tone: keyof typeof ICON_TONES;
    label: string;
    name: string;
    sub: string | null;
    drawer: ActivityDrawer;
  }>;

  return (
    <div className="flex flex-col gap-2">
      {pulls.map((pull) => (
        <a
          key={pull.repository}
          href={pull.url}
          target="_blank"
          rel="noreferrer"
          aria-label={`Pull request #${pull.number} in ${pull.repository}`}
          className={CARD}
        >
          <CardInner
            icon={GitPullRequestIcon}
            tone="pr"
            label="Pull request"
            name={`#${pull.number} · ${pull.state === 'open' && pull.draft ? 'Draft' : pull.state[0]!.toUpperCase() + pull.state.slice(1)}`}
            sub={pull.repository}
            external
          />
        </a>
      ))}
      {inputCards(run).map(({ name, label, value, href }) =>
        href ? (
          <a key={name} href={href} target="_blank" rel="noreferrer" aria-label={`Open ${label}`} className={CARD}>
            <CardInner icon={LinkIcon} tone="plain" label="Input" name={value} sub={label} external />
          </a>
        ) : (
          <div key={name} className={INPUT_CARD}>
            <span className="block text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-3">Input</span>
            <span className="block max-h-60 overflow-y-auto whitespace-pre-wrap break-words text-[13.5px] text-ink-1">
              {value}
            </span>
            <span className="block text-[12px] text-ink-3">{label}</span>
          </div>
        ),
      )}
      {run.issueUrl && run.issueKey ? (
        <a
          href={run.issueUrl}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open ${run.issueKey} in Jira`}
          className={CARD}
        >
          <CardInner icon={TicketIcon} tone="jira" label="Jira" name={run.issueKey} sub={jira} external />
        </a>
      ) : null}
      {drawers.length > 0 && <div aria-hidden className="mx-0.5 my-1 h-px bg-border" />}
      {drawers.map(({ key, drawer, ...card }) => (
        <button
          key={key}
          type="button"
          aria-label={`${card.label}: ${card.name}`}
          onClick={() => onOpen(drawer)}
          className={CARD}
        >
          <CardInner {...card} external={false} />
        </button>
      ))}
    </div>
  );
}
