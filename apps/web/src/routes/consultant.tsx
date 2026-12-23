import { type UseQueryResult, useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ChevronLeft, Info, LogOut, TriangleAlert } from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react';

import { ApiError } from '@/api/client';
import {
  CONSULTANT_RUN_LIST_LIMIT,
  type ConsultantQuestionRecord,
  type ConsultantRunList,
  type ConsultantRunQuestions,
  consultantRunQuestionsQueryOptions,
  consultantRunsQueryOptions,
  leftUnanswered,
} from '@/api/queries/consultant-runs';
import { meQueryOptions } from '@/api/queries/me';
import type { Workspace } from '@/api/types';
import { EmptyNote } from '@/components/empty-note';
import { QueryBoundary } from '@/components/query-boundary';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { isLargeRequest } from '@/features/agent-runs/question-counts';
import { QuestionRecord, When } from '@/features/consultant/QuestionRecord';
import { type PageStore, createPageStore } from '@/features/consultant/page-store';
import { canPreviewConsultantView } from '@/lib/roles';

import { findWorkspace, useLogout } from './workspace';

const UNTITLED = 'Untitled run';

function isStatus(error: unknown, status: number): boolean {
  return error instanceof ApiError && error.status === status;
}

/** Both reads poll, so a failed background refetch keeps what is already on screen. */
function KeepLoaded<T>({ query, children }: { query: UseQueryResult<T>; children: (data: T) => ReactNode }) {
  if (query.data !== undefined) return <>{children(query.data)}</>;
  return <QueryBoundary query={query}>{children}</QueryBoundary>;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

const H1 = 'text-[22px] font-semibold leading-tight tracking-[-0.02em] text-ink-1 focus:outline-none';

function EmptyBox({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-axis bg-surface px-6 py-10 text-center text-[14px] text-ink-2">
      {children}
    </div>
  );
}

function RunBadge({ open, unanswered }: { open: number; unanswered: number }) {
  if (open > 0) {
    return (
      <Badge variant="warn" className="font-medium">
        <span aria-hidden="true">{open} waiting</span>
        <span className="sr-only">{plural(open, 'question waits', 'questions wait')} for an answer</span>
      </Badge>
    );
  }
  if (unanswered > 0) {
    return (
      <Badge variant="err" className="font-medium">
        <span aria-hidden="true">{unanswered} unanswered</span>
        <span className="sr-only">{plural(unanswered, 'question was', 'questions were')} closed without an answer</span>
      </Badge>
    );
  }
  return null;
}

function RunsPanel({
  slug,
  list,
  selected,
  offset,
}: {
  slug: string;
  list: ConsultantRunList;
  selected: string | undefined;
  offset: number;
}) {
  const navigate = useNavigate();
  const page = (next: number) =>
    navigate({ to: '/consultant/$slug', params: { slug }, search: (prev) => ({ ...prev, offset: next || undefined }) });

  return (
    <>
      {list.runs.length === 0 ? (
        <EmptyNote>{offset === 0 ? 'No runs with questions for you yet.' : 'No older runs.'}</EmptyNote>
      ) : (
        <ul className="flex flex-col gap-1">
          {list.runs.map((run) => {
            const current = run.id === selected;
            return (
              <li key={run.id}>
                <Link
                  to="/consultant/$slug"
                  params={{ slug }}
                  search={{ run: run.id, offset: offset || undefined }}
                  aria-current={current ? 'page' : undefined}
                  className={`flex min-h-11 flex-col gap-1 rounded-[10px] border px-3 py-2.5 transition-colors ${
                    current ? 'border-brand/45 bg-brand-wash' : 'border-transparent hover:bg-surface-2'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span
                      className={`min-w-0 flex-1 truncate text-[14px] text-ink-1 ${current ? 'font-semibold' : 'font-medium'}`}
                    >
                      {run.name ?? UNTITLED}
                    </span>
                    <RunBadge open={run.openQuestions} unanswered={run.unansweredQuestions} />
                  </span>
                  <span className="text-[12px] text-ink-3">
                    Updated <When iso={run.updatedAt} />
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {(offset > 0 || list.nextOffset !== null) && (
        <div className="mt-auto flex items-center gap-2 border-t border-border-soft px-2 pt-3">
          <span aria-live="polite" className="num flex-1 text-[12px] text-ink-3">
            {list.runs.length > 0 ? `Runs ${offset + 1}–${offset + list.runs.length}` : ''}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={offset === 0}
            onClick={() => page(Math.max(0, offset - CONSULTANT_RUN_LIST_LIMIT))}
          >
            Newer
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={list.nextOffset === null}
            onClick={() => list.nextOffset !== null && page(list.nextOffset)}
          >
            Older
          </Button>
        </div>
      )}
    </>
  );
}

/** The heading of a round of questions and how many of the consultant's own it has answered. */
function RecordHeading({ record }: { record: ConsultantQuestionRecord }) {
  const large = isLargeRequest(record.questions.length);
  if (!record.label && !large) return null;
  const answered = record.questions.filter((_, position) => record.answers?.[position]).length;
  return (
    <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
      {record.label && <h2 className="text-[16px] font-semibold text-ink-1">{record.label}</h2>}
      {record.questions.some((_, position) => leftUnanswered(record, position)) && (
        <span className="text-[13.5px] text-ink-3">handed on before every question was answered</span>
      )}
      {large && (
        <output className="num text-[13.5px] text-ink-2">
          {answered} of {record.questions.length} answered
        </output>
      )}
    </div>
  );
}

function RunView({ data, wsId, pageStore }: { data: ConsultantRunQuestions; wsId: string; pageStore: PageStore }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const runId = data.run.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus moves only when another run is selected.
  useEffect(() => {
    heading.current?.focus();
  }, [runId]);

  // A question the team takes back leaves the consultant's view. If something was typed in it, say so.
  const [takenBack, setTakenBack] = useState<string[]>([]);
  // The returned question's tile is gone with the focused button: say it went, and put focus on the heading.
  const [returned, setReturned] = useState<string[]>([]);
  const onReturned = (header: string) => {
    setReturned((all) => [...all, header]);
    heading.current?.focus();
  };
  const visible = new Map(
    data.records
      .filter((record) => record.state === 'open')
      .flatMap((record) => record.questions.map((q) => [`${record.requestId}:${q.index}`, q.header] as const)),
  );
  const visibleKey = [...visible.keys()].join(',');
  const visibleBefore = useRef({ runId, visible });
  // biome-ignore lint/correctness/useExhaustiveDependencies: reacts to the run's set of open questions changing.
  useEffect(() => {
    const before = visibleBefore.current;
    visibleBefore.current = { runId, visible };
    if (before.runId !== runId) {
      setTakenBack([]);
      setReturned([]);
      return;
    }
    const stillOpenOrResolved = new Set(
      data.records.flatMap((record) => record.questions.map((q) => `${record.requestId}:${q.index}`)),
    );
    const lost: string[] = [];
    for (const [key, header] of before.visible) {
      if (stillOpenOrResolved.has(key)) continue;
      const [requestId, index] = key.split(':') as [string, string];
      const drafts = pageStore.drafts.get(requestId);
      const draft = drafts?.[Number(index)];
      if (draft && (draft.labels.length > 0 || draft.other.trim() !== '')) {
        lost.push(header);
        const { [Number(index)]: _dropped, ...rest } = drafts!;
        pageStore.drafts.set(requestId, rest);
      }
    }
    if (lost.length > 0) setTakenBack((all) => [...all, ...lost]);
  }, [runId, visibleKey]);

  // Counted per question: each question is its own tile, though the server counts records.
  // A saved answer of an open group still waits for the rest of its group, so it is counted apart.
  const tiles = data.records.flatMap((record) =>
    record.questions.map((question, position) => ({
      id: `q-${record.requestId}-${question.index}`,
      state:
        record.state === 'open'
          ? record.answers?.[position]
            ? 'saved'
            : 'waiting'
          : leftUnanswered(record, position)
            ? 'skipped'
            : record.state,
    })),
  );
  const waiting = tiles.filter((tile) => tile.state === 'waiting');
  const saved = tiles.filter((tile) => tile.state === 'saved');
  const unanswered = tiles.filter((tile) => tile.state === 'cancelled').length;
  const target = waiting[0] ?? saved[0];
  const filterable = data.records.some((record) => isLargeRequest(record.questions.length));
  const [unansweredOnly, setUnansweredOnly] = useState(false);
  // Everything asked so far has an answer and the run goes on: more may come, nothing is left to do now.
  const doneForNow =
    data.run.active === true && waiting.length === 0 && tiles.some((tile) => tile.state !== 'cancelled');

  return (
    <>
      <div className="flex min-w-0 flex-col gap-1">
        <h1 ref={heading} tabIndex={-1} className={`break-words ${H1}`}>
          {data.run.name ?? UNTITLED}
        </h1>
        <p className="text-[13.5px] text-ink-2">
          Started <When iso={data.run.createdAt} />
        </p>
        {doneForNow && (
          <p className="mt-1.5 text-[13.5px] font-medium text-ink-1">
            {tiles.some((tile) => tile.state === 'skipped')
              ? 'Nothing waits for your answer now. More questions may follow once the answers are processed; you can close this page.'
              : 'All current questions are answered. More may follow once the answers are processed; you can close this page.'}
          </p>
        )}
        {data.records.length > 0 &&
          (target ? (
            <p className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[13.5px] font-medium">
              <a href={`#${target.id}`} className="text-warn-text underline-offset-2 hover:underline">
                {waiting.length > 0
                  ? `${plural(waiting.length, 'question waits', 'questions wait')} for an answer`
                  : `${saved.length} saved`}
              </a>
              {waiting.length > 0 && saved.length > 0 && <span className="text-blue">{saved.length} saved</span>}
            </p>
          ) : unanswered > 0 ? (
            <p className="mt-1.5 flex items-center gap-1.5 text-[13.5px] font-medium text-danger-text">
              <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
              {plural(unanswered, 'question was', 'questions were')} closed without an answer
            </p>
          ) : doneForNow ? null : (
            <p className="mt-1.5 text-[13.5px] font-medium text-ink-2">No open questions</p>
          ))}
        {filterable && (
          <label className="mt-1.5 flex min-h-11 items-center gap-2 self-start text-[13.5px] text-ink-2 sm:min-h-0">
            <input
              type="checkbox"
              checked={unansweredOnly}
              onChange={(event) => setUnansweredOnly(event.target.checked)}
            />
            Unanswered only
          </label>
        )}
        <div aria-live="polite" className="mt-1.5 empty:mt-0">
          {returned.map((header, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a plain list of messages, appended only.
            <p key={i} className="text-[13px] text-ink-2">
              “{header}” was returned to the team.
            </p>
          ))}
          {takenBack.length > 0 && (
            <div className="flex flex-wrap items-start gap-x-3 gap-y-2 rounded-lg bg-warn-wash px-3 py-2 text-[13px] text-warn-text">
              <ul className="flex min-w-0 flex-1 flex-col gap-1">
                {takenBack.map((header, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a plain list of messages, appended only.
                  <li key={i}>
                    The team took back “{header}” to answer it themselves. Your answer to it was not saved.
                  </li>
                ))}
              </ul>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-7"
                onClick={() => setTakenBack([])}
              >
                Dismiss
              </Button>
            </div>
          )}
        </div>
      </div>
      {data.records.length === 0 ? (
        <EmptyBox>No questions for you on this run yet.</EmptyBox>
      ) : (
        data.records.map((record) => (
          <Fragment key={record.requestId}>
            <RecordHeading record={record} />
            <QuestionRecord
              record={record}
              wsId={wsId}
              runId={data.run.id}
              pageStore={pageStore}
              unansweredOnly={unansweredOnly}
              onReturned={onReturned}
            />
          </Fragment>
        ))
      )}
    </>
  );
}

function NoAccess({ email, workspaceName }: { email: string; workspaceName: string }) {
  const logout = useLogout();
  return (
    <main className="flex min-h-screen items-center justify-center bg-ground px-4">
      <div className="w-full max-w-sm rounded-xl border border-border bg-surface p-8 shadow-card">
        <h1 className="text-center text-[18px] font-medium tracking-[-0.02em]">No access to this page</h1>
        <p className="mt-2 text-center text-[13.5px] text-ink-3">
          You are signed in as <span className="text-ink-1">{email}</span>, but your access to {workspaceName} has
          changed. Reload to see what you can open now, or ask a workspace admin.
        </p>
        <div className="mt-5 flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => window.location.reload()} className="flex-1">
            Reload
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={logout} className="flex-1">
            Log out
          </Button>
        </div>
      </div>
    </main>
  );
}

const WELCOME = [
  'Please answer from your own professional knowledge, without AI tools. Your expertise is what is needed here.',
  'Suggested answers are only suggestions. If none fits exactly, write the answer in your own words under “Own answer”.',
  'Everything you write is used in further reasoning, so the more you explain in your own words, the more accurate the result.',
  'If something is unclear or does not work, contact the person who invited you.',
];

/** Open on every load of the page: its state is kept nowhere. On a wide screen it is a band of limited height. */
function WelcomeNote() {
  return (
    <details
      open
      className="shrink-0 border-b border-border bg-surface px-4 py-2.5 text-[13.5px] text-ink-2 md:max-h-[45dvh] md:overflow-y-auto"
    >
      <summary className="cursor-pointer text-[14px] font-medium text-ink-1">Welcome</summary>
      <ul className="mt-1.5 flex list-disc flex-col gap-1 pl-5 leading-[1.45]">
        {WELCOME.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </details>
  );
}

function ConsultantLayout({ workspace, email }: { workspace: Workspace; email: string }) {
  const { slug } = useParams({ from: '/consultant/$slug' });
  const { run, offset = 0 } = useSearch({ from: '/consultant/$slug' });
  const logout = useLogout();
  const [pageStore] = useState(createPageStore);
  const runs = useQuery(consultantRunsQueryOptions(workspace.id, offset));
  const questions = useQuery({
    ...consultantRunQuestionsQueryOptions(workspace.id, run ?? ''),
    enabled: run !== undefined,
  });

  if (isStatus(runs.error, 403) || isStatus(questions.error, 403)) {
    return <NoAccess email={email} workspaceName={workspace.name} />;
  }

  return (
    <div className="flex h-dvh flex-col bg-ground text-ink-1">
      <header className="flex h-[52px] shrink-0 items-center gap-3 border-b border-border bg-surface pr-1 pl-4">
        <span className="min-w-0 truncate text-[15px] font-medium tracking-[-0.01em]">{workspace.name}</span>
        <div className="flex-1" />
        <span className="hidden max-w-[240px] truncate text-[13px] text-ink-3 sm:block">{email}</span>
        <button
          type="button"
          aria-label="Log out"
          title="Log out"
          onClick={logout}
          className="grid size-11 shrink-0 place-items-center rounded-lg text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink-1"
        >
          <LogOut className="size-4" aria-hidden="true" />
        </button>
      </header>

      {canPreviewConsultantView(workspace.role) && (
        <div
          role="note"
          className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-border bg-blue-wash px-4 py-2.5 text-[13px] text-blue"
        >
          <span className="flex flex-1 items-center gap-2">
            <Info className="size-[15px] shrink-0" aria-hidden="true" />
            Preview: this is what consultants see in this workspace.
          </span>
          <Link to="/w/$slug" params={{ slug }} className="font-medium underline underline-offset-2">
            Back to the workspace
          </Link>
        </div>
      )}

      {/* On a small screen this whole area scrolls, so the note leaves with the content; on a wide one each column scrolls. */}
      <div data-page-scroll className="flex min-h-0 flex-1 flex-col overflow-y-auto md:overflow-visible">
        <WelcomeNote />

        <div className="flex flex-1 md:min-h-0">
          <nav
            aria-label="Runs"
            className={`${run ? 'hidden md:flex' : 'flex'} w-full shrink-0 flex-col gap-3 border-r md:overflow-y-auto border-border bg-surface px-3 py-4 md:w-[300px]`}
          >
            <h2 className="px-2 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-ink-3">Runs</h2>
            <KeepLoaded query={runs}>
              {(list) => <RunsPanel slug={slug} list={list} selected={run} offset={offset} />}
            </KeepLoaded>
          </nav>

          {/* A block scroller, not a flex row: as a flex item the column would be held to the viewport height. */}
          <main className={`${run ? 'block' : 'hidden md:block'} min-w-0 flex-1 md:overflow-y-auto`}>
            <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-4 p-4 sm:p-6">
              {run && (
                <Link
                  to="/consultant/$slug"
                  params={{ slug }}
                  search={{ offset: offset || undefined }}
                  className="-my-1 inline-flex min-h-11 items-center gap-1 self-start text-[13.5px] text-ink-2 hover:text-ink-1 md:hidden"
                >
                  <ChevronLeft className="size-4" aria-hidden="true" />
                  All runs
                </Link>
              )}
              {!run ? (
                <>
                  <h1 className={H1}>Runs</h1>
                  <EmptyBox>Choose a run to see its questions.</EmptyBox>
                </>
              ) : isStatus(questions.error, 404) ? (
                <>
                  <h1 className={H1}>Runs</h1>
                  <EmptyBox>This run is not available. Choose another run from the list.</EmptyBox>
                </>
              ) : (
                <KeepLoaded query={questions}>
                  {(data) => <RunView data={data} wsId={workspace.id} pageStore={pageStore} />}
                </KeepLoaded>
              )}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}

export function ConsultantPage() {
  const { slug } = useParams({ from: '/consultant/$slug' });
  const { data: me } = useSuspenseQuery(meQueryOptions);
  const workspace = findWorkspace(me, slug);
  const workspaceName = workspace?.name;

  // The page carries no product name: the tab shows the workspace while it is open.
  useEffect(() => {
    if (!workspaceName) return;
    const previous = document.title;
    document.title = workspaceName;
    return () => {
      document.title = previous;
    };
  }, [workspaceName]);

  // Unreachable in practice: the route guard redirects an unknown slug.
  if (!workspace) return null;
  return <ConsultantLayout workspace={workspace} email={me.user.email} />;
}
