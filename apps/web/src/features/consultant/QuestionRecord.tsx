import { useMutation, useQueryClient } from '@tanstack/react-query';
import { BookmarkCheck, Check, ChevronDown, Clock, Minus, Pencil, TriangleAlert } from 'lucide-react';
import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { ApiError } from '@/api/client';
import {
  type ConsultantQuestionRecord,
  consultantRunQuestionsQueryOptions,
  leftUnanswered,
  returnConsultantQuestion,
  saveConsultantAnswer,
} from '@/api/queries/consultant-runs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import type { AskedQuestion, QuestionAnswer } from '@/features/agent-runs/types';
import { IntentMarkdown } from '@/features/intent/intent-markdown';
import { formatRelativeTime } from '@/lib/time';

import {
  type AnswerDraft,
  EMPTY_DRAFT,
  chooseOption,
  draftFromAnswer,
  hasInput,
  isAnswered,
  isSelected,
  ownAnswerSent,
  returnToOwnAnswer,
  toAnswer,
  writeOwnAnswer,
} from './answer-draft';
import { blockingChanges, completesRecord } from '@/features/agent-runs/answer-slots';

import type { PageStore } from './page-store';

export function When({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={new Date(iso).toLocaleString()}>
      {formatRelativeTime(iso)}
    </time>
  );
}

/** `skipped`: the record's answers were handed on before this question had one (`leftUnanswered`). */
type TileState = 'waiting' | 'editing' | 'saved' | 'answered' | 'skipped' | 'cancelled';

const PILL = {
  waiting: { label: 'Waiting for an answer', variant: 'warn', Icon: Clock },
  saved: { label: 'Saved', variant: 'info', Icon: BookmarkCheck },
  editing: { label: 'Saved, being changed', variant: 'info', Icon: Pencil },
  answered: { label: 'Answered', variant: 'ok', Icon: Check },
  skipped: { label: 'Not answered', variant: 'neutral', Icon: Minus },
  cancelled: { label: 'Closed without an answer', variant: 'err', Icon: TriangleAlert },
} as const;

const OWN_ANSWER_MAX = 4000;

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

function Marker({ selected, square, live }: { selected: boolean; square: boolean; live: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`mt-px grid size-[18px] shrink-0 place-items-center border-[1.5px] ${square ? 'rounded-[5px]' : 'rounded-full'} ${
        selected
          ? 'border-brand-text bg-brand-text text-white'
          : live
            ? 'border-ink-4 bg-surface'
            : 'border-axis bg-surface'
      }`}
    >
      {selected && <Check className="size-[11px]" strokeWidth={3.5} />}
    </span>
  );
}

function Preview({ label, text }: { label: string; text: string }) {
  return (
    // Agent-written, so shown as text; whitespace-pre keeps aligned columns, scrolling sideways in the box.
    <section
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard needs focus to scroll the preview.
      tabIndex={0}
      aria-label={`Example for ${label}`}
      className="mt-1 overflow-x-auto rounded-lg border border-border-soft bg-surface-2"
    >
      <pre className="w-max whitespace-pre px-3 py-2.5 font-mono text-[12px] leading-[1.55] text-ink-2">{text}</pre>
    </section>
  );
}

const ROW = 'flex gap-2.5 rounded-[10px] border px-3 py-2.5';
const ROW_SELECTED = 'border-brand/45 bg-brand-wash';

function OptionsView({ question, answer }: { question: AskedQuestion; answer: QuestionAnswer | undefined }) {
  return (
    <div className="flex flex-col gap-3">
      <ul aria-label={`Options: ${question.header}`} className="flex flex-col gap-2">
        {question.options.map((option, index) => {
          const chosen = answer?.labels.includes(option.label) ?? false;
          return (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: options are a fixed list and their labels can repeat.
              key={index}
              className={`${ROW} ${chosen ? ROW_SELECTED : 'border-border-soft bg-surface'}`}
            >
              <Marker selected={chosen} square={question.multiSelect} live={false} />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13.5px] font-medium text-ink-1">{option.label}</span>
                  {chosen && (
                    <Badge variant="ok" className="font-medium">
                      Chosen
                    </Badge>
                  )}
                </div>
                <span className="text-[13.5px] leading-[1.45] text-ink-2">{option.description}</span>
                {option.preview && <Preview label={option.label} text={option.preview} />}
              </div>
            </li>
          );
        })}
      </ul>
      {answer?.other && (
        <div className="flex flex-col gap-1 rounded-[10px] border border-brand/30 bg-brand-wash px-3 py-2.5">
          <span className="text-[11.5px] font-medium text-brand-text">Own answer</span>
          <span className="text-[13.5px] leading-[1.45] text-ink-1">{answer.other}</span>
        </div>
      )}
    </div>
  );
}

function OptionsForm({
  question,
  questionId,
  draft,
  disabled,
  locked,
  onChange,
}: {
  question: AskedQuestion;
  questionId: string;
  draft: AnswerDraft;
  disabled: boolean;
  /** A saved answer: the same layout, every control locked until Change. */
  locked: boolean;
  onChange: (draft: AnswerDraft) => void;
}) {
  const ids = useId();
  const ownId = `${ids}-own`;
  const ownHintId = `${ids}-own-hint`;
  const ownSent = ownAnswerSent(question, draft);
  const ownSetAside = !question.multiSelect && draft.use === 'options' && draft.other.trim() !== '';
  return (
    <fieldset className="flex min-w-0 flex-col gap-3" aria-labelledby={questionId} disabled={disabled || locked}>
      <div className="flex flex-col gap-2">
        {question.options.map((option, index) => {
          const selected = isSelected(question, draft, option.label);
          const labelId = `${ids}-${index}-label`;
          const descriptionId = `${ids}-${index}-description`;
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: options are a fixed list and their labels can repeat.
              key={index}
              className={`${ROW} flex-col gap-1 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-brand ${
                selected
                  ? ROW_SELECTED
                  : locked
                    ? 'border-border-soft bg-surface'
                    : 'border-border-soft bg-surface hover:border-border hover:bg-surface-2'
              }`}
            >
              <label
                className={`relative -mx-3 -mt-2.5 flex min-h-11 cursor-pointer gap-2.5 px-3 pt-2.5 has-[:disabled]:cursor-default ${
                  option.preview ? '' : '-mb-2.5 pb-2.5'
                }`}
              >
                <input
                  type={question.multiSelect ? 'checkbox' : 'radio'}
                  name={ids}
                  className="sr-only"
                  checked={selected}
                  aria-labelledby={labelId}
                  aria-describedby={descriptionId}
                  onChange={() => onChange(chooseOption(question, draft, option.label))}
                />
                <Marker selected={selected} square={question.multiSelect} live />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span id={labelId} className="text-[13.5px] font-medium text-ink-1">
                    {option.label}
                  </span>
                  <span id={descriptionId} className="text-[13.5px] leading-[1.45] text-ink-2">
                    {option.description}
                  </span>
                </span>
              </label>
              {/* Outside the label, so selecting or scrolling the example never changes the choice. */}
              {option.preview && (
                <div className="pl-7">
                  <Preview label={option.label} text={option.preview} />
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div
        className={`flex flex-col gap-1.5 rounded-[10px] border px-3 py-2.5 transition-colors ${
          ownSent ? 'border-brand/30 bg-brand-wash' : 'border-border-soft bg-surface'
        }`}
      >
        <label
          htmlFor={ownId}
          className={`text-[11.5px] font-medium ${ownSetAside ? 'text-ink-3' : 'text-brand-text'}`}
        >
          Own answer
        </label>
        <Textarea
          id={ownId}
          rows={2}
          maxLength={OWN_ANSWER_MAX}
          value={draft.other}
          aria-describedby={ownSetAside ? ownHintId : undefined}
          placeholder={
            question.multiSelect ? 'Add something the options leave out (optional)' : 'Or write your own answer'
          }
          className={`bg-surface ${ownSetAside ? 'text-ink-3' : ''}`}
          // A click (or typing) brings back a set-aside text; focus alone must not, so tabbing past is safe.
          onPointerDown={() => onChange(returnToOwnAnswer(question, draft))}
          onChange={(event) => onChange(writeOwnAnswer(question, draft, event.target.value))}
        />
        {ownSetAside && (
          <span id={ownHintId} className="text-[12px] text-ink-3">
            Not sent while an option is chosen. Click or type in the box to send it instead.
          </span>
        )}
      </div>
    </fieldset>
  );
}

function Notice({ text }: { text: string }) {
  return (
    <p role="alert" className="flex items-start gap-1.5 text-[13px] text-danger-text">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      {text}
    </p>
  );
}

function answerLine(answer: QuestionAnswer): string {
  return [...answer.labels, ...(answer.other ? [`Own answer: ${answer.other}`] : [])].join(' · ');
}

function QuestionTile({
  record,
  index,
  question,
  state,
  expanded,
  onToggle,
  answer,
  draft,
  onDraft,
  onSubmit,
  onChange,
  onKeep,
  onReturn,
  saving,
  notice,
  othersUnsaved,
  teamOpen,
  blockedBy,
  announcement,
}: {
  record: ConsultantQuestionRecord;
  /** The question's index in the record. */
  index: number;
  question: AskedQuestion;
  state: TileState;
  expanded: boolean;
  onToggle: () => void;
  /** The answer saved on the server, or the final one. */
  answer: QuestionAnswer | undefined;
  draft: AnswerDraft;
  onDraft: (draft: AnswerDraft) => void;
  onSubmit: () => void;
  onChange: () => void;
  onKeep: () => void;
  /** Hands the question back to the team; offered only while it has no saved answer. */
  onReturn: (note: string) => void;
  saving: boolean;
  notice: string | null;
  /** Other questions of the record for the consultant with no answer saved on the server. */
  othersUnsaved: number;
  /** Questions of the record answered by the team that have no saved answer yet. */
  teamOpen: number;
  /** Headers of other questions being changed; the last question cannot be sent until they are done. */
  blockedBy: string[];
  /** Read out politely after Submit or Change, which move focus within the tile. */
  announcement: string;
}) {
  const ids = useId();
  const questionId = `${ids}-question`;
  const bodyId = `${ids}-body`;
  const reasonId = `${ids}-reason`;
  const pill = PILL[state];
  const ready = isAnswered(question, draft);
  const last = state === 'waiting' && othersUnsaved === 0 && teamOpen === 0;
  // The consultant's part is done after this one, but the team still has questions of the group open.
  const restWithTeam = state === 'waiting' && othersUnsaved === 0 && teamOpen > 0;
  const blocked = last && blockedBy.length > 0;
  // Null until Return is chosen; then the optional comment for the team.
  const [returnNote, setReturnNote] = useState<string | null>(null);
  const returnNoteId = `${ids}-return-note`;
  const returnButton = useRef<HTMLButtonElement>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready && !saving && !blocked) onSubmit();
  };

  const savedStrip = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-blue-wash px-3 py-2 text-[13px] text-blue">
      <span className="min-w-0 flex-1">
        {othersUnsaved > 0
          ? `Saved. The answers go on for processing once the ${plural(othersUnsaved, 'other question', 'other questions')} of this group ${othersUnsaved === 1 ? 'is' : 'are'} answered${teamOpen > 0 ? ', along with the questions the team answers' : ''}. Until then it can be changed.`
          : 'Saved. The rest of this group is with the team; the answers go on for processing once they answer it. Until then it can be changed.'}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11 sm:min-h-7"
        data-focus="change"
        disabled={saving}
        onClick={onChange}
      >
        <Pencil aria-hidden="true" />
        Change
      </Button>
    </div>
  );

  return (
    <Card>
      <article
        id={`q-${record.requestId}-${index}`}
        aria-label={`${pill.label}: ${question.header}`}
        className="relative scroll-mt-4"
      >
        <p className="sr-only" aria-live="polite">
          {announcement}
        </p>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={onToggle}
          className="relative flex min-h-11 w-full flex-wrap items-center gap-x-2 gap-y-1 border-b border-border-soft bg-surface-2 px-4 py-2 text-left transition-colors hover:bg-border-soft"
        >
          <Badge variant={pill.variant} className="gap-1.5 px-[9px] py-[3px] text-[12px] font-medium">
            <pill.Icon className="size-3" strokeWidth={3} aria-hidden="true" />
            {pill.label}
          </Badge>
          <span className="sr-only">{question.header}</span>
          <span className="ml-auto text-[12px] text-ink-3">
            Asked <When iso={record.askedAt} />
            {state === 'answered' && record.answeredAt && (
              <>
                {' · answered '}
                <When iso={record.answeredAt} />
              </>
            )}
          </span>
          <ChevronDown
            aria-hidden="true"
            className={`size-4 shrink-0 text-ink-3 transition-transform ${expanded ? 'rotate-180' : ''}`}
          />
        </button>
        {/* A long link or address in a question, an option or an answer wraps inside the tile. */}
        <div className="flex flex-col gap-3 p-4 wrap-anywhere">
          <div className="flex min-w-0 flex-col items-start gap-2">
            <span className="rounded-md bg-border-soft px-2 py-0.5 text-[11.5px] font-medium text-ink-2">
              {question.header}
            </span>
            <h2
              id={questionId}
              className={`text-[15px] font-medium leading-[1.45] text-ink-1 ${expanded ? '' : 'line-clamp-2'}`}
            >
              <IntentMarkdown inline noRemote text={question.question} />
            </h2>
            {expanded && question.multiSelect && (state === 'waiting' || state === 'editing' || state === 'saved') && (
              <span className="text-[12px] text-ink-3">Any number can be chosen</span>
            )}
          </div>
          {!expanded && answer && state !== 'waiting' && state !== 'editing' && (
            <p className="truncate text-[13px] text-ink-2">
              <span className="text-ink-3">{state === 'answered' ? 'Answer: ' : 'Saved answer: '}</span>
              {answerLine(answer)}
            </p>
          )}
          {state === 'skipped' && <p className="text-[13px] text-ink-2">{HANDED_ON}</p>}
          {notice && <Notice text={notice} />}
          {state === 'saved' && !expanded && savedStrip}
          <div id={bodyId} hidden={!expanded}>
            {state === 'waiting' || state === 'editing' || state === 'saved' ? (
              // A saved answer keeps this same layout, locked, so nothing on the page moves on Submit or Change.
              <form onSubmit={submit} aria-busy={saving} className="flex flex-col gap-3">
                <OptionsForm
                  question={question}
                  questionId={questionId}
                  draft={state === 'saved' && answer ? draftFromAnswer(question, answer) : draft}
                  disabled={saving}
                  locked={state === 'saved'}
                  onChange={onDraft}
                />
                {state === 'saved' ? (
                  <div className="border-t border-border-soft pt-3">{savedStrip}</div>
                ) : (
                  <div className="flex flex-col gap-2 border-t border-border-soft pt-3">
                    {last && (
                      <p className="flex items-start gap-1.5 text-[13px] text-warn-text">
                        <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                        {record.questions.length === 1
                          ? 'Submitting sends this answer on for processing. It cannot be changed afterwards.'
                          : 'This is the last open question of this group. Submitting sends all its answers on for processing. They cannot be changed afterwards.'}
                      </p>
                    )}
                    {restWithTeam && (
                      <p className="text-[13px] text-ink-2">
                        The remaining questions of this group are with the team. The answers go on for processing once
                        those are answered too.
                      </p>
                    )}
                    {state === 'waiting' && returnNote !== null && (
                      <div className="flex flex-col gap-2 rounded-lg bg-surface-2 px-3 py-2.5">
                        <label htmlFor={returnNoteId} className="text-[13px] text-ink-2">
                          Comment for the team (optional)
                        </label>
                        <Textarea
                          id={returnNoteId}
                          autoFocus
                          rows={2}
                          maxLength={2000}
                          value={returnNote}
                          disabled={saving}
                          className="bg-surface"
                          onChange={(event) => setReturnNote(event.target.value)}
                        />
                        <span className="flex flex-wrap justify-end gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={saving}
                            className="min-h-11 sm:min-h-7"
                            onClick={() => {
                              setReturnNote(null);
                              // Cancel unmounts with the panel: back to the button that opened it.
                              returnButton.current?.focus();
                            }}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={saving}
                            className="min-h-11 sm:min-h-7"
                            onClick={() => onReturn(returnNote)}
                          >
                            Return the question
                          </Button>
                        </span>
                      </div>
                    )}
                    {blocked && (
                      <p id={reasonId} className="text-[13px] text-ink-2">
                        {blockedBy.length === 1
                          ? `Finish or cancel the change to “${blockedBy[0]}” first.`
                          : 'Finish or cancel the changes to the other questions of this group first.'}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span aria-live="polite" className="text-[12.5px] text-ink-3">
                        {!ready
                          ? 'Choose an option or write your own answer'
                          : state === 'editing'
                            ? 'Submitting replaces the saved answer.'
                            : last
                              ? 'Ready to send'
                              : 'Saved when you submit. It can be changed until the whole group is answered.'}
                      </span>
                      <span className="flex flex-wrap gap-2">
                        {state === 'editing' && (
                          <Button
                            type="button"
                            variant="outline"
                            disabled={saving}
                            className="min-h-11 sm:min-h-8"
                            onClick={onKeep}
                          >
                            Keep the saved answer
                          </Button>
                        )}
                        {state === 'waiting' && (
                          <Button
                            type="button"
                            variant="outline"
                            ref={returnButton}
                            disabled={saving}
                            className="min-h-11 sm:min-h-8"
                            onClick={() => setReturnNote('')}
                          >
                            Return to the team
                          </Button>
                        )}
                        <Button
                          type="submit"
                          disabled={!ready || saving || blocked}
                          aria-describedby={blocked ? reasonId : undefined}
                          className="min-h-11 sm:min-h-8"
                        >
                          {saving ? (
                            <>
                              <Spinner aria-label="Saving" />
                              Saving…
                            </>
                          ) : last ? (
                            'Submit and send'
                          ) : (
                            'Submit answer'
                          )}
                        </Button>
                      </span>
                    </div>
                  </div>
                )}
              </form>
            ) : (
              <OptionsView question={question} answer={answer} />
            )}
          </div>
        </div>
      </article>
    </Card>
  );
}

const RESOLVED_MEANWHILE = {
  answered: 'This question was answered meanwhile. Your unsaved answer was not used.',
  cancelled: 'This question was closed meanwhile. Your unsaved answer was not used.',
} as const;

const HANDED_ON =
  'The other answers of this group went on for processing before this question was answered. It returns as a new question if its answer is still needed.';
const HANDED_ON_MEANWHILE =
  'The other answers of this group went on for processing meanwhile. Your unsaved answer was not used.';

const SAVED_MEANWHILE =
  'An answer to this question was saved meanwhile. Keep the saved answer, or submit yours to replace it.';
const SLOTS_CHANGED =
  'The answers of this group changed meanwhile. Nothing was saved; check the group and submit again.';

/** The server's code for a save whose `final` no longer matches the group. */
const SLOTS_CHANGED_CODE = 'QUESTION_SLOTS_CHANGED';

const expandedKey = (requestId: string, index: number) => `${requestId}:${index}`;

/** Screen readers skip a live region whose text did not change, so a repeat gets an invisible difference. */
export function announcementText(previous: string | undefined, text: string): string {
  return previous === text ? `${text} ` : text;
}

type ByIndex<T> = Record<number, T>;
const setAt = <T,>(all: ByIndex<T>, index: number, value: T): ByIndex<T> => ({ ...all, [index]: value });

/**
 * One tile per question of a record meant for the consultant. Each Submit saves that question's answer
 * on the server; the save that fills the record's last open slot answers it and lets the run go on.
 * Everything per tile is keyed by the question's index in the record, which survives a question being
 * taken back by the team.
 */
export function QuestionRecord({
  record,
  wsId,
  runId,
  pageStore,
  unansweredOnly = false,
  onReturned,
}: {
  record: ConsultantQuestionRecord;
  wsId: string;
  runId: string;
  pageStore: PageStore;
  /** Shows only the questions still to answer, and one whose saved answer is being changed. */
  unansweredOnly?: boolean;
  /** A question of this record went back to the team; its tile is gone, so the run view says so. */
  onReturned: (header: string) => void;
}) {
  const queryClient = useQueryClient();
  const questionsKey = consultantRunQuestionsQueryOptions(wsId, runId).queryKey;
  const open = record.state === 'open';
  // `answers` is aligned with `questions`, by position in the list.
  const savedAt = (position: number) => (open ? (record.answers?.[position] ?? null) : null);
  const savedOnServer = record.questions.map((_, position) => savedAt(position) !== null);

  const [drafts, setDraftsState] = useState<ByIndex<AnswerDraft>>(() => pageStore.drafts.get(record.requestId) ?? {});
  const setDraft = (index: number, draft: AnswerDraft) =>
    setDraftsState((all) => {
      const next = setAt(all, index, draft);
      pageStore.drafts.set(record.requestId, next);
      return next;
    });
  const draftOf = (index: number) => drafts[index] ?? EMPTY_DRAFT;
  // Saved questions opened for a change (Change, or an answer saved elsewhere while typing): editable, still saved.
  const [reopened, setReopened] = useState<ByIndex<boolean>>({});
  const setReopenedAt = (index: number, value: boolean) => setReopened((all) => setAt(all, index, value));
  // Only what still needs an answer when the run opens starts expanded; a tile never collapses on its own later.
  const [openAtLoad] = useState<ByIndex<boolean>>(() =>
    Object.fromEntries(
      record.questions.map((q, position) => [q.index, record.state === 'open' && record.answers?.[position] == null]),
    ),
  );
  const [choices, setChoices] = useState<ByIndex<boolean>>(() =>
    Object.fromEntries(
      record.questions.flatMap((q) => {
        const choice = pageStore.expanded.get(expandedKey(record.requestId, q.index));
        return choice === undefined ? [] : [[q.index, choice]];
      }),
    ),
  );
  const [notices, setNotices] = useState<ByIndex<string | null>>({});
  const setNotice = (index: number, text: string | null) => setNotices((all) => setAt(all, index, text));
  const [announcement, setAnnouncement] = useState<{ index: number; text: string } | null>(null);
  const announce = (index: number, text: string) =>
    setAnnouncement((previous) => ({ index, text: announcementText(previous?.text, text) }));
  const focusAfter = useRef<{ index: number; target: 'change' | 'first' } | null>(null);
  const answeredByUs = useRef(false);
  // Slots this page saved itself, so a newly saved slot is told apart from one saved elsewhere.
  const ourSaves = useRef(new Set<number>());
  // The tile the consultant last submitted and its offset in the scroll area, held while the group turns answered.
  const anchor = useRef<{ index: number; top: number } | null>(null);
  const tileTop = (index: number) =>
    document.getElementById(`q-${record.requestId}-${index}`)?.getBoundingClientRect().top;

  const setChoice = (index: number, value: boolean) => {
    pageStore.expanded.set(expandedKey(record.requestId, index), value);
    setChoices((all) => setAt(all, index, value));
  };

  // When the group turns answered, the tiles above change height; keep the submitted one in place.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the record leaves the open state.
  useLayoutEffect(() => {
    const kept = anchor.current;
    if (!kept || record.state === 'open') return;
    anchor.current = null;
    const now = tileTop(kept.index);
    if (now === undefined) return;
    const tile = document.getElementById(`q-${record.requestId}-${kept.index}`);
    // The column scrolls on a wide screen, the page area on a small one; the one that does not scroll ignores this.
    for (const area of [tile?.closest('main'), tile?.closest('[data-page-scroll]')]) {
      if (area) area.scrollTop += now - kept.top;
    }
  }, [record.state]);

  // Submit and Change unmount the focused button: move focus deliberately, without scrolling.
  useEffect(() => {
    const request = focusAfter.current;
    if (!request) return;
    const tileElement = document.getElementById(`q-${record.requestId}-${request.index}`);
    // The tile left the view with its answer (returned, or filtered out once saved): nothing to focus.
    if (!tileElement) {
      focusAfter.current = null;
      return;
    }
    let target: HTMLElement | null | undefined;
    if (request.target === 'change') {
      target = tileElement?.querySelector<HTMLElement>('[data-focus="change"]');
      // The saved state may not have rendered yet; once the group is answered there is no Change, so the head.
      if (!target && record.state === 'open') return;
      target ??= tileElement?.querySelector<HTMLElement>('button[aria-expanded]');
    } else {
      target = tileElement?.querySelector<HTMLElement>('input, textarea');
    }
    focusAfter.current = null;
    target?.focus({ preventScroll: true });
  });

  // A question the team takes back leaves this record; its typed answer goes with it, so a question handed back
  // later starts empty. The run view reads the page store's copy first to say so, then drops that copy.
  const indexKey = record.questions.map((q) => q.index).join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: reacts to the record's set of questions changing.
  useEffect(() => {
    const present = new Set(record.questions.map((q) => q.index));
    const keepPresent = <T,>(all: ByIndex<T>): ByIndex<T> =>
      Object.fromEntries(Object.entries(all).filter(([index]) => present.has(Number(index)))) as ByIndex<T>;
    setDraftsState(keepPresent);
    setReopened(keepPresent);
    setNotices(keepPresent);
  }, [indexKey]);

  // An answer saved elsewhere (another tab, device or person) while this tab was typing in the same question:
  // keep the typed answer visible and let the consultant choose.
  const savedKey = record.questions.map((q, position) => `${q.index}:${savedOnServer[position]}`).join(',');
  const savedBefore = useRef(new Set(record.questions.filter((_, p) => savedOnServer[p]).map((q) => q.index)));
  // biome-ignore lint/correctness/useExhaustiveDependencies: reacts to the set of saved slots changing.
  useEffect(() => {
    const now = new Set(record.questions.filter((_, p) => savedOnServer[p]).map((q) => q.index));
    for (const index of now) {
      if (savedBefore.current.has(index)) continue;
      if (ourSaves.current.delete(index)) continue;
      if (hasInput(draftOf(index))) {
        setReopenedAt(index, true);
        setNotice(index, SAVED_MEANWHILE);
      }
    }
    savedBefore.current = now;
  }, [savedKey]);

  const save = useMutation({
    mutationFn: saveConsultantAnswer,
    onMutate: async ({ index }) => {
      setNotice(index, null);
      // A poll already under way would otherwise write the record back as it was before the save.
      await queryClient.cancelQueries({ queryKey: questionsKey });
    },
    onSuccess: (data, { index }) => {
      const now = data.records.find((r) => r.requestId === record.requestId);
      if (now && now.state !== 'open') answeredByUs.current = true;
      ourSaves.current.add(index);
      setReopenedAt(index, false);
      setDraft(index, EMPTY_DRAFT);
      focusAfter.current = { index, target: 'change' };
      announce(
        index,
        now && now.state !== 'open'
          ? 'Saved. All answers of this group went on for processing.'
          : 'Saved. It can still be changed until the whole group is answered.',
      );
      queryClient.setQueryData(questionsKey, data);
    },
    onError: (error, { index }) => {
      anchor.current = null;
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
        // A 404 is a question the team took back: the reload removes it and the page says so.
        if (error.status === 409) {
          setNotice(
            index,
            error.code === SLOTS_CHANGED_CODE ? SLOTS_CHANGED : `Your answer was not saved: ${error.message}`,
          );
        }
        void queryClient.invalidateQueries({ queryKey: questionsKey });
        return;
      }
      const reason = error instanceof ApiError ? error.message : 'the connection failed. Try again.';
      setNotice(index, `Your answer was not saved: ${reason}`);
    },
    onSettled: () => {
      // The open counts in the runs list change.
      void queryClient.invalidateQueries({
        queryKey: ['ws', wsId, 'consultant-runs'],
        predicate: (query) => typeof query.queryKey[3] === 'number',
      });
    },
  });

  const giveBack = useMutation({
    mutationFn: returnConsultantQuestion,
    onMutate: async ({ index }) => {
      setNotice(index, null);
      await queryClient.cancelQueries({ queryKey: questionsKey });
    },
    onSuccess: (data, { index }) => {
      // Dropped before the record changes, so the run view does not report it as taken back by the team.
      setDraft(index, EMPTY_DRAFT);
      queryClient.setQueryData(questionsKey, data);
      const header = record.questions.find((q) => q.index === index)?.header;
      if (header) onReturned(header);
    },
    onError: (error, { index }) => {
      const reason = error instanceof ApiError ? error.message : 'the connection failed. Try again.';
      setNotice(index, `The question was not returned: ${reason}`);
      void queryClient.invalidateQueries({ queryKey: questionsKey });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: ['ws', wsId, 'consultant-runs'],
        predicate: (query) => typeof query.queryKey[3] === 'number',
      });
    },
  });

  const wasOpen = useRef(record.state === 'open');
  // biome-ignore lint/correctness/useExhaustiveDependencies: reacts only to the record leaving the open state.
  useEffect(() => {
    if (wasOpen.current && record.state !== 'open') {
      pageStore.drafts.delete(record.requestId);
      if (!answeredByUs.current) {
        const { state } = record;
        setNotices((all) => {
          const next = { ...all };
          record.questions.forEach((q, position) => {
            if (next[q.index] || !(hasInput(draftOf(q.index)) || reopened[q.index])) return;
            next[q.index] = leftUnanswered(record, position) ? HANDED_ON_MEANWHILE : RESOLVED_MEANWHILE[state];
          });
          return next;
        });
      }
    }
    wasOpen.current = record.state === 'open';
  }, [record.state]);

  const states: TileState[] = record.questions.map((q, position) =>
    record.state !== 'open'
      ? leftUnanswered(record, position)
        ? 'skipped'
        : record.state
      : savedOnServer[position]
        ? reopened[q.index]
          ? 'editing'
          : 'saved'
        : 'waiting',
  );
  const editing = states.map((state) => state === 'editing');

  return (
    <>
      {record.questions.map((question, position) => {
        const index = question.index;
        const state = states[position]!;
        // "Last" comes from the server's slots: every other question saved (changed or not), none open with the team.
        const othersUnsaved = savedOnServer.filter((saved, p) => p !== position && !saved).length;
        const isLast = state === 'waiting' && completesRecord(savedOnServer, position, record.otherOpen);
        const blockedBy = isLast ? blockingChanges(record.questions, editing, position).map((q) => q.header) : [];
        const answer = open ? (savedAt(position) ?? undefined) : (record.answers?.[position] ?? undefined);
        const expanded = choices[index] ?? openAtLoad[index] ?? false;
        if (unansweredOnly && state !== 'waiting' && state !== 'editing' && !notices[index]) return null;
        return (
          <QuestionTile
            key={index}
            record={record}
            index={index}
            question={question}
            state={state}
            expanded={expanded}
            onToggle={() => setChoice(index, !expanded)}
            answer={answer}
            draft={draftOf(index)}
            onDraft={(next) => setDraft(index, next)}
            onSubmit={() => {
              const final = isLast && blockedBy.length === 0;
              if (final) {
                const top = tileTop(index);
                anchor.current = top === undefined ? null : { index, top };
              }
              save.mutate({
                wsId,
                runId,
                requestId: record.requestId,
                index,
                answer: toAnswer(question, draftOf(index)),
                final,
              });
            }}
            onChange={() => {
              const current = savedAt(position);
              if (current) setDraft(index, draftFromAnswer(question, current));
              setReopenedAt(index, true);
              setChoice(index, true);
              focusAfter.current = { index, target: 'first' };
              announce(index, 'Reopened. Change the answer and submit it, or keep the saved one.');
            }}
            onKeep={() => {
              setReopenedAt(index, false);
              setDraft(index, EMPTY_DRAFT);
              setNotice(index, null);
              focusAfter.current = { index, target: 'change' };
              announce(index, 'The saved answer is kept.');
            }}
            onReturn={(note) => giveBack.mutate({ wsId, runId, requestId: record.requestId, index, note })}
            saving={save.isPending || giveBack.isPending}
            notice={notices[index] ?? null}
            othersUnsaved={othersUnsaved}
            teamOpen={open ? record.otherOpen : 0}
            blockedBy={blockedBy}
            announcement={announcement?.index === index ? announcement.text : ''}
          />
        );
      })}
    </>
  );
}
