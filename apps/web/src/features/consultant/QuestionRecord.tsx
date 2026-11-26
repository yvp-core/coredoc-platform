import { Check, Clock, TriangleAlert } from 'lucide-react';
import { useId } from 'react';

import type { ConsultantQuestionRecord } from '@/api/queries/consultant-runs';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import type { AskedQuestion, QuestionAnswer } from '@/features/agent-runs/types';
import { IntentMarkdown } from '@/features/intent/intent-markdown';
import { formatRelativeTime } from '@/lib/time';

export function When({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={new Date(iso).toLocaleString()}>
      {formatRelativeTime(iso)}
    </time>
  );
}

const STATE = {
  open: { label: 'Waiting for an answer', variant: 'warn', Icon: Clock },
  answered: { label: 'Answered', variant: 'ok', Icon: Check },
  cancelled: { label: 'Closed without an answer', variant: 'err', Icon: TriangleAlert },
} as const;

function QuestionBlock({ question, answer }: { question: AskedQuestion; answer: QuestionAnswer | undefined }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col items-start gap-2">
        <span className="rounded-md bg-border-soft px-2 py-0.5 text-[11.5px] font-medium text-ink-2">
          {question.header}
        </span>
        <h2 className="text-[15px] font-medium leading-[1.45] text-ink-1">
          <IntentMarkdown inline noRemote text={question.question} />
        </h2>
        {question.multiSelect && <span className="text-[12px] text-ink-3">Any number can be chosen</span>}
      </div>
      <ul aria-label={`Options: ${question.header}`} className="flex flex-col gap-2">
        {question.options.map((option, index) => {
          const chosen = answer?.labels.includes(option.label) ?? false;
          return (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: options are a fixed list and their labels can repeat.
              key={index}
              className={`flex gap-2.5 rounded-[10px] border px-3 py-2.5 ${
                chosen ? 'border-brand/45 bg-brand-wash' : 'border-border-soft bg-surface'
              }`}
            >
              <span
                aria-hidden="true"
                className={`mt-px grid size-[18px] shrink-0 place-items-center rounded-full border-[1.5px] ${
                  chosen ? 'border-brand-text bg-brand-text text-white' : 'border-ink-4 bg-surface'
                }`}
              >
                {chosen && <Check className="size-[11px]" strokeWidth={3.5} />}
              </span>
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
                {option.preview && (
                  // Agent-written, so shown as text; whitespace-pre keeps aligned columns, scrolling sideways in the box.
                  <section
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard needs focus to scroll the preview.
                    tabIndex={0}
                    aria-label={`Example for ${option.label}`}
                    className="mt-1 overflow-x-auto rounded-lg border border-border-soft bg-surface-2"
                  >
                    <pre className="w-max whitespace-pre px-3 py-2.5 font-mono text-[12px] leading-[1.55] text-ink-2">
                      {option.preview}
                    </pre>
                  </section>
                )}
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

export function QuestionRecord({ record }: { record: ConsultantQuestionRecord }) {
  const titleId = useId();
  const state = STATE[record.state];
  return (
    <Card>
      <article id={`q-${record.requestId}`} aria-labelledby={titleId} className="scroll-mt-4">
        <div className="flex flex-wrap items-center gap-2 border-b border-border-soft bg-surface-2 px-4 py-2.5">
          <Badge variant={state.variant} className="gap-1.5 px-[9px] py-[3px] text-[12px] font-medium">
            <state.Icon className="size-3" strokeWidth={3} aria-hidden="true" />
            <span id={titleId}>{state.label}</span>
          </Badge>
          <span className="ml-auto text-[12px] text-ink-3">
            Asked <When iso={record.askedAt} />
            {record.state === 'answered' && record.answeredAt && (
              <>
                {' · answered '}
                <When iso={record.answeredAt} />
              </>
            )}
          </span>
        </div>
        <div className="flex flex-col gap-5 p-4">
          {record.questions.map((question, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: questions are a fixed list and their text can repeat.
            <QuestionBlock key={index} question={question} answer={record.answers?.[index]} />
          ))}
        </div>
      </article>
    </Card>
  );
}
