import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';

import { ApiError } from '@/api/client';
import { assignRunConsultant, unassignRunConsultant } from '@/api/queries/agent-runs';
import { membersQueryOptions } from '@/api/queries/members';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';

import type { AgentRunDetail, RunConsultant } from './types';

/**
 * Who of the workspace's consultants sees the run: only those assigned to it. Admins and owners
 * assign and remove them; everyone else reads the list.
 */
export function RunConsultants({ wsId, run, canManage }: { wsId: string; run: AgentRunDetail; canManage: boolean }) {
  const queryClient = useQueryClient();
  const pickerId = useId();
  const [chosen, setChosen] = useState('');
  const members = useQuery({ ...membersQueryOptions(wsId), enabled: canManage });
  const detailKey = ['ws', wsId, 'agent-runs', run.id] as const;
  // A detail poll already under way would bring back the list as it was before the change.
  const onMutate = () => queryClient.cancelQueries({ queryKey: detailKey, exact: true });
  const onDone = ({ consultants }: { consultants: RunConsultant[] }) => {
    setChosen('');
    // A later change that worked replaces the error of an earlier one.
    assign.reset();
    unassign.reset();
    queryClient.setQueryData<AgentRunDetail>(detailKey, (current) => current && { ...current, consultants });
  };
  const assign = useMutation({ mutationFn: assignRunConsultant, onMutate, onSuccess: onDone });
  const unassign = useMutation({ mutationFn: unassignRunConsultant, onMutate, onSuccess: onDone });
  const busy = assign.isPending || unassign.isPending;
  const error = assign.error ?? unassign.error;

  const assigned = new Set(run.consultants.map((consultant) => consultant.userId));
  const candidates = (members.data ?? []).filter(
    (member) => member.role === 'consultant' && !assigned.has(member.userId),
  );

  return (
    <section
      aria-label="Consultants"
      className="flex flex-col gap-2 rounded-xl border border-border bg-surface px-3 py-3 shadow-card"
    >
      <h2 className="text-[11.5px] uppercase tracking-[0.04em] text-ink-4">Consultants</h2>
      {run.consultants.length === 0 ? (
        <p className="text-[13px] text-ink-3">No consultant assigned. Consultants do not see this run.</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {run.consultants.map((consultant) => (
            <li key={consultant.userId} className="flex items-center justify-between gap-2 text-[13px] text-ink-2">
              <span className="min-w-0 truncate">{consultant.email}</span>
              {canManage && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={`Remove ${consultant.email}`}
                  onClick={() => unassign.mutate({ wsId, runId: run.id, userId: consultant.userId })}
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canManage && members.isError ? (
        <p role="alert" className="text-[12.5px] text-danger-text">
          The workspace's consultants could not be loaded.{' '}
          <button type="button" className="underline underline-offset-2" onClick={() => void members.refetch()}>
            Retry
          </button>
        </p>
      ) : canManage ? (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (chosen) assign.mutate({ wsId, runId: run.id, userId: chosen });
          }}
        >
          <label htmlFor={pickerId} className="sr-only">
            Consultant to assign
          </label>
          <Select id={pickerId} value={chosen} onValueChange={setChosen} disabled={busy}>
            <option value="" disabled>
              {members.isPending
                ? 'Loading…'
                : candidates.length
                  ? 'Choose a consultant'
                  : 'No other consultant in this workspace'}
            </option>
            {candidates.map((member) => (
              <option key={member.userId} value={member.userId}>
                {member.email}
              </option>
            ))}
          </Select>
          <Button type="submit" size="sm" variant="outline" disabled={!chosen || busy}>
            {assign.isPending ? 'Assigning…' : 'Assign'}
          </Button>
        </form>
      ) : null}
      {error && (
        <p role="alert" className="text-[12.5px] text-danger-text">
          {error instanceof ApiError ? error.message : 'The change was not saved.'}
        </p>
      )}
    </section>
  );
}
