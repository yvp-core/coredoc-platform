import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { DownloadIcon } from 'lucide-react';
import { useState } from 'react';

import {
  agentRunActivityQueryOptions,
  agentRunResultDocumentsQueryOptions,
  agentRunSpecsQueryOptions,
} from '@/api/queries/agent-runs';
import { EmptyNote } from '@/components/empty-note';
import { Badge } from '@/components/ui/badge';
import { Segmented } from '@/components/ui/segmented';
import { IntentMarkdown } from '@/features/intent/intent-markdown';

import { specVersions } from './agent-run-page';
import { workflowLabels } from './agent-run-presentation';
import { RunDrawer } from './RunDrawer';
import { SpecDocument } from './ScopeReview';
import type { AgentRunDetail, AgentRunIntentRef } from './types';

export function SpecDrawer({
  wsId,
  run,
  version,
  onClose,
}: {
  wsId: string;
  run: AgentRunDetail;
  version?: number;
  onClose: () => void;
}) {
  const latest = run.latestSpec;
  const versions = useQuery(agentRunSpecsQueryOptions(wsId, run.id, latest?.version));
  const [selected, setSelected] = useState<number | undefined>(version);
  const all = specVersions(run, versions.data ?? []).reverse();
  const shown = all.find((spec) => spec.version === (selected ?? latest?.version)) ?? all[0];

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
                onChange={(value) => setSelected(Number(value))}
                items={all.map((spec) => ({ value: String(spec.version), label: `v${spec.version}` }))}
              />
            )}
            <a
              href={`data:text/markdown;charset=utf-8,${encodeURIComponent(shown.markdown)}`}
              download={`${run.issueKey}-v${shown.version}.md`}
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
      {shown ? (
        <SpecDocument spec={shown} workflow={run.workflow} />
      ) : (
        <EmptyNote>
          {workflowLabels(run.workflow).proposal
            ? 'The agent has not proposed anything yet.'
            : 'The agent has not proposed a scope yet.'}
        </EmptyNote>
      )}
    </RunDrawer>
  );
}

/** A document a result handed in: nothing accepts it or sends it back, so there are no review controls. */
export function ResultDrawer({ wsId, run, onClose }: { wsId: string; run: AgentRunDetail; onClose: () => void }) {
  const title = workflowLabels(run.workflow).result ?? 'Result';
  const documents = useQuery(agentRunResultDocumentsQueryOptions(wsId, run.id, run.resultDocuments?.at(-1)?.version));
  const [selected, setSelected] = useState<number>();
  const all = [...(documents.data ?? [])].reverse();
  const shown = all.find((document) => document.version === selected) ?? all[0];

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
                onChange={(value) => setSelected(Number(value))}
                items={all.map((document) => ({ value: String(document.version), label: `v${document.version}` }))}
              />
            )}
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
      {shown ? (
        <article aria-label={`${title} v${shown.version}`} className="flex flex-col gap-4">
          <h3 className="text-[16px] font-semibold text-ink-1 [text-wrap:balance]">{shown.title}</h3>
          <IntentMarkdown
            noRemote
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
        <Link to="/w/$slug/intent" params={{ slug }} className="mt-1 text-[13px] text-blue hover:underline">
          Open Intent review
        </Link>
      )}
    </RunDrawer>
  );
}
