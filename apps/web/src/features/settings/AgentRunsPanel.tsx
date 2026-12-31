import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { ApiError } from '@/api/client';
import {
  agentRunJiraStatusesQueryOptions,
  agentRunSettingsQueryOptions,
  agentRunWorkflowsQueryOptions,
  updateAgentRunSettings,
} from '@/api/queries/agent-runs';
import { membersQueryOptions } from '@/api/queries/members';
import { createToken, revokeToken } from '@/api/queries/tokens';
import type { CreateTokenResult } from '@/api/types';
import { EmptyNote } from '@/components/empty-note';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHead } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Segmented } from '@/components/ui/segmented';
import { Select } from '@/components/ui/select';
import {
  runnerRefusalText,
  runnerVersionsText,
  subscriptionKeyText,
} from '@/features/agent-runs/agent-run-presentation';
import type {
  AgentRunSettings,
  AvailabilityReason,
  KeyAlertMode,
  QuestionsPolicy,
  RepositoryEligibility,
  RunnerTokenStatus,
  WorkflowAccess,
} from '@/features/agent-runs/types';
import { CopyBlock } from '@/features/teams/copy-block';
import { Table, Td, Th, Tr } from '@/features/teams/table';
import { formatRelativeTime } from '@/lib/time';

const ERROR_CLASS = 'text-[13px] text-danger-text';

function message(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function RunnerTokenRow({
  token,
  onRevoke,
}: {
  token: RunnerTokenStatus;
  onRevoke: (token: RunnerTokenStatus) => void;
}) {
  const versions = runnerVersionsText(token.versions);
  const refusal = runnerRefusalText(token);
  return (
    <Tr>
      <Td className="text-left">
        <div className="text-ink-1">{token.name}</div>
        <div className="font-mono text-[12px] text-ink-4">{token.tokenPrefix ?? '—'}</div>
      </Td>
      <Td className="text-left">
        {refusal ? (
          <span className="text-danger-text">
            {refusal}
            {token.refusal === 'startup_check_failed' && token.lastSeenAt && (
              <span className="block text-[12px] text-ink-4">reported {formatRelativeTime(token.lastSeenAt)}</span>
            )}
          </span>
        ) : token.lastSeenAt ? (
          <span>
            {token.lastAction} {formatRelativeTime(token.lastSeenAt)}
            {versions && <span className="block text-[12px] text-ink-4">{versions}</span>}
            {token.versions?.subscriptionKeys?.map((key) => (
              <span
                key={key.label}
                className={`block text-[12px] ${key.exhaustedUntil ? 'text-danger-text' : key.active ? 'text-ink-1' : 'text-ink-4'}`}
              >
                {subscriptionKeyText(key)}
              </span>
            ))}
          </span>
        ) : (
          <span className="text-ink-4">Never connected</span>
        )}
      </Td>
      <Td>
        <Button size="sm" variant="ghost" aria-label={`Revoke ${token.name}`} onClick={() => onRevoke(token)}>
          Revoke
        </Button>
      </Td>
    </Tr>
  );
}

function CreateRunnerTokenDialog({
  wsId,
  open,
  onOpenChange,
}: {
  wsId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [created, setCreated] = useState<CreateTokenResult | null>(null);
  const mutation = useMutation({
    mutationFn: createToken,
    onSuccess: (result) => {
      setCreated(result);
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs-settings'] });
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'tokens'] });
    },
  });

  function close() {
    setName('');
    setCreated(null);
    mutation.reset();
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{created ? 'Copy this token now' : 'Create a runner token'}</DialogTitle>
          <DialogDescription>
            {created
              ? 'This is the only time the full value is shown. Put it in the agent runner Secret.'
              : 'A runner token works only on the agent runner API of this workspace.'}
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <>
            <DialogBody>
              <CopyBlock value={created.token} label={`Copy ${created.name}`} filename={created.name} />
            </DialogBody>
            <DialogFooter>
              <Button onClick={close}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim()) mutation.mutate({ wsId, name: name.trim(), scope: 'agent-runner' });
            }}
          >
            <DialogBody className="flex flex-col gap-1.5">
              <Label htmlFor="runner-token-name">Name</Label>
              <Input
                id="runner-token-name"
                value={name}
                placeholder="agent-runner"
                onChange={(event) => setName(event.target.value)}
              />
              {mutation.error && <p className={ERROR_CLASS}>{message(mutation.error, 'Failed to create the token')}</p>}
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button type="submit" disabled={mutation.isPending || name.trim() === ''}>
                {mutation.isPending ? 'Creating…' : 'Create token'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RevokeRunnerTokenDialog({
  wsId,
  token,
  onClose,
}: {
  wsId: string;
  token: RunnerTokenStatus | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: revokeToken,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'agent-runs-settings'] });
      void queryClient.invalidateQueries({ queryKey: ['ws', wsId, 'tokens'] });
      onClose();
    },
  });
  return (
    <Dialog open={token !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Revoke {token?.name}</DialogTitle>
          <DialogDescription>The runner using this token stops at its next request.</DialogDescription>
        </DialogHeader>
        {mutation.error && (
          <DialogBody>
            <p className={ERROR_CLASS}>{message(mutation.error, 'Failed to revoke the token')}</p>
          </DialogBody>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={mutation.isPending || token === null}
            onClick={() => token && mutation.mutate({ wsId, tokenId: token.id })}
          >
            {mutation.isPending ? 'Revoking…' : 'Revoke'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const REPOSITORY_REMEDIES: Record<string, string> = {
  repository_key_missing: 'No durable key: push again with a current CLI or desktop, or set the key.',
  repository_remote_missing: 'No git remote recorded: push again from a clone with an origin.',
  repository_remote_invalid: 'Its git remote is not a GitHub repository.',
  github_connector_unavailable: 'No single active GitHub connector covers its remote.',
};

function ReasonList({ reasons }: { reasons: AvailabilityReason[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {reasons.map((reason) => (
        <li key={reason.code} className="text-[13px] text-danger-text">
          {reason.message}
        </li>
      ))}
    </ul>
  );
}

function AvailabilitySection({ settings }: { settings: AgentRunSettings }) {
  const { availability, trigger } = settings;
  return (
    <div className="flex flex-col gap-2 text-[13px] text-ink-3">
      {availability.available ? (
        <p>Runs can start: object storage, encryption key and license are in place.</p>
      ) : (
        <>
          <p className="text-ink-2">Runs cannot start until these are fixed; queued runs wait:</p>
          <ReasonList reasons={availability.reasons} />
        </>
      )}
      {availability.repositoryReasons.length > 0 && (
        <>
          <p className="text-ink-2">
            Workflows that use repositories cannot start until these are fixed; their queued runs wait. Other workflows
            are not affected:
          </p>
          <ReasonList reasons={availability.repositoryReasons} />
        </>
      )}
      {availability.issueReasons.length > 0 && (
        <>
          <p className="text-ink-2">
            Workflows whose runs need a Jira issue cannot start until these are fixed; their queued runs wait. A
            workflow that needs no issue is not affected:
          </p>
          <ReasonList reasons={availability.issueReasons} />
        </>
      )}
      <p>
        {settings.google.configured ? (
          <>
            Google documents are connected; shared drive{' '}
            <span className="font-mono">{settings.google.sharedDriveId}</span>.
          </>
        ) : (
          'Google documents are not configured on this server.'
        )}
      </p>
      {trigger.reasons.length > 0 ? (
        <>
          <p className="text-ink-2">The Jira trigger is idle:</p>
          <ReasonList reasons={trigger.reasons} />
        </>
      ) : (
        <p>
          The Jira trigger searches {trigger.projectKeys.join(', ') || 'no projects'} for the label{' '}
          <span className="font-mono">{settings.triggerLabel}</span> every minute.
        </p>
      )}
    </div>
  );
}

/** The form remounts with fresh values when these change on the server. */
function editableValues(settings: AgentRunSettings) {
  const { runnerTokens, availability, trigger, repositories, runOwner, enabled, ...values } = settings;
  return values;
}

const HOUR = 3600;
const DAY = 86_400;

const STATUS_EVENTS = [
  { key: 'startedStatus', label: 'Started status' },
  { key: 'doneStatus', label: 'Done status' },
  { key: 'failedStatus', label: 'Failed status' },
  { key: 'cancelledStatus', label: 'Cancelled status' },
] as const;

type StatusKey = (typeof STATUS_EVENTS)[number]['key'];
type StatusValues = Record<StatusKey, string | null>;

/** The saved status stays selectable even when the connector no longer lists it. */
function StatusSelect({
  label,
  value,
  known,
  onChange,
}: {
  label: string;
  value: string | null;
  known: string[];
  onChange: (value: string | null) => void;
}) {
  const options = value && !known.includes(value) ? [value, ...known] : known;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium text-ink-2">{label}</span>
      <Select value={value ?? ''} onValueChange={(next) => onChange(next || null)} aria-label={label}>
        <option value="">No change</option>
        {options.map((status) => (
          <option key={status} value={status}>
            {status}
          </option>
        ))}
      </Select>
    </div>
  );
}

function QuestionsPolicyField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: QuestionsPolicy;
  onChange: (value: QuestionsPolicy) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-[13px] font-medium text-ink-2">{label}</legend>
      <Segmented<QuestionsPolicy>
        value={value}
        onChange={onChange}
        items={[
          { value: 'pause', label: 'Pause' },
          { value: 'assume', label: 'Assume' },
        ]}
      />
    </fieldset>
  );
}

function NumberField({
  id,
  label,
  value,
  onChange,
  step = '1',
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  step?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="number" min="0" step={step} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

type AccessMode = 'member' | 'admin' | 'members' | 'product';

function accessMode(access: WorkflowAccess | undefined): AccessMode {
  if (!access) return 'member';
  if ('roles' in access) return 'product';
  return 'members' in access ? 'members' : access.minRole;
}

/** The two rules a workflow has: who starts its runs, and who answers and approves them. */
const ACCESS_TEXT = {
  start: {
    legend: 'Who may start, re-run or continue each workflow',
    select: 'Access to',
    members: 'Members who may start',
    note: 'Only the people ticked can start it; an admin who is not ticked cannot.',
  },
  respond: {
    legend: 'Who may answer the questions and accept or send back the proposals of each workflow’s runs',
    select: 'Responders of',
    members: 'Members who may answer and approve',
    note: 'Only the people ticked can answer and approve; an admin who is not ticked cannot.',
  },
};

function WorkflowAccessField({
  wsId,
  value,
  onChange,
  kind = 'start',
}: {
  wsId: string;
  value: Record<string, WorkflowAccess>;
  onChange: (value: Record<string, WorkflowAccess>) => void;
  kind?: keyof typeof ACCESS_TEXT;
}) {
  const copy = ACCESS_TEXT[kind];
  const workflows = useQuery(agentRunWorkflowsQueryOptions(wsId));
  const members = useQuery(membersQueryOptions(wsId));
  const people = (members.data ?? []).filter((member) => !member.pending);

  function set(id: string, access: WorkflowAccess | undefined) {
    const { [id]: _, ...rest } = value;
    onChange(access ? { ...rest, [id]: access } : rest);
  }

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-[13px] text-ink-3">{copy.legend}</legend>
      {workflows.isError && <p className={ERROR_CLASS}>{message(workflows.error, 'Failed to load the workflows')}</p>}
      {workflows.data?.length === 0 && <p className="text-[13px] text-ink-4">No runner advertises a workflow yet.</p>}
      {(workflows.data ?? []).map((workflow) => {
        const access = value[workflow.id];
        const named = access && 'members' in access ? access.members : null;
        // A named member who left stays listed so the save that drops them is a visible choice.
        const gone = (named ?? []).filter((id) => !people.some((member) => member.userId === id));
        return (
          <div key={workflow.id} className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-[160px] text-[13px] font-medium text-ink-2">{workflow.title}</span>
              <Select
                className="w-auto min-w-[180px]"
                aria-label={`${copy.select} ${workflow.title}`}
                value={accessMode(access)}
                onValueChange={(mode) =>
                  set(
                    workflow.id,
                    mode === 'members'
                      ? { members: [] }
                      : mode === 'admin'
                        ? { minRole: 'admin' }
                        : mode === 'product'
                          ? { roles: ['product'] }
                          : undefined,
                  )
                }
              >
                <option value="member">Every member</option>
                <option value="product">Product members and admins</option>
                <option value="admin">Admins only</option>
                <option value="members">Named members</option>
              </Select>
            </div>
            {named && (
              <fieldset
                aria-label={`${copy.members} ${workflow.title}`}
                className="flex flex-col gap-1 pl-1 text-[13px] text-ink-2"
              >
                <p className="text-[12.5px] text-ink-4">{copy.note}</p>
                {members.isError && (
                  <p className={ERROR_CLASS}>{message(members.error, 'Failed to load the members')}</p>
                )}
                {[
                  ...people.map((member) => ({ id: member.userId, label: member.displayName ?? member.email })),
                  ...gone.map((id) => ({ id, label: `${id} (no longer a member)` })),
                ].map(({ id, label }) => (
                  <label key={id} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={named.includes(id)}
                      onChange={(event) =>
                        set(workflow.id, {
                          members: event.target.checked ? [...named, id] : named.filter((other) => other !== id),
                        })
                      }
                    />
                    {label}
                  </label>
                ))}
              </fieldset>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}

/** The form's copy of a trigger: the issue types as typed, split when the settings are saved. */
type TriggerDraft = {
  status: string;
  issueTypes: string;
  /** Empty when no child issue starts the workflow. */
  childStatus: string;
  childTypes: string;
  /** Empty when the parent stays in its status. */
  parentStatus: string;
};

function triggerDrafts(triggers: AgentRunSettings['workflowTriggers'] | undefined): Record<string, TriggerDraft> {
  return Object.fromEntries(
    Object.entries(triggers ?? {}).map(([id, trigger]) => [
      id,
      {
        status: trigger.status,
        issueTypes: trigger.issueTypes.join(', '),
        childStatus: trigger.children?.status ?? '',
        childTypes: trigger.children?.issueTypes.join(', ') ?? '',
        parentStatus: trigger.children?.parentStatus ?? '',
      },
    ]),
  );
}

const typesOf = (typed: string) =>
  typed
    .split(',')
    .map((type) => type.trim())
    .filter(Boolean);
const issueTypesOf = (draft: TriggerDraft) => typesOf(draft.issueTypes);

function triggerOf(draft: TriggerDraft): AgentRunSettings['workflowTriggers'][string] {
  return {
    status: draft.status,
    issueTypes: issueTypesOf(draft),
    ...(draft.childStatus
      ? {
          children: {
            status: draft.childStatus,
            issueTypes: typesOf(draft.childTypes),
            ...(draft.parentStatus ? { parentStatus: draft.parentStatus } : {}),
          },
        }
      : {}),
  };
}

function WorkflowTriggersField({
  wsId,
  known,
  value,
  onChange,
}: {
  wsId: string;
  known: string[];
  value: Record<string, TriggerDraft>;
  onChange: (value: Record<string, TriggerDraft>) => void;
}) {
  const workflows = useQuery(agentRunWorkflowsQueryOptions(wsId));

  function set(id: string, draft: TriggerDraft | undefined) {
    const { [id]: _, ...rest } = value;
    onChange(draft ? { ...rest, [id]: draft } : rest);
  }

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-[13px] text-ink-3">Start a workflow when an issue reaches a Jira status</legend>
      <p className="text-[12.5px] text-ink-4">
        Checked every minute, once per issue. Such a run always waits for a person to accept its proposal, and the
        statuses above never move its issue. With a status for child issues, each child that reaches it starts a run on
        its parent for the children not yet reviewed; the parent moves to the status chosen for it, and to the
        workflow’s own status once no child is left.
      </p>
      {[
        ...(workflows.data ?? []).map(({ id, title }) => ({ id, title })),
        // A saved trigger of a workflow no runner advertises now is still searched: it stays listed so it can be turned off.
        ...Object.keys(value)
          .filter((id) => workflows.isSuccess && !workflows.data.some((workflow) => workflow.id === id))
          .map((id) => ({ id, title: `${id} (no runner advertises it)` })),
      ].map((workflow) => {
        const draft = value[workflow.id];
        const withSaved = (status: string) => (status && !known.includes(status) ? [status, ...known] : known);
        const options = withSaved(draft?.status ?? '');
        return (
          <div key={workflow.id} className="flex flex-wrap items-center gap-2">
            <span className="min-w-[160px] text-[13px] font-medium text-ink-2">{workflow.title}</span>
            <Select
              className="w-auto min-w-[180px]"
              aria-label={`Status that starts ${workflow.title}`}
              value={draft?.status ?? ''}
              onValueChange={(status) =>
                set(
                  workflow.id,
                  status
                    ? {
                        issueTypes: 'Epic',
                        childStatus: '',
                        childTypes: '',
                        parentStatus: '',
                        ...draft,
                        status,
                      }
                    : undefined,
                )
              }
            >
              <option value="">Not started by a status</option>
              {options.map((status) => (
                <option key={status} value={status}>
                  {status}
                </option>
              ))}
            </Select>
            {draft && (
              <Input
                className="w-auto min-w-[180px]"
                aria-label={`Issue types that start ${workflow.title}`}
                placeholder="Epic, Story"
                value={draft.issueTypes}
                onChange={(event) => set(workflow.id, { ...draft, issueTypes: event.target.value })}
              />
            )}
            {draft && (
              <div className="flex basis-full flex-wrap items-center gap-2 pl-[168px]">
                <Select
                  className="w-auto min-w-[180px]"
                  aria-label={`Status of a child issue that starts ${workflow.title}`}
                  value={draft.childStatus}
                  onValueChange={(childStatus) =>
                    set(workflow.id, { ...draft, childStatus, childTypes: draft.childTypes || 'Story' })
                  }
                >
                  <option value="">Not started by child issues</option>
                  {withSaved(draft.childStatus).map((status) => (
                    <option key={status} value={status}>
                      {status}
                    </option>
                  ))}
                </Select>
                {draft.childStatus && (
                  <>
                    <Input
                      className="w-auto min-w-[180px]"
                      aria-label={`Child issue types that start ${workflow.title}`}
                      placeholder="Story"
                      value={draft.childTypes}
                      onChange={(event) => set(workflow.id, { ...draft, childTypes: event.target.value })}
                    />
                    <Select
                      className="w-auto min-w-[180px]"
                      aria-label={`Status the parent moves to while ${workflow.title} reviews part of it`}
                      value={draft.parentStatus}
                      onValueChange={(parentStatus) => set(workflow.id, { ...draft, parentStatus })}
                    >
                      <option value="">The parent stays in its status</option>
                      {withSaved(draft.parentStatus).map((status) => (
                        <option key={status} value={status}>
                          {status}
                        </option>
                      ))}
                    </Select>
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

function SettingsForm({ wsId, settings }: { wsId: string; settings: AgentRunSettings }) {
  const queryClient = useQueryClient();
  const known = useQuery(agentRunJiraStatusesQueryOptions(wsId));
  const [workflowAccess, setWorkflowAccess] = useState(settings.workflowAccess ?? {});
  const accessChanged = JSON.stringify(workflowAccess) !== JSON.stringify(settings.workflowAccess ?? {});
  const [workflowResponders, setWorkflowResponders] = useState(settings.workflowResponders ?? {});
  const respondersChanged = JSON.stringify(workflowResponders) !== JSON.stringify(settings.workflowResponders ?? {});
  const emptyList = [...Object.values(workflowAccess), ...Object.values(workflowResponders)].some(
    (access) => 'members' in access && access.members.length === 0,
  );
  const [triggerLabel, setTriggerLabel] = useState(settings.triggerLabel);
  const [triggers, setTriggers] = useState(() => triggerDrafts(settings.workflowTriggers));
  const noIssueType = Object.values(triggers).some(
    (draft) => issueTypesOf(draft).length === 0 || (draft.childStatus !== '' && typesOf(draft.childTypes).length === 0),
  );
  const workflowTriggers = Object.fromEntries(Object.entries(triggers).map(([id, draft]) => [id, triggerOf(draft)]));
  const triggersChanged = JSON.stringify(workflowTriggers) !== JSON.stringify(settings.workflowTriggers ?? {});
  const [statuses, setStatuses] = useState<StatusValues>({
    startedStatus: settings.startedStatus,
    doneStatus: settings.doneStatus,
    failedStatus: settings.failedStatus,
    cancelledStatus: settings.cancelledStatus,
  });
  const [scopeQuestionsPolicy, setScopeQuestionsPolicy] = useState(settings.scopeQuestionsPolicy);
  const [implementQuestionsPolicy, setImplementQuestionsPolicy] = useState(settings.implementQuestionsPolicy);
  const [scopeAcceptancePolicy, setScopeAcceptancePolicy] = useState(settings.scopeAcceptancePolicy);
  const [spend, setSpend] = useState(String(settings.maxSpendUsd));
  const [turnHours, setTurnHours] = useState(String(settings.maxTurnDurationSeconds / HOUR));
  const [activeHours, setActiveHours] = useState(String(settings.maxActiveSeconds / HOUR));
  const [waitingDays, setWaitingDays] = useState(String(settings.waitingLimitSeconds / DAY));
  const [startedRuns, setStartedRuns] = useState(String(settings.maxStartedRuns));
  const [repositories, setRepositories] = useState(String(settings.maxRepositories));
  const [model, setModel] = useState(settings.model ?? '');
  const [autoChecks, setAutoChecks] = useState(settings.autoContinueChecks.join('\n'));
  const [autoOnReview, setAutoOnReview] = useState(settings.autoContinueOnReview);
  const [autoMax, setAutoMax] = useState(String(settings.maxAutoContinuations));
  const [alertMode, setAlertMode] = useState(settings.keyAlertMode);
  const [alertFiveHour, setAlertFiveHour] = useState(String(settings.keyAlertFiveHourPercent));
  const [alertSevenDay, setAlertSevenDay] = useState(String(settings.keyAlertSevenDayPercent));
  const [alertRecipients, setAlertRecipients] = useState(settings.keyAlertRecipients.join('\n'));
  const save = useMutation({
    mutationFn: updateAgentRunSettings,
    onSuccess: (next) => queryClient.setQueryData(agentRunSettingsQueryOptions(wsId).queryKey, next),
  });

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          wsId,
          triggerLabel: triggerLabel.trim(),
          ...statuses,
          scopeQuestionsPolicy,
          implementQuestionsPolicy,
          scopeAcceptancePolicy,
          maxSpendUsd: Number(spend),
          maxTurnDurationSeconds: Math.round(Number(turnHours) * HOUR),
          maxActiveSeconds: Math.round(Number(activeHours) * HOUR),
          waitingLimitSeconds: Math.round(Number(waitingDays) * DAY),
          maxStartedRuns: Number(startedRuns),
          maxRepositories: Number(repositories),
          // One per line: a check's name may hold a comma, as in "test (linux, node22)".
          autoContinueChecks: lines(autoChecks),
          autoContinueOnReview: autoOnReview,
          maxAutoContinuations: Number(autoMax),
          model: model.trim() || null,
          keyAlertMode: alertMode,
          keyAlertFiveHourPercent: Number(alertFiveHour),
          keyAlertSevenDayPercent: Number(alertSevenDay),
          keyAlertRecipients: lines(alertRecipients),
          // The server refuses a named member who has left, so an untouched map is not resent.
          ...(accessChanged ? { workflowAccess } : {}),
          ...(respondersChanged ? { workflowResponders } : {}),
          ...(triggersChanged ? { workflowTriggers } : {}),
        });
      }}
    >
      <div className="flex flex-col gap-1.5 sm:max-w-xs">
        <Label htmlFor="agent-runs-trigger-label">Trigger label</Label>
        <Input id="agent-runs-trigger-label" value={triggerLabel} onChange={(e) => setTriggerLabel(e.target.value)} />
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="text-[13px] text-ink-3">
          Move the Jira issue when a run starts, delivers, fails or is cancelled
        </legend>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {STATUS_EVENTS.map(({ key, label }) => (
            <StatusSelect
              key={key}
              label={label}
              value={statuses[key]}
              known={known.data?.statuses ?? []}
              onChange={(value) => setStatuses((current) => ({ ...current, [key]: value }))}
            />
          ))}
        </div>
        {known.isError && (
          <p className={ERROR_CLASS}>{message(known.error, 'Failed to load the Jira connector’s statuses')}</p>
        )}
      </fieldset>
      <div className="flex flex-wrap gap-6">
        <QuestionsPolicyField label="Scope questions" value={scopeQuestionsPolicy} onChange={setScopeQuestionsPolicy} />
        <QuestionsPolicyField
          label="Implement questions"
          value={implementQuestionsPolicy}
          onChange={setImplementQuestionsPolicy}
        />
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-medium text-ink-2">Scope acceptance</span>
          <Segmented<'required' | 'automatic'>
            value={scopeAcceptancePolicy}
            onChange={setScopeAcceptancePolicy}
            items={[
              { value: 'required', label: 'Required' },
              { value: 'automatic', label: 'Automatic' },
            ]}
          />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <NumberField id="agent-runs-spend" label="Spend per run (USD)" value={spend} onChange={setSpend} step="any" />
        <NumberField
          id="agent-runs-turn"
          label="Turn duration (hours)"
          value={turnHours}
          onChange={setTurnHours}
          step="any"
        />
        <NumberField
          id="agent-runs-active"
          label="Active time per run (hours)"
          value={activeHours}
          onChange={setActiveHours}
          step="any"
        />
        <NumberField
          id="agent-runs-waiting"
          label="Waiting limit (days)"
          value={waitingDays}
          onChange={setWaitingDays}
          step="any"
        />
        <NumberField
          id="agent-runs-started"
          label="Started runs at once"
          value={startedRuns}
          onChange={setStartedRuns}
        />
        <NumberField
          id="agent-runs-repositories"
          label="Repositories per run"
          value={repositories}
          onChange={setRepositories}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="agent-runs-model">Model</Label>
        <Input
          id="agent-runs-model"
          value={model}
          placeholder="Claude Code default"
          onChange={(e) => setModel(e.target.value)}
        />
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="text-[13px] text-ink-3">
          Continue a delivered run by itself, from what its pull requests show
        </legend>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="agent-runs-auto-checks">Checks whose failure continues the run</Label>
          <Textarea
            id="agent-runs-auto-checks"
            value={autoChecks}
            placeholder={'One name pattern per line, for example:\ntest*\nlint'}
            onChange={(e) => setAutoChecks(e.target.value)}
          />
        </div>
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={autoOnReview} onChange={(e) => setAutoOnReview(e.target.checked)} />
          Also when a review requests changes, ten minutes after the last activity on the pull request
        </label>
        <div className="sm:max-w-xs">
          <NumberField
            id="agent-runs-auto-max"
            label="Automatic continuations per run"
            value={autoMax}
            onChange={setAutoMax}
          />
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-3">
        <legend className="text-[13px] text-ink-3">
          Alert in Slack, every ten minutes until accepted, when the runner’s Claude subscription keys run out
        </legend>
        {!settings.slack.configured && (
          <p className="text-[13px] text-ink-4">Slack is not set up on this server, so no alert is sent.</p>
        )}
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-medium text-ink-2">Alert when the percentage is reached by</span>
          <Segmented<KeyAlertMode>
            value={alertMode}
            onChange={setAlertMode}
            items={[
              { value: 'average', label: 'The keys on average' },
              { value: 'every', label: 'Every key' },
            ]}
          />
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <NumberField
            id="agent-runs-alert-five-hour"
            label="5-hour limit (%)"
            value={alertFiveHour}
            onChange={setAlertFiveHour}
          />
          <NumberField
            id="agent-runs-alert-seven-day"
            label="Weekly limits (%)"
            value={alertSevenDay}
            onChange={setAlertSevenDay}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="agent-runs-alert-recipients">Send alerts to</Label>
          <Textarea
            id="agent-runs-alert-recipients"
            value={alertRecipients}
            placeholder={'One email, #channel or channel ID per line. Empty: no alerts.'}
            onChange={(e) => setAlertRecipients(e.target.value)}
          />
          <p className="text-[12px] text-ink-4">Invite the Slack app to each channel first.</p>
        </div>
      </fieldset>
      <WorkflowTriggersField wsId={wsId} known={known.data?.statuses ?? []} value={triggers} onChange={setTriggers} />
      {noIssueType && (
        <p className={ERROR_CLASS}>Name at least one issue type for each workflow started by a status.</p>
      )}
      <WorkflowAccessField wsId={wsId} value={workflowAccess} onChange={setWorkflowAccess} />
      <WorkflowAccessField wsId={wsId} kind="respond" value={workflowResponders} onChange={setWorkflowResponders} />
      {emptyList && <p className={ERROR_CLASS}>Tick at least one member for each workflow limited to named members.</p>}
      {save.error && <p className={ERROR_CLASS}>{message(save.error, 'Failed to save the settings')}</p>}
      <div>
        <Button type="submit" size="sm" disabled={save.isPending || emptyList || noIssueType}>
          {save.isPending ? 'Saving…' : 'Save settings'}
        </Button>
      </div>
    </form>
  );
}

function RepositoriesSection({ repositories }: { repositories: RepositoryEligibility[] }) {
  return (
    <section aria-label="Repositories" className="flex flex-col gap-2">
      <h3 className="text-[13.5px] font-medium text-ink-1">Repositories</h3>
      {repositories.length === 0 ? (
        <EmptyNote>No repositories connected to this workspace yet. Connect one on the Repositories page.</EmptyNote>
      ) : (
        <Table minWidth={520}>
          <thead>
            <tr>
              <Th>Key</Th>
              <Th className="text-left">Eligibility</Th>
            </tr>
          </thead>
          <tbody>
            {repositories.map((repository) => (
              <Tr key={repository.name}>
                <Td className="text-left">
                  <div className="font-mono text-ink-1">{repository.key ?? '—'}</div>
                  {repository.key !== repository.name && (
                    <div className="text-[12px] text-ink-4">{repository.name}</div>
                  )}
                </Td>
                <Td className="text-left">
                  {repository.eligible ? (
                    <span>Eligible</span>
                  ) : (
                    <span className="text-danger-text">
                      {(repository.reason && REPOSITORY_REMEDIES[repository.reason]) ?? repository.reason}
                    </span>
                  )}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      )}
    </section>
  );
}

export function AgentRunsPanel({ wsId, slug }: { wsId: string; slug: string }) {
  const queryClient = useQueryClient();
  const settings = useQuery(agentRunSettingsQueryOptions(wsId));
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<RunnerTokenStatus | null>(null);
  const update = useMutation({
    mutationFn: updateAgentRunSettings,
    onSuccess: (next) => {
      queryClient.setQueryData(agentRunSettingsQueryOptions(wsId).queryKey, next);
      // The navigation entry is gated by the /me flag.
      void queryClient.invalidateQueries({ queryKey: ['me'] });
    },
  });

  const data = settings.data;
  const enabled = data?.enabled ?? false;
  const owner = data?.runOwner ?? null;

  return (
    <Card>
      <CardHead
        title="Agent runs"
        sub="Take Jira issues to draft pull requests with your own agent runner"
        right={data && <span className="text-[12.5px] text-ink-3">{enabled ? 'Enabled' : 'Not enabled'}</span>}
      />
      <CardBody className="flex flex-col gap-4 pt-2">
        {settings.isError && (
          <p className={ERROR_CLASS}>{message(settings.error, 'Failed to load agent run settings')}</p>
        )}
        {update.error && <p className={ERROR_CLASS}>{message(update.error, 'Failed to update the setting')}</p>}
        {data && !enabled && (
          <EmptyNote>
            Agent runs are not enabled for this workspace. Ask your Coredoc administrator to enable them.
          </EmptyNote>
        )}
        {enabled && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[13px] text-ink-3">
            <span>
              {owner
                ? `Jira-triggered runs act as ${owner.email ?? owner.userId}`
                : 'Jira-triggered runs need a run owner'}
              {owner && !owner.valid && (
                <span className="text-danger-text"> — no longer a member; take over to resume Jira triggers</span>
              )}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={update.isPending}
              onClick={() => update.mutate({ wsId, takeOverOwnership: true })}
            >
              Take over ownership
            </Button>
          </div>
        )}
        {data && <AvailabilitySection settings={data} />}
        {data && <SettingsForm key={JSON.stringify(editableValues(data))} wsId={wsId} settings={data} />}

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <h3 className="text-[13.5px] font-medium text-ink-1">Runner tokens</h3>
            <div className="flex items-center gap-3">
              <a href={`/w/${encodeURIComponent(slug)}/key-alerts`} className="text-[13px] text-ink-3 underline">
                Key usage and alerts
              </a>
              <Button size="sm" variant="outline" onClick={() => setCreating(true)}>
                Create runner token
              </Button>
            </div>
          </div>
          {data && data.runnerTokens.length === 0 ? (
            <EmptyNote>No runner tokens yet. Runs wait in the queue until a runner connects.</EmptyNote>
          ) : (
            data && (
              <Table minWidth={520}>
                <thead>
                  <tr>
                    <Th>Token</Th>
                    <Th className="text-left">Last claim or heartbeat</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {data.runnerTokens.map((token) => (
                    <RunnerTokenRow key={token.id} token={token} onRevoke={setRevoking} />
                  ))}
                </tbody>
              </Table>
            )
          )}
        </div>
        {data && <RepositoriesSection repositories={data.repositories} />}
      </CardBody>
      <CreateRunnerTokenDialog wsId={wsId} open={creating} onOpenChange={setCreating} />
      <RevokeRunnerTokenDialog wsId={wsId} token={revoking} onClose={() => setRevoking(null)} />
    </Card>
  );
}
