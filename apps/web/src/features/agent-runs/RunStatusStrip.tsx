import { Maximize2, Minimize2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { runStatusLine } from './agent-run-page';
import type { AgentRunDetail } from './types';

/** The status badge's colours; the washes are translucent, so the strip lays them over the surface. */
const TONES = {
  ok: 'bg-brand-wash text-brand-text',
  warn: 'bg-warn-wash text-warn-text',
  err: 'bg-danger-wash text-danger-text',
  info: 'bg-blue-wash text-blue',
  neutral: 'bg-surface-2 text-ink-2',
} as const;

/** Where the run stands, pinned over the conversation so it reads without scrolling. */
export function RunStatusStrip({
  run,
  focus,
  onFocus,
}: {
  run: AgentRunDetail;
  /** The open questions fill the window, with the rest of the page hidden. */
  focus: boolean;
  onFocus: (focus: boolean) => void;
}) {
  const { text, tone, openItemId } = runStatusLine(run);
  return (
    <section
      aria-label="Run status"
      className="sticky top-0 z-10 rounded-xl border border-border bg-surface shadow-card"
    >
      <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl px-3 py-2', TONES[tone])}>
        <output className="min-w-0 flex-1 text-[13px] font-medium">{text}</output>
        {openItemId && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => document.getElementById(`run-${openItemId}`)?.scrollIntoView?.({ block: 'start' })}
          >
            Go to the open question
          </Button>
        )}
        {focus ? (
          <Button type="button" size="sm" title="Esc" onClick={() => onFocus(false)}>
            <Minimize2 aria-hidden="true" />
            Exit full screen
          </Button>
        ) : (
          openItemId && (
            <Button type="button" size="sm" variant="outline" onClick={() => onFocus(true)}>
              <Maximize2 aria-hidden="true" />
              Full screen
            </Button>
          )
        )}
      </div>
    </section>
  );
}
