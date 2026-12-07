import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Bell } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { agentRunsQueryOptions } from '@/api/queries/agent-runs';
import { runName, statusLabel } from './agent-run-presentation.js';
import type { AgentRun } from './types.js';

const WAITING = new Set(['awaiting_answer', 'awaiting_scope_acceptance']);

const PERMISSION_DECIDED = 'coredoc:notification-permission';

/** Call from a click: browsers show the prompt only on a user gesture. Does nothing once the member has decided. */
export function askForRunNotifications(): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
  void Notification.requestPermission().then(() => window.dispatchEvent(new Event(PERMISSION_DECIDED)));
}

/** The member's own runs (started by them, or acting as them when Jira started it) that began waiting since `seen`. */
export function newlyWaiting(seen: ReadonlyMap<string, string>, runs: AgentRun[], userId: string): AgentRun[] {
  return runs.filter(
    (run) =>
      WAITING.has(run.status) && seen.get(run.id) !== run.status && (run.startedBy ?? run.runOwner.userId) === userId,
  );
}

/**
 * Browser notifications while any tab of the workspace is open. The browser's own permission is the
 * setting: the bell shows only until the member decides.
 */
export function RunNotifications({ wsId, slug, userId }: { wsId: string; slug: string; userId: string }) {
  const supported = typeof Notification !== 'undefined';
  const [permission, setPermission] = useState(supported ? Notification.permission : 'denied');
  const navigate = useNavigate();
  // Starting a run asks too, from another component.
  useEffect(() => {
    const sync = () => setPermission(Notification.permission);
    window.addEventListener(PERMISSION_DECIDED, sync);
    return () => window.removeEventListener(PERMISSION_DECIDED, sync);
  }, []);
  const seen = useRef<Map<string, string> | null>(null);
  const { data } = useQuery({
    ...agentRunsQueryOptions(wsId),
    enabled: permission === 'granted',
    // A hidden tab is exactly when the notification matters.
    refetchIntervalInBackground: true,
  });

  useEffect(() => {
    // The runs page fills this shared query even while ours is disabled.
    if (!data || permission !== 'granted') return;
    // The first load only records what is already waiting.
    const fresh = seen.current ? newlyWaiting(seen.current, data.runs, userId) : [];
    seen.current = new Map(data.runs.map((run) => [run.id, run.status]));
    for (const run of fresh) {
      if (document.visibilityState === 'visible' && location.pathname.includes(run.id)) continue;
      // The tag collapses the same notification raised by several open tabs.
      const notification = new Notification(
        `${run.issueKey ?? runName(run)}: ${statusLabel(run.status, undefined, run.workflow).toLowerCase()}`,
        {
          body: 'An agent run is waiting for you.',
          tag: `${run.id}:${run.status}`,
        },
      );
      notification.onclick = () => {
        window.focus();
        void navigate({ to: '/w/$slug/agent-runs/$runId', params: { slug, runId: run.id } });
        notification.close();
      };
    }
  }, [data, permission, userId, slug, navigate]);

  if (permission !== 'default') return null;
  return (
    <button
      type="button"
      aria-label="Notify me when my agent runs need an answer"
      title="Notify me when my agent runs need an answer"
      onClick={askForRunNotifications}
      className="grid size-8 place-items-center rounded-lg text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink-1"
    >
      <Bell className="size-3.5" />
    </button>
  );
}
