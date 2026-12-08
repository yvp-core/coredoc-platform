import { useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { DownloadIcon, LinkIcon } from 'lucide-react';
import { useMemo, useState } from 'react';

import {
  agentRunActivityQueryOptions,
  agentRunResultDocumentsQueryOptions,
  agentRunResultImageUrl,
  agentRunSpecsQueryOptions,
} from '@/api/queries/agent-runs';
import { EmptyNote } from '@/components/empty-note';
import { Badge } from '@/components/ui/badge';
import { Segmented } from '@/components/ui/segmented';
import { IntentMarkdown } from '@/features/intent/intent-markdown';
import { cn } from '@/lib/utils';

import { isProposal, newestSpecVersion, specVersions } from './agent-run-page';
import { workflowLabels } from './agent-run-presentation';
import { lineDiff } from './line-diff';
import { RunDrawer } from './RunDrawer';
import { type ReviewDraft, ScopeReview, SpecDocument } from './ScopeReview';
import type { AgentRunDetail, AgentRunIntentRef } from './types';

const CONTEXT_LINES = 3;

/** Source lines, not rendered markdown: a reflowed paragraph shows as wholly changed. */
function Changes({ before, after, since }: { before: string; after: string; since: number }) {
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const added = lines.filter((line) => line.kind === 'added').length;
  const removed = lines.filter((line) => line.kind === 'removed').length;
  const changed = lines.map((line) => line.kind !== 'same');
  const far = (index: number) =>
    index < lines.length &&
    !changed.slice(Math.max(0, index - CONTEXT_LINES), index + CONTEXT_LINES + 1).includes(true);

  const rows: React.ReactNode[] = [];
  let shownUntil = 0;
  for (let index = 0; index < lines.length; index++) {
    const start = index;
    if (far(start) && start >= shownUntil) {
      let end = start;
      while (far(end)) end++;
      shownUntil = end;
      if (end - start > CONTEXT_LINES && !expanded.has(start)) {
        rows.push(
          <button
            key={start}
            type="button"
            onClick={() => setExpanded(new Set([...expanded, start]))}
            className="block w-full px-2 py-0.5 text-left text-ink-4 hover:bg-surface-2 hover:text-ink-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand"
          >
            … {end - start} unchanged lines
          </button>,
        );
        index = end - 1;
        continue;
      }
    }
    const line = lines[index]!;
    const Line = line.kind === 'added' ? 'ins' : line.kind === 'removed' ? 'del' : 'div';
    rows.push(
      <Line
        key={index}
        className={cn(
          'block whitespace-pre-wrap break-words px-2 no-underline',
          line.kind === 'added' && 'bg-brand-wash text-brand-text',
          line.kind === 'removed' && 'bg-danger-wash text-danger-text',
        )}
      >
        <span className="select-none">{line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}</span>
        {line.text}
      </Line>,
    );
  }

  return (
    <section aria-label={`Changes since v${since}`} className="flex flex-col gap-2">
      <p className="text-[12.5px] text-ink-3">
        {added + removed === 0
          ? `The text is the same as in v${since}.`
          : `${added} added, ${removed} removed since v${since}, as lines of the markdown source.`}
      </p>
      <div className="rounded-lg border border-border-soft py-1 font-mono text-[12.5px] text-ink-2">{rows}</div>
    </section>
  );
}

function ChangesToggle({ since, on, onChange }: { since: number; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => onChange(!on)}
      className={cn(
        'rounded-md border border-border px-2 py-1 text-[12px] hover:bg-surface-2',
        on ? 'bg-surface-2 text-ink-1' : 'text-ink-2',
      )}
    >
      Changes since v{since}
    </button>
  );
}

/** Copies the address of the run page with this document open, for the version being shown. */
function CopyLink({ search }: { search: { spec?: number; changes?: boolean; result?: number } }) {
  const router = useRouter();
  const href = window.location.origin + router.buildLocation({ to: '.', search }).href;
  const [copied, setCopied] = useState<{ href: string; ok: boolean }>();
  const status = copied?.href === href ? (copied.ok ? 'Copied' : 'Copy failed') : 'Copy link';
  return (
    <button
      type="button"
      onClick={() =>
        void navigator.clipboard.writeText(href).then(
          () => setCopied({ href, ok: true }),
          () => setCopied({ href, ok: false }),
        )
      }
      title="Copy a link to this version"
      className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[12px] text-ink-2 hover:bg-surface-2"
    >
      <LinkIcon className="size-3.5" />
      {status}
    </button>
  );
}

/** The version and the changes view are the page's, from the URL; a version that is not listed shows the default. */
export function SpecDrawer({
  wsId,
  run,
  version,
  changes = false,
  onShow,
  review,
  onReviewChange,
  onClose,
}: {
  wsId: string;
  run: AgentRunDetail;
  version?: number;
  changes?: boolean;
  onShow: (version: number, changes: boolean) => void;
  review: ReviewDraft | null;
  onReviewChange: (review: ReviewDraft | null) => void;
  onClose: () => void;
}) {
  const latest = run.latestSpec;
  const versions = useQuery(agentRunSpecsQueryOptions(wsId, run.id, newestSpecVersion(run)));
  const all = specVersions(run, versions.data ?? []).reverse();
  const newest = all.find(isProposal);
  const shown = all.find((spec) => spec.version === (version ?? latest?.version)) ?? newest ?? all[0];
  // Proposals and result documents share version numbers, so the one before is the next proposal in
  // this list. A draft is passed over: a reviewer compares with what was last proposed.
  const previous = shown ? all.slice(all.indexOf(shown) + 1).find(isProposal) : undefined;
  const reviewable = run.status === 'awaiting_scope_acceptance' && newest?.status === 'proposed' ? newest : undefined;
  const reviewing = shown !== undefined && shown === reviewable;
  const body =
    shown && previous && changes ? (
      <Changes
        key={`${previous.version}-${shown.version}`}
        before={previous.markdown}
        after={shown.markdown}
        since={previous.version}
      />
    ) : shown ? (
      <SpecDocument spec={shown} workflow={run.workflow} commentable={reviewing} />
    ) : (
      <EmptyNote>
        {workflowLabels(run.workflow).proposal
          ? 'The agent has not proposed anything yet.'
          : 'The agent has not proposed a scope yet.'}
      </EmptyNote>
    );

  return (
    <RunDrawer
      title={workflowLabels(run.workflow).proposal ?? 'Spec'}
      wide
      actions={
        shown ? (
          <>
            {all.length > 1 && (
              <Segmented
                value={String(shown.version)}
                onChange={(value) => onShow(Number(value), changes)}
                items={all.map((spec) => ({
                  value: String(spec.version),
                  label: isProposal(spec) ? `v${spec.version}` : `v${spec.version} draft`,
                }))}
              />
            )}
            {previous && (
              <ChangesToggle since={previous.version} on={changes} onChange={(on) => onShow(shown.version, on)} />
            )}
            <CopyLink search={{ spec: shown.version, changes: (previous && changes) || undefined }} />
            <a
              href={`data:text/markdown;charset=utf-8,${encodeURIComponent(shown.markdown)}`}
              download={`${run.issueKey ?? 'spec'}-v${shown.version}.md`}
              title="Download this version as markdown"
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[12px] text-ink-2 hover:bg-surface-2"
            >
              <DownloadIcon className="size-3.5" />
              .md
            </a>
          </>
        ) : null
      }
      onClose={onClose}
    >
      {reviewable ? (
        // Around every view, so the comments are kept while the changes or an earlier version are looked at.
        <ScopeReview
          wsId={wsId}
          runId={run.id}
          spec={reviewable}
          proposal={workflowLabels(run.workflow).proposal}
          draft={review}
          onDraftChange={onReviewChange}
          bar={reviewing}
        >
          {body}
        </ScopeReview>
      ) : (
        body
      )}
    </RunDrawer>
  );
}

/** A document a result handed in: nothing accepts it or sends it back, so there are no review controls. */
export function ResultDrawer({
  wsId,
  run,
  version,
  onShow,
  onClose,
}: {
  wsId: string;
  run: AgentRunDetail;
  version?: number;
  onShow: (version: number) => void;
  onClose: () => void;
}) {
  const title = workflowLabels(run.workflow).result ?? 'Result';
  const documents = useQuery(agentRunResultDocumentsQueryOptions(wsId, run.id, run.resultDocuments?.at(-1)?.version));
  const [changes, setChanges] = useState(false);
  const all = [...(documents.data ?? [])].reverse();
  const shown = all.find((document) => document.version === version) ?? all[0];
  const previous = shown ? all[all.indexOf(shown) + 1] : undefined;
  // The document's own relative paths only, as the runner listed them: nothing else becomes an image.
  const heldImage = useMemo(() => {
    const held = new Map(shown?.images?.map((image) => [image.path, image.sha256]));
    return (src: string) => {
      let path = src;
      try {
        path = decodeURIComponent(src);
      } catch {
        // Not percent-encoded: the path is as written.
      }
      const sha256 = held.get(path.replace(/^(\.\/)+/, ''));
      return sha256 && shown ? agentRunResultImageUrl(wsId, run.id, shown.version, sha256) : undefined;
    };
  }, [wsId, run.id, shown]);

  return (
    <RunDrawer
      title={title}
      wide
      actions={
        shown ? (
          <>
            {all.length > 1 && (
              <Segmented
                value={String(shown.version)}
                onChange={(value) => onShow(Number(value))}
                items={all.map((document) => ({ value: String(document.version), label: `v${document.version}` }))}
              />
            )}
            {previous && <ChangesToggle since={previous.version} on={changes} onChange={setChanges} />}
            <CopyLink search={{ result: shown.version }} />
            <a
              href={`data:text/markdown;charset=utf-8,${encodeURIComponent(shown.markdown)}`}
              download={`${run.issueKey ?? 'result'}-v${shown.version}.md`}
              title="Download this version as markdown"
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[12px] text-ink-2 hover:bg-surface-2"
            >
              <DownloadIcon className="size-3.5" />
              .md
            </a>
          </>
        ) : null
      }
      onClose={onClose}
    >
      {shown && previous && changes ? (
        <Changes
          key={`${previous.version}-${shown.version}`}
          before={previous.markdown}
          after={shown.markdown}
          since={previous.version}
        />
      ) : shown ? (
        <article aria-label={`${title} v${shown.version}`} className="flex flex-col gap-4">
          <h3 className="text-[16px] font-semibold text-ink-1 [text-wrap:balance]">{shown.title}</h3>
          <IntentMarkdown
            noRemote
            heldImage={heldImage}
            text={shown.markdown}
            className="rounded-lg border border-border-soft p-3 text-[13.5px] text-ink-2"
          />
        </article>
      ) : (
        <EmptyNote>{documents.isError ? 'The document could not be loaded.' : 'Loading…'}</EmptyNote>
      )}
    </RunDrawer>
  );
}

const AUTHORITY = {
  candidate: { label: 'Waiting for Intent review', tone: 'candidate' },
  accepted: { label: 'Accepted', tone: 'accepted' },
  rejected: { label: 'Rejected', tone: 'rejected' },
  superseded: { label: 'Superseded', tone: 'superseded' },
} as const;

function IntentRows({
  slug,
  label,
  refs,
  showAuthority,
}: {
  slug: string;
  label: string;
  refs: AgentRunIntentRef[];
  showAuthority: boolean;
}) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="mt-2 text-[12px] font-semibold uppercase tracking-[0.05em] text-ink-3">{label}</h3>
      {refs.length === 0 ? (
        <p className="text-[13px] text-ink-4">None.</p>
      ) : (
        <ul aria-label={label} className="flex flex-col gap-1.5">
          {refs.map((ref) => {
            const authority = ref.authority ? AUTHORITY[ref.authority] : null;
            return (
              <li
                key={ref.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-lg border border-border-soft px-2.5 py-2"
              >
                <span className="min-w-0">
                  {ref.title === null ? (
                    <span className="block text-[13.5px] font-medium text-ink-1">{ref.id}</span>
                  ) : (
                    <Link
                      to="/w/$slug/intent"
                      params={{ slug }}
                      search={{ item: ref.id }}
                      target="_blank"
                      rel="noreferrer"
                      className="block text-[13.5px] font-medium text-ink-1 hover:text-blue hover:underline"
                    >
                      {ref.title}
                    </Link>
                  )}
                  <span className="block truncate text-[12px] text-ink-4">
                    {ref.title === null ? 'No longer in the product intent' : (ref.location ?? 'Product')}
                  </span>
                </span>
                {showAuthority && authority && <Badge variant={authority.tone}>{authority.label}</Badge>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function IntentDrawer({
  wsId,
  slug,
  run,
  onClose,
}: {
  wsId: string;
  slug: string;
  run: AgentRunDetail;
  onClose: () => void;
}) {
  const activity = useQuery(agentRunActivityQueryOptions(wsId, run.id, run.status));
  const intent = activity.data?.intent ?? { read: [], proposed: [] };
  return (
    <RunDrawer title="Product intent" onClose={onClose}>
      <IntentRows slug={slug} label="Read by the agent" refs={intent.read} showAuthority={false} />
      <IntentRows slug={slug} label="Proposed" refs={intent.proposed} showAuthority />
      {intent.proposed.length > 0 && (
        <Link
          to="/w/$slug/intent"
          params={{ slug }}
          search={{ run: run.id }}
          className="mt-1 text-[13px] text-blue hover:underline"
        >
          Open Intent review
        </Link>
      )}
    </RunDrawer>
  );
}
