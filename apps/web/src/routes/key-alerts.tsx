import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';

import { ApiError } from '@/api/client';
import { acceptKeyAlerts, keyAlertsQueryOptions } from '@/api/queries/agent-runs';
import { meQueryOptions } from '@/api/queries/me';
import { EmptyNote } from '@/components/empty-note';
import { PageHead } from '@/components/page-head';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHead } from '@/components/ui/card';
import { keyAlertLimitText, subscriptionKeyText } from '@/features/agent-runs/agent-run-presentation';
import type { KeyAlertMode, KeyAlertRunner } from '@/features/agent-runs/types';

import { findWorkspace } from './workspace';

const ERROR_CLASS = 'text-[13px] text-danger-text';

function message(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function RunnerCard({ wsId, runner, mode }: { wsId: string; runner: KeyAlertRunner; mode: KeyAlertMode }) {
  const queryClient = useQueryClient();
  const accept = useMutation({
    mutationFn: acceptKeyAlerts,
    onSuccess: (next) => queryClient.setQueryData(keyAlertsQueryOptions(wsId).queryKey, next),
  });
  const waiting = runner.limits.some((limit) => limit.alerting && !limit.silencedUntil);

  return (
    <Card>
      <CardHead
        title={runner.name}
        sub={waiting ? 'Close to its usage limits: add keys to the pool' : 'No alert waits to be accepted'}
        right={
          waiting && (
            <Button
              size="sm"
              disabled={accept.isPending}
              onClick={() => accept.mutate({ wsId, tokenId: runner.tokenId })}
            >
              {accept.isPending ? 'Accepting…' : 'Accept and silence for 7 hours'}
            </Button>
          )
        }
      />
      <CardBody className="flex flex-col gap-4 pt-2 text-[13px]">
        {accept.error && <p className={ERROR_CLASS}>{message(accept.error, 'Failed to accept the alert')}</p>}
        {runner.sendError && <p className={ERROR_CLASS}>The last alert did not reach {runner.sendError}</p>}
        <ul aria-label="Limits" className="flex flex-col gap-1">
          {runner.limits.map((limit) => (
            <li key={limit.id} className={limit.over ? 'text-danger-text' : 'text-ink-2'}>
              {keyAlertLimitText(limit, mode)}
            </li>
          ))}
        </ul>
        <ul aria-label="Keys" className="flex flex-col gap-1 text-ink-3">
          {runner.keys.map((key) => (
            <li key={key.label}>{subscriptionKeyText(key)}</li>
          ))}
        </ul>
      </CardBody>
    </Card>
  );
}

export function KeyAlertsContent({ wsId }: { wsId: string }) {
  const alerts = useQuery(keyAlertsQueryOptions(wsId));
  if (alerts.isError) return <p className={ERROR_CLASS}>{message(alerts.error, 'Failed to load the key usage')}</p>;
  if (!alerts.data) return null;
  const { runners, sending, mode } = alerts.data;
  return (
    <>
      {!sending && <EmptyNote>Alerts are off. An admin turns them on in Settings, under Agent runs.</EmptyNote>}
      {runners.length === 0 && <EmptyNote>No agent runner has reported subscription keys.</EmptyNote>}
      {runners.map((runner) => (
        <RunnerCard key={runner.tokenId} wsId={wsId} runner={runner} mode={mode} />
      ))}
    </>
  );
}

/** Opened from the link in a Slack alert. */
export function WorkspaceKeyAlerts() {
  const { slug } = useParams({ strict: false });
  const { data: me } = useSuspenseQuery(meQueryOptions);
  const workspace = slug ? findWorkspace(me, slug) : undefined;
  // Unreachable in practice: the parent route redirects an unknown slug.
  if (!workspace) return null;

  return (
    <div className="flex flex-col gap-4">
      <PageHead title="Key usage" sub="Claude subscription keys of the agent runners" />
      <KeyAlertsContent wsId={workspace.id} />
    </div>
  );
}
