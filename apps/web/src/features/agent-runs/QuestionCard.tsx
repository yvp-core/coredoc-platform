import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';

import { ApiError } from '@/api/client';
import {
  agentRunSettingsQueryOptions,
  answerAgentRunQuestion,
  saveAgentRunAnswer,
  saveAgentRunAnswersInPart,
  setAgentRunQuestionAudience,
} from '@/api/queries/agent-runs';
import { meQueryOptions } from '@/api/queries/me';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHead } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { IntentMarkdown } from '@/features/intent/intent-markdown';
import { formatRelativeTime } from '@/lib/time';
import { plural } from '@coredoc/core/browser/format';

import { durationText } from './agent-run-page';
import { phaseActivity, workflowRuleAdmits } from './agent-run-presentation';
import { blockingChanges, completesRecord } from './answer-slots';
import { isBatch, isLargeRequest, progressText, requestProgress, requestTimes, savedInPart } from './question-counts';
import type { AgentRunAnswerSlot, AgentRunDetail, AgentRunQuestion, AskedQuestion, QuestionAnswer } from './types';

/** One question's draft: chosen labels, free text, and (single choice) whether "Other" is the choice. */
interface Draft {
  labels: string[];
  other: string;
  otherChosen: boolean;
}

const EMPTY: Draft = { labels: [], other: '', otherChosen: false };

/** The questions of one card, each its own block between hairlines. A long link or address wraps inside the card. */
const QUESTION_LIST = 'flex flex-col divide-y divide-border-soft wrap-anywhere';
const QUESTION_BLOCK = 'py-4 first:pt-0 last:pb-0';

/** Memoized: a card of a few hundred questions renders again on every keystroke, and the text never changes. */
const QuestionText = memo(function QuestionText({ text }: { text: string }) {
  return <IntentMarkdown inline noRemote text={text} />;
});

function isAnswered(question: AskedQuestion, draft: Draft): boolean {
  if (question.multiSelect) return draft.labels.length > 0 || draft.other.trim() !== '';
  return draft.otherChosen ? draft.other.trim() !== '' : draft.labels.length === 1;
}

function toAnswer(question: AskedQuestion, draft: Draft): QuestionAnswer {
  const other = draft.other.trim();
  if (!question.multiSelect) return draft.otherChosen ? { labels: [], other } : { labels: draft.labels };
  return other ? { labels: draft.labels, other } : { labels: draft.labels };
}

function QuestionFields({
  question,
  draft,
  onChange,
  freeText,
}: {
  question: AskedQuestion;
  draft: Draft;
  onChange: (draft: Draft) => void;
  /** Repository requests take one of their fixed options only. */
  freeText: boolean;
}) {
  const name = useId();
  const otherId = useId();
  const type = question.multiSelect ? 'checkbox' : 'radio';
  const toggle = (label: string) => {
    if (!question.multiSelect) return onChange({ ...draft, labels: [label], otherChosen: false });
    const labels = draft.labels.includes(label) ? draft.labels.filter((l) => l !== label) : [...draft.labels, label];
    onChange({ ...draft, labels });
  };

  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="flex flex-wrap items-center gap-2 text-[13.5px] text-ink-1">
        <Badge variant="neutral">{question.header}</Badge>
        <QuestionText text={question.question} />
        {question.multiSelect && <span className="whitespace-nowrap text-[12px] text-ink-4">Choose any</span>}
      </legend>
      {question.options.map((option) => (
        <label
          key={option.label}
          className="flex cursor-pointer gap-2 rounded-lg border border-border-soft px-3 py-2 text-[13.5px]"
        >
          <input
            type={type}
            name={name}
            className="mt-1"
            checked={draft.labels.includes(option.label)}
            onChange={() => toggle(option.label)}
          />
          <span className="flex min-w-0 flex-col gap-1">
            <span className="text-ink-1">{option.label}</span>
            <span className="text-ink-3">{option.description}</span>
            {option.preview && (
              // Agent-written; shown as text, never rendered.
              <pre className="overflow-x-auto whitespace-pre-wrap rounded-md bg-surface-2 p-2 font-mono text-[12px] text-ink-3">
                {option.preview}
              </pre>
            )}
          </span>
        </label>
      ))}
      {freeText && (
        <div className="flex items-center gap-2 px-3 text-[13.5px]">
          {!question.multiSelect && (
            <label className="flex shrink-0 items-center gap-2">
              <input
                type="radio"
                name={name}
                checked={draft.otherChosen}
                onChange={() => onChange({ ...draft, labels: [], otherChosen: true })}
              />
              Other
            </label>
          )}
          <label htmlFor={otherId} className="sr-only">
            Other answer
          </label>
          <Input
            id={otherId}
            value={draft.other}
            placeholder={question.multiSelect ? 'Something else (optional)' : 'Your own answer'}
            onChange={(event) =>
              onChange({
                ...draft,
                other: event.target.value,
                ...(question.multiSelect ? {} : { labels: [], otherChosen: true }),
              })
            }
          />
        </div>
      )}
    </fieldset>
  );
}

function OpenQuestion({ wsId, run, open }: { wsId: string; run: AgentRunDetail; open: AgentRunQuestion }) {
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<Draft[]>(() => open.questions.map(() => EMPTY));
  const answer = useMutation({
    mutationFn: answerAgentRunQuestion,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', run.id] });
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', 'list'] });
    },
  });
  const ready = open.questions.every((question, index) => isAnswered(question, drafts[index]!));
  const repositoryRequest = open.kind === 'repository_request';

  return (
    <Card
      role="region"
      aria-label={repositoryRequest ? 'Repository request from the agent' : 'Question from the agent'}
    >
      <CardHead
        title={repositoryRequest ? 'The agent asks to add a repository' : 'The agent is waiting for an answer'}
        sub={
          repositoryRequest
            ? `Asked ${formatRelativeTime(open.askedAt)}, while ${phaseActivity(open.phase)}. Adding it widens the accepted scope; your decision resumes the same session.`
            : `Asked ${formatRelativeTime(open.askedAt)}, while ${phaseActivity(open.phase)}. Your answer resumes the same session.`
        }
      />
      <CardBody>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready) return;
            answer.mutate({
              wsId,
              runId: run.id,
              requestId: open.requestId,
              answers: open.questions.map((question, index) => toAnswer(question, drafts[index]!)),
            });
          }}
        >
          <div className={QUESTION_LIST}>
            {open.questions.map((question, index) => (
              <div key={question.question} className={QUESTION_BLOCK}>
                <QuestionFields
                  question={question}
                  draft={drafts[index]!}
                  onChange={(draft) => setDrafts((current) => current.map((d, i) => (i === index ? draft : d)))}
                  freeText={!repositoryRequest}
                />
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={!ready || answer.isPending}>
              {answer.isPending ? 'Sending…' : repositoryRequest ? 'Send decision' : 'Send answer'}
            </Button>
            {answer.error && (
              <span className="text-[13px] text-danger-text">
                {answer.error instanceof ApiError ? answer.error.message : 'Failed to send the answer'}
              </span>
            )}
          </div>
        </form>
      </CardBody>
    </Card>
  );
}

function draftFromSlot(question: AskedQuestion, slot: QuestionAnswer): Draft {
  const other = slot.other ?? '';
  return {
    labels: slot.labels,
    other,
    otherChosen: !question.multiSelect && slot.labels.length === 0 && other !== '',
  };
}

function slotLine(slot: QuestionAnswer): string {
  return [...slot.labels, ...(slot.other ? [`Other: ${slot.other}`] : [])].join(' · ');
}

/** Marks an answer that holds free text typed instead of, or besides, a chosen option. */
function TypedAnswerBadge({ answer }: { answer: QuestionAnswer | null | undefined }) {
  return answer?.other ? <Badge variant="warn">Typed answer</Badge> : null;
}

const SAVED_MEANWHILE =
  'An answer to this question was saved meanwhile. Keep the saved answer, or save yours to replace it.';
const HANDED_MEANWHILE = 'This question was handed to the consultant meanwhile. Your typed answer was not saved.';

/** Error codes after which the record is reloaded: someone else changed it, or the run ended. */
const RELOAD_CODES = new Set([
  'QUESTION_SLOT_SAVED',
  'QUESTION_SLOTS_CHANGED',
  'RUN_TERMINAL',
  'QUESTION_ALREADY_ANSWERED',
  'RUN_USES_REPOSITORIES',
  'RUN_STATE_CONFLICT',
]);

/**
 * A clarification answered question by question. Each question's answer is saved on its own; the save
 * that fills the last open slot sends all answers to the agent. A question can be handed to the
 * workspace's consultant while it has no saved answer, and taken back.
 */
type OpenDraft = (version: number) => void;

/** The draft the agent saved before it asked: the person reads it beside the question. */
function DraftLink({ question, onOpenDraft }: { question: AgentRunQuestion; onOpenDraft: OpenDraft }) {
  const version = question.draftVersion;
  if (version == null) return null;
  return (
    <button
      type="button"
      onClick={() => onOpenDraft(version)}
      className="self-start text-[13px] text-blue hover:underline"
    >
      Draft v{version}
    </button>
  );
}

/** The date and time of a request's event, in the reader's locale. */
function onDate(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** When the request was asked and last answered, and how long it has waited or did wait. */
function RequestTimes({ question }: { question: AgentRunQuestion }) {
  const { askedAt, lastSavedAt, waitedSeconds } = requestTimes(question, new Date());
  const open = question.state === 'open';
  return (
    <p className="text-[12.5px] text-ink-4">
      {[
        `Asked ${onDate(askedAt)}`,
        ...(lastSavedAt ? [`last answer saved ${onDate(lastSavedAt)}`] : []),
        ...(waitedSeconds === null ? [] : [`${open ? 'waiting' : 'waited'} ${durationText(waitedSeconds)}`]),
      ].join(' · ')}
    </p>
  );
}

/**
 * One open question's form. Memoized with stable handlers: a card of a few hundred questions keeps
 * every draft, so a keystroke in one form would otherwise render them all again.
 */
const QuestionForm = memo(function QuestionForm({
  question,
  index,
  draft,
  saved,
  notice,
  isLast,
  only,
  blocked,
  blockedBy,
  busy,
  saving,
  canHandOver,
  onDraft,
  onSave,
  onKeep,
  onHandOver,
}: {
  question: AgentRunQuestion['questions'][number];
  index: number;
  draft: Draft;
  /** The question has a saved answer, which this form changes. */
  saved: boolean;
  notice: string | null;
  /** Saving this one sends all answers to the agent. */
  isLast: boolean;
  /** The request's only question. */
  only: boolean;
  /** How many other questions are being changed, which holds the last one back; `blockedBy` names the first. */
  blocked: number;
  blockedBy: string | null;
  busy: boolean;
  saving: boolean;
  canHandOver: boolean;
  onDraft: (index: number, draft: Draft) => void;
  onSave: (index: number, answer: QuestionAnswer, final: boolean) => void;
  onKeep: (index: number) => void;
  onHandOver: (index: number) => void;
}) {
  const ready = isAnswered(question, draft);
  const final = isLast && blocked === 0;
  return (
    // The form's own fieldset is the question's group, named by its topic and text.
    <div className={QUESTION_BLOCK}>
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready || busy || blocked > 0) return;
          onSave(index, toAnswer(question, draft), final);
        }}
      >
        {question.returnNote && (
          <p className="text-[13px] text-ink-2">The consultant returned this question: {question.returnNote}</p>
        )}
        <QuestionFields question={question} draft={draft} onChange={(next) => onDraft(index, next)} freeText />
        {isLast && (
          <p className="text-[12.5px] text-warn-text">
            {only
              ? 'Saving sends this answer to the agent. It cannot be changed afterwards.'
              : 'This is the last open question. Saving it sends all answers to the agent; they cannot be changed afterwards.'}
          </p>
        )}
        {blocked > 0 && (
          <p className="text-[12.5px] text-ink-3">
            {blocked === 1
              ? `Finish or cancel the change to “${blockedBy}” first.`
              : 'Finish or cancel the changes to the other questions first.'}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={!ready || busy || blocked > 0}>
            {saving ? 'Saving…' : final ? 'Save and send' : 'Save answer'}
          </Button>
          {saved ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-label={`Keep saved answer: ${question.header}`}
              onClick={() => onKeep(index)}
            >
              Keep saved answer
            </Button>
          ) : canHandOver ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              aria-label={`Hand to consultant: ${question.header}`}
              onClick={() => onHandOver(index)}
            >
              Hand to consultant
            </Button>
          ) : null}
        </div>
        {notice && (
          <p role="alert" className="text-[13px] text-danger-text">
            {notice}
          </p>
        )}
      </form>
    </div>
  );
});

/**
 * Hands the answered questions of an open round to the run before the rest is answered. The person
 * confirms it first: the open questions leave the page with it. The server admits whoever may both
 * answer the workflow's runs and start the workflow; the button is not shown to a person the
 * workspace's rules are known to refuse. When the rules cannot be read, the server's refusal says so.
 */
function SaveInPart({
  wsId,
  workflowId,
  answered,
  unanswered,
  confirming,
  busy,
  pending,
  error,
  onConfirming,
  onConfirm,
}: {
  wsId: string;
  workflowId: string;
  answered: number;
  unanswered: number;
  confirming: boolean;
  busy: boolean;
  pending: boolean;
  error: string | null;
  onConfirming: (confirming: boolean) => void;
  onConfirm: () => void;
}) {
  const settings = useQuery(agentRunSettingsQueryOptions(wsId));
  const { data: me } = useQuery(meQueryOptions);
  // The buttons replace one another, so the keyboard's place moves with them: to the choice that changes
  // nothing when the confirmation opens, and back to the button that opened it when it closes.
  const opener = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  const confirmationId = useId();
  useEffect(() => {
    if (confirming) keep.current?.focus();
    else if (wasConfirming.current) opener.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  const role = me?.workspaces.find((workspace) => workspace.id === wsId)?.role;
  if (settings.isPending || !me || role === undefined) return null;
  const user = { id: me.user.id, role };
  const refused =
    settings.data &&
    !(
      workflowRuleAdmits(settings.data.workflowResponders[workflowId], user) &&
      workflowRuleAdmits(settings.data.workflowAccess[workflowId], user)
    );
  if (refused) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-[13px]">
      {confirming ? (
        <>
          <span id={confirmationId} className="text-ink-2">
            Hand the {plural(answered, 'answered question', 'answered questions')} to the run now?{' '}
            {unanswered === 1
              ? 'The 1 open question leaves this page while the run works and returns when the run asks it again.'
              : `The ${unanswered} open questions leave this page while the run works and return when the run asks them again.`}{' '}
            An answer typed but not saved is not handed over.
          </span>
          <Button type="button" size="sm" aria-describedby={confirmationId} disabled={busy} onClick={onConfirm}>
            {pending ? 'Handing over…' : 'Hand over the answers'}
          </Button>
          <Button
            ref={keep}
            type="button"
            size="sm"
            variant="ghost"
            aria-describedby={confirmationId}
            disabled={busy}
            onClick={() => onConfirming(false)}
          >
            Keep waiting
          </Button>
        </>
      ) : (
        <Button
          ref={opener}
          type="button"
          size="sm"
          variant="outline"
          disabled={answered === 0 || busy}
          onClick={() => onConfirming(true)}
        >
          Save the answers so far
        </Button>
      )}
      {error && (
        <span role="alert" className="text-danger-text">
          {error}
        </span>
      )}
    </div>
  );
}

function ClarificationCard({
  wsId,
  run,
  open,
  onOpenDraft,
  onClosedUnsaved,
}: {
  wsId: string;
  run: AgentRunDetail;
  open: AgentRunQuestion;
  onOpenDraft: OpenDraft;
  onClosedUnsaved: ClosedUnsaved;
}) {
  const queryClient = useQueryClient();
  const detailKey = ['ws', wsId, 'agent-runs', run.id] as const;
  const [drafts, setDrafts] = useState<Draft[]>(() => open.questions.map(() => EMPTY));
  const [editing, setEditing] = useState<boolean[]>(() => open.questions.map(() => false));
  const [notices, setNotices] = useState<(string | null)[]>(() => open.questions.map(() => null));
  const setAt = <T,>(set: (update: (all: T[]) => T[]) => void, index: number, value: T) =>
    set((all) => all.map((current, i) => (i === index ? value : current)));

  const slots: (AgentRunAnswerSlot | null)[] = open.questions.map((_, i) => open.slots?.[i] ?? null);
  const saved = slots.map((slot) => slot !== null);
  const changing = open.questions.map((_, i) => saved[i]! && editing[i]!);

  const onDone = (data: AgentRunDetail) => {
    queryClient.setQueryData(detailKey, data);
    void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs', 'list'] });
  };
  const onFailed = (index: number, action: string) => (error: unknown) => {
    const reason = error instanceof ApiError ? error.message : 'the connection failed. Try again.';
    setAt(setNotices, index, `${action}: ${reason}`);
    if (error instanceof ApiError && (error.status === 404 || (error.code && RELOAD_CODES.has(error.code)))) {
      void queryClient.invalidateQueries({ queryKey: detailKey });
    }
  };
  // Questions whose next change of state comes from this member's own save or hand-over.
  const ours = useRef(new Set<number>());
  const save = useMutation({
    mutationFn: saveAgentRunAnswer,
    onMutate: async ({ index }) => {
      setAt(setNotices, index, null);
      await queryClient.cancelQueries({ queryKey: detailKey });
    },
    onSuccess: (data, { index }) => {
      if (!saved[index]) ours.current.add(index);
      setAt(setEditing, index, false);
      setAt(setDrafts, index, EMPTY);
      onDone(data);
    },
    onError: (error, { index }) => onFailed(index, 'Not saved')(error),
  });
  const audience = useMutation({
    mutationFn: setAgentRunQuestionAudience,
    onMutate: async ({ index }) => {
      setAt(setNotices, index, null);
      await queryClient.cancelQueries({ queryKey: detailKey });
    },
    onSuccess: (data, { index }) => {
      ours.current.add(index);
      onDone(data);
    },
    onError: (error, { index }) => onFailed(index, 'Not changed')(error),
  });
  const [confirmingPart, setConfirmingPart] = useState(false);
  const part = useMutation({
    mutationFn: saveAgentRunAnswersInPart,
    onMutate: () => queryClient.cancelQueries({ queryKey: detailKey }),
    onSuccess: (data) => {
      // The confirmation said that what is typed and not saved stays behind.
      closedHere.current = true;
      onDone(data);
    },
    onError: (error) => {
      setConfirmingPart(false);
      if (error instanceof ApiError && (error.status === 404 || (error.code && RELOAD_CODES.has(error.code)))) {
        void queryClient.invalidateQueries({ queryKey: detailKey });
      }
    },
  });
  const busy = save.isPending || audience.isPending || part.isPending;
  // The card goes when its request closes. What this member typed and did not save goes with it, so the
  // topics are handed to the conversation, which says so on the closed request.
  const closedHere = useRef(false);
  const typedIn = useRef<string[]>([]);
  typedIn.current = open.questions.flatMap((question, index) => {
    const draft = drafts[index] ?? EMPTY;
    return draft.labels.length > 0 || draft.other.trim() !== '' ? [question.header] : [];
  });
  const closedUnsaved = useRef(onClosedUnsaved);
  closedUnsaved.current = onClosedUnsaved;
  useEffect(
    () => () => {
      if (!closedHere.current && typedIn.current.length > 0) closedUnsaved.current(open.requestId, typedIn.current);
    },
    [open.requestId],
  );
  // Only a run that works on no repository has questions a consultant can answer.
  const canHandOver = run.workflow.repositories === 'none';
  const ids = useId();
  const headerId = (index: number) => `${ids}-q${index}`;
  const large = isLargeRequest(open.questions.length);
  const [unansweredOnly, setUnansweredOnly] = useState(false);
  // Stable, so typing in one question's form leaves the forms of the others as they are.
  const onDraft = useCallback(
    (index: number, draft: Draft) => setDrafts((all) => all.map((current, i) => (i === index ? draft : current))),
    [],
  );
  const { mutate: saveAnswer } = save;
  const { mutate: handOver } = audience;
  const { requestId } = open;
  const runId = run.id;
  const onSave = useCallback(
    (index: number, answer: QuestionAnswer, final: boolean) =>
      saveAnswer({ wsId, runId, requestId, index, answer, final }),
    [saveAnswer, wsId, runId, requestId],
  );
  const onKeep = useCallback((index: number) => {
    const at =
      <T,>(value: T) =>
      (all: T[]) =>
        all.map((current, i) => (i === index ? value : current));
    setEditing(at(false));
    setDrafts(at(EMPTY));
    setNotices(at<string | null>(null));
  }, []);
  const onHandOver = useCallback(
    (index: number) => handOver({ wsId, runId, requestId, index, audience: 'consultant' }),
    [handOver, wsId, runId, requestId],
  );

  // Someone else saved or handed over a question this member was typing in: say so instead of hiding the draft.
  const stateKey = open.questions
    .map((q, i) => `${saved[i] ? 's' : 'o'}${q.audience === 'consultant' ? 'c' : 't'}`)
    .join(',');
  const stateBefore = useRef(stateKey.split(','));
  // biome-ignore lint/correctness/useExhaustiveDependencies: reacts to the questions' saved and audience states changing.
  useEffect(() => {
    const now = stateKey.split(',');
    now.forEach((cell, i) => {
      const was = stateBefore.current[i];
      if (!was || was === cell) return;
      const mine = ours.current.delete(i);
      const draft = drafts[i] ?? EMPTY;
      const typed = draft.labels.length > 0 || draft.other.trim() !== '';
      if (mine || !typed) return;
      if (was[0] === 'o' && cell[0] === 's') {
        setAt(setEditing, i, true);
        setAt(setNotices, i, SAVED_MEANWHILE);
      } else if (was[1] === 't' && cell[1] === 'c') {
        setAt(setDrafts, i, EMPTY);
        setAt(setNotices, i, HANDED_MEANWHILE);
      }
    });
    stateBefore.current = now;
  }, [stateKey]);

  return (
    <Card role="region" aria-label="Question from the agent">
      <CardHead
        title={open.label || 'The agent is waiting for an answer'}
        sub={`Asked ${formatRelativeTime(open.askedAt)}, while ${phaseActivity(open.phase)}. Each answer is saved on its own; the session resumes once every question has one.`}
      />
      <CardBody className="flex flex-col gap-4">
        <DraftLink question={open} onOpenDraft={onOpenDraft} />
        {large && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px]">
            <output className="font-medium text-ink-1">{progressText(requestProgress(open))}</output>
            <label className="flex items-center gap-2 text-ink-2">
              <input
                type="checkbox"
                checked={unansweredOnly}
                onChange={(event) => setUnansweredOnly(event.target.checked)}
              />
              Unanswered only
            </label>
          </div>
        )}
        {large && <RequestTimes question={open} />}
        {isBatch(open) && open.questions.length > 1 && (
          <SaveInPart
            wsId={wsId}
            workflowId={run.workflow.id}
            answered={saved.filter(Boolean).length}
            unanswered={saved.filter((one) => !one).length}
            confirming={confirmingPart}
            busy={busy}
            pending={part.isPending}
            error={
              part.error
                ? `Not handed over: ${part.error instanceof ApiError ? part.error.message : 'the connection failed. Try again.'}`
                : null
            }
            onConfirming={(confirming) => {
              part.reset();
              setConfirmingPart(confirming);
            }}
            onConfirm={() => part.mutate({ wsId, runId, requestId })}
          />
        )}
        <div className={QUESTION_LIST}>
          {open.questions.map((question, index) => {
            const slot = slots[index];
            const forConsultant = question.audience === 'consultant';
            const notice = notices[index];
            // A saved answer being changed, or one with something to tell, stays in view.
            if (large && unansweredOnly && slot && !editing[index] && !notice) return null;
            const header = (
              <div className="flex flex-wrap items-center gap-2 text-[13.5px] text-ink-1">
                <Badge variant="neutral" id={headerId(index)}>
                  {question.header}
                </Badge>
                {canHandOver && (
                  <Badge variant={forConsultant ? 'replace' : 'info'}>{forConsultant ? 'Consultant' : 'Team'}</Badge>
                )}
                <QuestionText text={question.question} />
              </div>
            );
            const returnLine = question.returnNote && (
              <p className="text-[13px] text-ink-2">The consultant returned this question: {question.returnNote}</p>
            );
            const noticeLine = notice && (
              <p role="alert" className="text-[13px] text-danger-text">
                {notice}
              </p>
            );

            if (slot && !editing[index]) {
              return (
                // biome-ignore lint/a11y/useSemanticElements: a labelled group of an answer and its actions, no form fields.
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: questions are a fixed list and their text can repeat.
                  key={index}
                  role="group"
                  aria-labelledby={headerId(index)}
                  className={`flex flex-col gap-1.5 ${QUESTION_BLOCK}`}
                >
                  {header}
                  {returnLine}
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-1">
                    <span>
                      <span className="text-ink-3">Saved answer: </span>
                      {slotLine(slot)}
                    </span>
                    <TypedAnswerBadge answer={slot} />
                  </p>
                  <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink-4">
                    <span>
                      Saved
                      {slot.answeredBy?.email ? ` by ${slot.answeredBy.email}` : ''}
                      {slot.answeredAt ? ` ${formatRelativeTime(slot.answeredAt)}` : ''}
                      {forConsultant ? ' · consultant question' : ''}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      aria-label={`Change: ${question.header}`}
                      onClick={() => {
                        setAt(setDrafts, index, draftFromSlot(question, slot));
                        setAt(setEditing, index, true);
                        setAt(setNotices, index, null);
                      }}
                    >
                      Change
                    </Button>
                  </div>
                  {noticeLine}
                </div>
              );
            }

            if (!slot && forConsultant) {
              return (
                // biome-ignore lint/a11y/useSemanticElements: a labelled group of an answer and its actions, no form fields.
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: questions are a fixed list and their text can repeat.
                  key={index}
                  role="group"
                  aria-labelledby={headerId(index)}
                  className={`flex flex-col gap-1.5 ${QUESTION_BLOCK}`}
                >
                  {header}
                  <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-3">
                    <span>Handed to the consultant; waiting for their answer.</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      aria-label={`Take back: ${question.header}`}
                      onClick={() =>
                        audience.mutate({ wsId, runId: run.id, requestId: open.requestId, index, audience: null })
                      }
                    >
                      Take back
                    </Button>
                  </div>
                  {noticeLine}
                </div>
              );
            }

            const isLast = !slot && completesRecord(saved, index);
            const blockedBy = isLast ? blockingChanges(open.questions, changing, index).map((q) => q.header) : [];
            return (
              <QuestionForm
                // biome-ignore lint/suspicious/noArrayIndexKey: questions are a fixed list and their text can repeat.
                key={index}
                question={question}
                index={index}
                draft={drafts[index]!}
                saved={slot !== null}
                notice={notice ?? null}
                isLast={isLast}
                only={open.questions.length === 1}
                blocked={blockedBy.length}
                blockedBy={blockedBy[0] ?? null}
                busy={busy}
                saving={save.isPending && save.variables?.index === index}
                canHandOver={canHandOver}
                onDraft={onDraft}
                onSave={onSave}
                onKeep={onKeep}
                onHandOver={onHandOver}
              />
            );
          })}
        </div>
      </CardBody>
    </Card>
  );
}

/** A repository request is decided at once; a clarification is answered question by question. */
export function QuestionCard({
  wsId,
  run,
  question,
  onOpenDraft,
  onClosedUnsaved,
}: {
  wsId: string;
  run: AgentRunDetail;
  question: AgentRunQuestion;
  onOpenDraft: OpenDraft;
  onClosedUnsaved: ClosedUnsaved;
}) {
  return question.kind === 'repository_request' ? (
    <OpenQuestion key={question.requestId} wsId={wsId} run={run} open={question} />
  ) : (
    <ClarificationCard
      key={question.requestId}
      wsId={wsId}
      run={run}
      open={question}
      onOpenDraft={onOpenDraft}
      onClosedUnsaved={onClosedUnsaved}
    />
  );
}

/** Told once when a clarification's card closes while this member has typed answers it did not save: their topics. */
export type ClosedUnsaved = (requestId: string, topics: string[]) => void;

/** What became of answers a member had typed and not saved when the request closed under them. */
function UnsavedNotice({ question, topics }: { question: AgentRunQuestion; topics: string[] }) {
  const typed = `What you typed for ${plural(topics.length, 'question')} was not saved (${topics.slice(0, 5).join(', ')}${topics.length > 5 ? ', …' : ''}).`;
  return (
    <p role="alert" className="text-[13px] text-danger-text">
      {savedInPart(question)
        ? `The saved answers of this request were handed to the run meanwhile. ${typed} The run asks a question again if it still needs its answer.`
        : `This request was closed meanwhile. ${typed}`}
    </p>
  );
}

const RESOLUTION: Record<Exclude<AgentRunQuestion['state'], 'open'>, string> = {
  answered: 'Answered',
  auto_answered: 'Answered automatically (assume policy)',
  cancelled: 'Cancelled: the run ended',
};

/** How a closed request ended, and for one that people answered, when it was asked and how long it waited. */
function Resolution({ question }: { question: AgentRunQuestion }) {
  if (question.state === 'open') return null;
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-[12.5px] text-ink-4">
        {savedInPart(question) ? 'Handed to the run in part' : RESOLUTION[question.state]}
        {question.answeredAt ? ` ${formatRelativeTime(question.answeredAt)}` : ''}
      </p>
      {question.kind === 'clarification' &&
        question.state !== 'auto_answered' &&
        isLargeRequest(question.questions.length) && <RequestTimes question={question} />}
    </div>
  );
}

/**
 * Folded: each question shows its topic and the answer given; the question's full text and its
 * options open with one control for the card.
 */
export function AnsweredQuestion({
  question,
  onOpenDraft,
  unsaved,
}: {
  question: AgentRunQuestion;
  onOpenDraft: OpenDraft;
  /** Topics of the answers this member had typed and not saved when the request closed. */
  unsaved?: string[];
}) {
  const [expanded, setExpanded] = useState(false);
  const notice = unsaved && unsaved.length > 0 ? <UnsavedNotice question={question} topics={unsaved} /> : null;
  const detailsId = useId();
  const large = isLargeRequest(question.questions.length);
  const inPart = savedInPart(question);
  // A long round stays one line in the conversation until someone asks for its answers.
  const [listed, setListed] = useState(!large);
  if (!listed) {
    return (
      <div className="flex flex-col gap-1.5">
        {notice}
        <DraftLink question={question} onOpenDraft={onOpenDraft} />
        <p className="text-[13px] text-ink-1">
          {question.questions.length} questions
          {question.state === 'auto_answered' ? '' : ` · ${progressText(requestProgress(question))}`}
        </p>
        <Resolution question={question} />
        <button
          type="button"
          onClick={() => setListed(true)}
          className="self-start text-[12.5px] text-blue hover:underline"
        >
          Show the answers
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {notice}
      <DraftLink question={question} onOpenDraft={onOpenDraft} />
      <div id={detailsId} className={QUESTION_LIST}>
        {question.questions.map((asked, index) => {
          const answer = question.answers?.[index] ?? null;
          const slot = question.slots?.[index];
          const given = answer ? slotLine(answer) : '';
          // A round handed to the run in part: this question had no answer then.
          const unanswered = inPart && !slot;
          return (
            <div key={asked.question} className={`flex flex-col gap-1.5 ${QUESTION_BLOCK}`}>
              <div className="flex flex-wrap items-center gap-2 text-[13.5px] text-ink-1">
                <Badge variant="neutral">{asked.header}</Badge>
                {expanded ? (
                  <QuestionText text={asked.question} />
                ) : (
                  <span className="text-[13px]">
                    <span className="text-ink-3">Answer: </span>
                    {unanswered ? (
                      <span className="text-ink-4">not answered</span>
                    ) : (
                      given || <span className="text-ink-4">none</span>
                    )}
                  </span>
                )}
                <TypedAnswerBadge answer={answer} />
              </div>
              {expanded && (
                <ul aria-label={`Options: ${asked.header}`} className="flex flex-col gap-1 text-[13px]">
                  {asked.options.map((option) => {
                    const picked = answer?.labels.includes(option.label) ?? false;
                    return (
                      <li
                        key={option.label}
                        aria-current={picked ? 'true' : undefined}
                        className={
                          picked
                            ? 'rounded-md border border-brand bg-brand-wash px-2 py-1 font-medium text-brand-text'
                            : 'rounded-md border border-border-soft px-2 py-1 text-ink-3'
                        }
                      >
                        {option.label}
                      </li>
                    );
                  })}
                  {answer?.other && (
                    <li
                      aria-current="true"
                      className="rounded-md border border-brand bg-brand-wash px-2 py-1 text-brand-text"
                    >
                      <span className="font-medium">Other: </span>
                      {answer.other}
                    </li>
                  )}
                </ul>
              )}
              {expanded && unanswered && <p className="text-[12.5px] text-ink-4">Not answered</p>}
              {slot?.answeredAt && (
                <p className="text-[12.5px] text-ink-4">
                  Answered
                  {slot.answeredBy?.email ? ` by ${slot.answeredBy.email}` : ''}
                  {` on ${onDate(slot.answeredAt)}`}
                </p>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Resolution question={question} />
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((open) => !open)}
          className="text-[12.5px] text-blue hover:underline"
        >
          {expanded
            ? 'Hide the questions and options'
            : question.questions.length === 1
              ? 'Show the question and options'
              : 'Show the questions and options'}
        </button>
      </div>
    </div>
  );
}
