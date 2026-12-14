import { useMutation, useQueryClient } from '@tanstack/react-query';
import { plural } from '@coredoc/core/browser/format';
import { createContext, useContext, useId, useRef, useState } from 'react';

import { ApiError } from '@/api/client';
import { acceptAgentRunScope, requestAgentRunScopeChanges } from '@/api/queries/agent-runs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { IntentDetails } from '@/features/intent/intent-details';
import { IntentMarkdown, type MarkdownBlockProps } from '@/features/intent/intent-markdown';
import { cn } from '@/lib/utils';

import { workflowLabels } from './agent-run-presentation';
import type { AgentRunSpec, RunWorkflow } from './types';

export const SPEC_STATUS_LABELS: Record<AgentRunSpec['status'], string> = {
  draft: 'Draft',
  proposed: 'Proposed',
  accepted: 'Accepted',
  changes_requested: 'Changes requested',
  superseded: 'Superseded',
};

const SPEC_STATUS_TONES = {
  draft: 'neutral',
  proposed: 'info',
  accepted: 'ok',
  changes_requested: 'warn',
  superseded: 'neutral',
} as const satisfies Record<AgentRunSpec['status'], string>;

const INTENT_ACTION_LABELS: Record<string, string> = {
  accept: 'Accept',
  reject: 'Reject',
  supersede: 'Replace',
  defer: 'Defer',
  needs_edit: 'Send back for an edit',
};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h4 className="text-[12px] font-medium uppercase tracking-[0.04em] text-ink-4">{title}</h4>
      {children}
    </section>
  );
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

/** "v3, edited by ana@example.test" for a version a person wrote; null for the agent's. */
export function editedVersionLabel(spec: AgentRunSpec): string | null {
  return spec.authoredBy ? `v${spec.version}, edited by ${spec.authoredBy}` : null;
}

/** Agent-written text is rendered with remote content disabled. */
export function SpecDocument({
  spec,
  workflow,
  commentable = false,
}: {
  spec: AgentRunSpec;
  workflow: RunWorkflow;
  /** Inside a `ScopeReview`: each block of the specification takes a comment. */
  commentable?: boolean;
}) {
  const ordered = [...spec.repositories].sort((a, b) => a.mergeOrder - b.mergeOrder);
  const labels = workflowLabels(workflow);
  return (
    <article aria-label={`${labels.proposal ?? 'Spec'} v${spec.version}`} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink-3">
        <Badge variant={SPEC_STATUS_TONES[spec.status]}>{SPEC_STATUS_LABELS[spec.status]}</Badge>
        {spec.autoAccepted && <span>accepted automatically</span>}
        {spec.authoredBy && <span>{editedVersionLabel(spec)}</span>}
      </div>
      {spec.reviewText && (
        <div className="rounded-lg bg-blue-wash px-3 py-2 text-[13px] text-ink-2">
          <div className="text-[12px] font-medium text-blue">Requested changes</div>
          <IntentMarkdown noRemote text={spec.reviewText} />
        </div>
      )}
      <h3 className="text-[16px] font-semibold text-ink-1 [text-wrap:balance]">{spec.title}</h3>
      <IntentMarkdown noRemote text={spec.summary} className="text-[13.5px] text-ink-2" />

      <Section title="Repositories, in merge order">
        <div className="overflow-x-auto">
          <table aria-label="Repositories" className="min-w-full border-collapse text-[13px]">
            <thead>
              <tr className="text-left text-ink-4">
                <th className="py-1 pr-3 font-medium">#</th>
                <th className="py-1 pr-3 font-medium">Repository</th>
                <th className="py-1 pr-3 font-medium">Why</th>
                <th className="py-1 pr-3 font-medium">What changes</th>
                <th className="py-1 pr-3 font-medium">Base branch</th>
                <th className="py-1 font-medium">Eligibility</th>
              </tr>
            </thead>
            <tbody>
              {ordered.map((repository, index) => (
                <tr key={repository.key} className="border-t border-border-soft align-top">
                  <td className="py-1.5 pr-3 text-ink-4">{index + 1}</td>
                  <td className="py-1.5 pr-3 font-mono text-[12.5px]">{repository.key}</td>
                  <td className="py-1.5 pr-3">
                    <IntentMarkdown inline noRemote text={repository.reason} />
                  </td>
                  <td className="py-1.5 pr-3">
                    <IntentMarkdown inline noRemote text={repository.changes} />
                  </td>
                  <td className="py-1.5 pr-3">
                    {repository.baseBranch ? (
                      <span className="break-all font-mono text-[12px]">{repository.baseBranch}</span>
                    ) : (
                      <span className="text-ink-4">default branch</span>
                    )}
                  </td>
                  <td className="py-1.5">
                    {repository.eligible ? (
                      'Eligible'
                    ) : (
                      <span className="text-danger-text">Not eligible ({repository.ineligibleReason})</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      {spec.stories && spec.stories.length > 0 && (
        <Section title="Stories, each delivered by its own run">
          <div className="overflow-x-auto">
            <table aria-label="Stories" className="min-w-full border-collapse text-[13px]">
              <thead>
                <tr className="text-left text-ink-4">
                  <th className="py-1 pr-3 font-medium">Story</th>
                  <th className="py-1 pr-3 font-medium">Builds on</th>
                  <th className="py-1 font-medium">Repositories</th>
                </tr>
              </thead>
              <tbody>
                {spec.stories.map((story) => (
                  <tr key={story.key} className="border-t border-border-soft align-top">
                    <td className="py-1.5 pr-3 font-mono text-[12.5px]">{story.key}</td>
                    <td className="py-1.5 pr-3 font-mono text-[12.5px]">{story.dependsOn.join(', ') || '—'}</td>
                    <td className="py-1.5 font-mono text-[12.5px]">{story.repositories.join(', ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}

      {spec.epicDeviations && spec.epicDeviations.length > 0 && (
        <Section title="Departures from the epic’s plan">
          <ul className="list-disc pl-5 text-[13.5px] text-ink-2">
            {spec.epicDeviations.map((deviation) => (
              <li key={deviation.text}>
                {deviation.stories.length > 0 && (
                  <span className="font-mono text-[12.5px]">{deviation.stories.join(', ')}: </span>
                )}
                <IntentMarkdown inline noRemote text={deviation.text} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      {spec.droppedSeeds.length > 0 && (
        <Section title="Named repositories left out">
          <ul className="list-disc pl-5 text-[13.5px] text-ink-2">
            {spec.droppedSeeds.map((seed) => (
              <li key={seed.key}>
                <span className="font-mono text-[12.5px]">{seed.key}</span>:{' '}
                <IntentMarkdown inline noRemote text={seed.reason} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      {spec.candidates.length > 0 && (
        <Section title={labels.candidates ?? 'Candidates for the PRD (open product questions)'}>
          <ul className="list-disc pl-5 text-[13.5px] text-ink-2">
            {spec.candidates.map((candidate) => (
              <li key={candidate.question}>
                <IntentMarkdown inline noRemote text={candidate.question} />
                <span className="text-ink-4"> — blocks: </span>
                <IntentMarkdown inline noRemote text={candidate.blocks} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      {spec.intentReview && (
        <Section
          title={
            spec.intentReviewResult
              ? 'Product rule decisions made by accepting this'
              : 'Product rule decisions you make by accepting this'
          }
        >
          <p className="text-[12.5px] text-ink-4">
            Each rule is shown as it is recorded, not as the run describes it. Recorded as authorized by{' '}
            <span className="break-all font-mono text-[12px]">
              {[
                spec.intentReview.authorizingSource.kind,
                spec.intentReview.authorizingSource.ref,
                spec.intentReview.authorizingSource.localId,
                spec.intentReview.authorizingSource.revision,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            .
          </p>
          <ul aria-label="Product rule decisions" className="flex flex-col gap-2 text-[13.5px] text-ink-2">
            {spec.intentReview.decisions.map((decision, index) => {
              const result = spec.intentReviewResult?.decisions.find((made) => made.decisionIndex === index);
              const subject = (id: string | undefined) => spec.intentReview?.subjects.find((rule) => rule.id === id);
              return (
                <li key={decision.itemId} className="flex flex-col gap-1">
                  <div>
                    <span className="font-medium">{INTENT_ACTION_LABELS[decision.action] ?? decision.action}</span>{' '}
                    <span className="break-all font-mono text-[12.5px]">{decision.itemId}</span>
                    {decision.replacementItemId && (
                      <>
                        {' with '}
                        <span className="break-all font-mono text-[12.5px]">{decision.replacementItemId}</span>
                      </>
                    )}
                    <span className="text-ink-4"> — the run’s reason: </span>
                    <IntentMarkdown inline noRemote text={decision.reason} />
                    {result && (
                      <span className={result.outcome === 'refused' ? 'text-danger-text' : 'text-ink-4'}>
                        {' '}
                        ({result.outcome === 'refused' ? `not made: ${result.error?.message ?? 'refused'}` : 'made'})
                      </span>
                    )}
                  </div>
                  {[subject(decision.itemId), subject(decision.replacementItemId)].map(
                    (rule) =>
                      rule &&
                      // Without the wording, intent or this rule's domain is withheld from the reader; the server then refuses their acceptance too.
                      (rule.statement === undefined ? (
                        <p key={rule.id} className="text-[12.5px] text-ink-4">
                          Your access does not include {rule.id}, so its wording is not shown and you cannot accept this
                          proposal.
                        </p>
                      ) : (
                        <blockquote
                          key={rule.id}
                          aria-label={`Rule ${rule.id} as recorded`}
                          className="rounded-lg bg-surface-2 px-3 py-2 text-[13px]"
                        >
                          <div className="font-medium text-ink-1">{rule.title}</div>
                          <div className="whitespace-pre-wrap">{rule.statement}</div>
                          {/* The decision is on the whole rule, so the rest of it is shown too. */}
                          {rule.body?.length ? <IntentMarkdown noRemote text={rule.body.join('\n')} /> : null}
                          {rule.rationale && <p className="text-ink-3">{rule.rationale}</p>}
                          {(rule.payload != null || rule.appliesWhen?.length) && (
                            <IntentDetails payload={rule.payload} appliesWhen={rule.appliesWhen ?? undefined} />
                          )}
                        </blockquote>
                      )),
                  )}
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      {spec.risks.length > 0 && (
        <Section title="Risks">
          <ul className="list-disc pl-5 text-[13.5px] text-ink-2">
            {spec.risks.map((risk) => (
              <li key={risk}>
                <IntentMarkdown inline noRemote text={risk} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      {spec.assumptions.length > 0 && (
        <Section title="Assumptions">
          <ul className="list-disc pl-5 text-[13.5px] text-ink-2">
            {spec.assumptions.map((assumption) => (
              <li key={assumption}>
                <IntentMarkdown inline noRemote text={assumption} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={labels.proposal ?? 'Specification'}>
        <IntentMarkdown
          noRemote
          block={commentable ? CommentableBlock : undefined}
          text={spec.markdown}
          className={cn(
            'rounded-lg border border-border-soft p-3 text-[13.5px] text-ink-2',
            // Room for the "Comment" control beside each block.
            commentable && 'pr-24',
          )}
        />
      </Section>
    </article>
  );
}

/** What the server takes as the text of a review. */
const REVIEW_TEXT_LIMIT = 20_000;
const QUOTE_LIMIT = 300;

interface BlockComment {
  endLine: number;
  text: string;
}
/** By the first source line of the block each is on. */
type BlockComments = Record<number, BlockComment>;

/** A review not sent yet. It names its version, so it is not carried over to the next proposal. */
export interface ReviewDraft {
  version: number;
  comments: BlockComments;
  feedback: string;
}

const lineRange = (start: number, end: number) => (start === end ? `line ${start}` : `lines ${start}-${end}`);

/**
 * The comments in document order, then the free text. A quoted block is the agent's text, so
 * every line of it is a blockquote line and none can read as the reviewer's remark.
 */
function reviewText(markdown: string, comments: BlockComments, feedback: string): string {
  const source = markdown.split('\n');
  const parts = Object.entries(comments)
    .map(([start, comment]) => ({ start: Number(start), ...comment }))
    .sort((a, b) => a.start - b.start)
    .map(({ start, endLine, text }) => {
      const block = source.slice(start - 1, endLine).join('\n');
      const quote = block.length > QUOTE_LIMIT ? `${block.slice(0, QUOTE_LIMIT)}…` : block;
      return `On ${lineRange(start, endLine)}:\n\n${quote.replace(/^/gm, '> ')}\n\n${text}`;
    });
  if (parts.length === 0) return feedback.trim();
  if (feedback.trim()) parts.push(`General feedback:\n\n${feedback.trim()}`);
  return parts.join('\n\n');
}

const BlockCommentsContext = createContext<{
  comments: BlockComments;
  change: (startLine: number, comment: BlockComment | null) => void;
} | null>(null);

function CommentableBlock({ startLine, endLine, children }: MarkdownBlockProps) {
  const review = useContext(BlockCommentsContext);
  /** The text being typed; null while the block shows its saved comment or none. */
  const [typing, setTyping] = useState<string | null>(null);
  // Each step replaces the control that had the focus, so the one that takes its place gets it.
  const refocus = useRef(false);
  if (!review) return <>{children}</>;
  const saved = review.comments[startLine];
  const lines = lineRange(startLine, endLine);
  const takeFocus = (element: HTMLElement | null) => {
    if (!element || !refocus.current) return;
    refocus.current = false;
    element.focus();
  };
  const step = (next: string | null) => {
    refocus.current = true;
    setTyping(next);
  };
  const save = () => {
    if (!typing?.trim()) return;
    review.change(startLine, { endLine, text: typing.trim() });
    step(null);
  };

  return (
    <div className={cn('group relative', (saved || typing !== null) && 'border-l-2 border-blue pl-2')}>
      {children}
      {typing !== null ? (
        <div className="my-1.5 flex flex-col gap-1.5 rounded-lg bg-blue-wash p-2">
          <Textarea
            ref={takeFocus}
            aria-label={`Comment on ${lines}`}
            value={typing}
            onChange={(event) => setTyping(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) save();
            }}
            placeholder="What should change here?"
            className="min-h-12 bg-surface"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={!typing.trim()} onClick={save}>
              Save comment
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => step(null)}>
              Cancel
            </Button>
            <span className="text-[12px] text-ink-4">Ctrl or ⌘ + Enter saves. It is sent with the review.</span>
          </div>
        </div>
      ) : saved ? (
        <div className="my-1.5 rounded-lg bg-blue-wash px-3 py-2 text-[13px] text-ink-2">
          <div className="text-[12px] font-medium text-blue">Your comment on {lines}, not sent yet</div>
          <p className="whitespace-pre-wrap">{saved.text}</p>
          <div className="mt-1 flex gap-1">
            <Button
              ref={takeFocus}
              type="button"
              size="sm"
              variant="ghost"
              aria-label={`Edit the comment on ${lines}`}
              onClick={() => step(saved.text)}
            >
              Edit
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label={`Remove the comment on ${lines}`}
              onClick={() => {
                refocus.current = true;
                review.change(startLine, null);
              }}
            >
              Remove
            </Button>
          </div>
        </div>
      ) : (
        <button
          ref={takeFocus}
          type="button"
          aria-label={`Comment on ${lines}`}
          onClick={() => step('')}
          className="absolute -right-[5.5rem] top-0 rounded-md border border-border bg-surface px-1.5 py-0.5 text-[12px] text-ink-3 opacity-0 hover:text-ink-1 focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand group-hover:opacity-100 [@media(hover:none)]:opacity-100"
        >
          Comment
        </button>
      )}
    </div>
  );
}

/**
 * The review of the latest proposed version: its comments for the blocks of the document inside,
 * and a bar that stays in view under it. The server refuses anything but that version, so a stale
 * review is told so. `proposal` is the workflow's own noun for what is reviewed; null keeps the
 * scope wording. The draft is the caller's, so it outlives the drawer being closed.
 */
export function ScopeReview({
  wsId,
  runId,
  spec,
  proposal,
  draft,
  onDraftChange,
  bar,
  children,
}: {
  wsId: string;
  runId: string;
  spec: AgentRunSpec;
  proposal: string | null;
  draft: ReviewDraft | null;
  onDraftChange: (draft: ReviewDraft | null) => void;
  /** Off while another version is looked at: the comments are kept, the actions are not offered. */
  bar: boolean;
  children: React.ReactNode;
}) {
  const { version } = spec;
  const queryClient = useQueryClient();
  const feedbackId = useId();
  const current = draft?.version === version ? draft : { version, comments: {}, feedback: '' };
  const { comments, feedback } = current;
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', runId] });
    void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', 'list'] });
  };
  const accept = useMutation({ mutationFn: acceptAgentRunScope, onSuccess: refresh });
  const requestChanges = useMutation({
    mutationFn: requestAgentRunScopeChanges,
    onSuccess: () => {
      onDraftChange(null);
      refresh();
    },
  });
  const busy = accept.isPending || requestChanges.isPending;
  const text = reviewText(spec.markdown, comments, feedback);
  const pending = Object.keys(comments).length;
  const failure = accept.error
    ? errorText(accept.error, 'Failed to accept')
    : requestChanges.error
      ? errorText(requestChanges.error, 'Failed to request changes')
      : null;
  const acceptNow = () => {
    setConfirming(false);
    accept.mutate({ wsId, runId, version });
  };

  return (
    <BlockCommentsContext.Provider
      value={{
        comments,
        change: (startLine, comment) => {
          const { [startLine]: _before, ...others } = comments;
          onDraftChange({ ...current, comments: comment ? { ...others, [startLine]: comment } : others });
        },
      }}
    >
      {children}
      {bar && (
        <section
          aria-label={proposal ? `${proposal} v${version}: accept or request changes` : 'Scope review'}
          className="sticky bottom-0 -mx-4 -mb-4 mt-2 flex flex-col gap-2 border-t border-border bg-surface px-4 py-3"
        >
          <output className="text-[13px] text-ink-2">
            {pending > 0 ? (
              <>
                <b className="font-semibold text-ink-1">{plural(pending, 'comment')}</b> to send. “Request changes”
                sends {pending === 1 ? 'it' : 'them'} to the agent{feedback.trim() ? ' with your general feedback' : ''}
                , and the agent proposes the next version.
              </>
            ) : feedback.trim() ? (
              '“Request changes” sends your general feedback to the agent, and the agent proposes the next version.'
            ) : (
              'Accept this version, or say what should change: comment on a block of the document, or add general feedback.'
            )}
          </output>
          {feedbackOpen && (
            <div className="flex flex-col gap-1">
              <label htmlFor={feedbackId} className="text-[12.5px] text-ink-3">
                General feedback
              </label>
              <Textarea
                id={feedbackId}
                value={feedback}
                onChange={(event) => onDraftChange({ ...current, feedback: event.target.value })}
                placeholder={
                  proposal
                    ? 'What should the agent change?'
                    : 'What should the agent change in the scope or the specification?'
                }
              />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {confirming ? (
              <>
                <span className="text-[13px] text-ink-2">
                  {plural(pending, 'comment is', 'comments are')} not sent to the agent by accepting.
                </span>
                <Button size="sm" disabled={busy} onClick={acceptNow}>
                  Accept without the comments
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                  Keep reviewing
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="sm"
                  variant={text ? 'default' : 'outline'}
                  disabled={!text || text.length > REVIEW_TEXT_LIMIT || busy}
                  onClick={() => requestChanges.mutate({ wsId, runId, version, text })}
                >
                  {requestChanges.isPending ? 'Sending…' : 'Request changes'}
                </Button>
                <Button
                  size="sm"
                  variant={text ? 'outline' : 'default'}
                  disabled={busy}
                  onClick={() => (pending > 0 ? setConfirming(true) : acceptNow())}
                >
                  {accept.isPending ? 'Accepting…' : proposal ? `Accept ${proposal}` : 'Accept scope'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={feedbackOpen}
                  onClick={() => setFeedbackOpen(!feedbackOpen)}
                >
                  {feedbackOpen
                    ? 'Hide general feedback'
                    : feedback.trim()
                      ? 'General feedback (written)'
                      : 'Add general feedback'}
                </Button>
              </>
            )}
            {text.length > REVIEW_TEXT_LIMIT && (
              <span className="text-[13px] text-danger-text">
                With the quoted blocks this is {text.length.toLocaleString('en-US')} characters, and a review holds{' '}
                {REVIEW_TEXT_LIMIT.toLocaleString('en-US')}. Shorten a comment or the feedback.
              </span>
            )}
            {failure && <span className="text-[13px] text-danger-text">{failure}</span>}
          </div>
        </section>
      )}
    </BlockCommentsContext.Provider>
  );
}
