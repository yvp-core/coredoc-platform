/**
 * Every caller holds `lockCloudAgentRunCreation` for the workspace, so creation
 * and promotion see one consistent order across all processes.
 */
import { randomUUID } from 'node:crypto';
import { RepositoryMode, type WorkflowShape } from '@coredoc/core/agent-runner';
import type { AgentRunSettings, CloudAgentRun, Prisma } from '../../generated/prisma/client.js';
import { activeGithubConnectors } from '../../libs/github/github-repository-resolver.service.js';
import { FAILURE_MESSAGES } from './failure-codes.js';
import { jiraOutcomeOf, queueStatusTransition, StatusEvent } from './jira-outcome.js';
import {
  activeStatusOf,
  type QuestionsPolicy,
  type RunFailureCode,
  RunStatus,
  type RunTrigger,
  type ScopeAcceptancePolicy,
  ServerEventType,
  TERMINAL_RUN_STATUSES,
} from './run-states.js';
import { appendRunEvents, type Tx } from './run-store.js';
import { issueUnavailable } from './run-checks.js';
import { firstPhase, issueStatusFor, newSessionIds } from './run-workflow.js';

export interface NewRun {
  /** Null, with `issueKey`, for a run that starts from its workflow's input and attaches the issue later. */
  jiraIssueId: string | null;
  issueKey: string | null;
  issueTitle: string | null;
  input?: Record<string, string> | null;
  /** Set by the person who starts the run; a rerun copies it, the Jira trigger leaves it out. */
  displayTitle?: string | null;
  jiraConnectorId: string | null;
  trigger: RunTrigger;
  startedBy: string | null;
  runOwnerId: string;
  previousRunId?: string;
  /** The change of the run a re-run repeats. A run of an issue that has runs joins theirs whatever this says. */
  changeId?: string;
  workflow: WorkflowShape;
  scopeQuestionsPolicy: QuestionsPolicy;
  implementQuestionsPolicy: QuestionsPolicy;
  scopeAcceptancePolicy: ScopeAcceptancePolicy;
  seeds: string[];
  notes?: string | null;
  /** A Jira-triggered run that fails validation is created `failed`. */
  failure?: { code: RunFailureCode; reason: string };
}

const ISSUE_TITLE_MAX_CHARS = 255;

/** An issue's summary cut to the column, by code point. */
export function issueTitleColumn(title: string | null): string | null {
  return title ? [...title].slice(0, ISSUE_TITLE_MAX_CHARS).join('') : null;
}

function runBranch(issueKey: string, ordinal: number): string {
  return ordinal === 1 ? `coredoc/${issueKey}` : `coredoc/${issueKey}-${ordinal}`;
}

/** Budgets and the model always come from the current settings; policies come from the caller. */
export async function createRun(
  tx: Tx,
  workspaceId: string,
  settings: AgentRunSettings,
  input: NewRun,
  at: Date,
): Promise<CloudAgentRun> {
  const { jiraIssueId, issueKey } = input;
  // Without an issue there is nothing to name the branch after.
  const id = issueKey === null ? randomUUID() : undefined;
  // Read under the creation lock, as the ordinal is: an issue's runs never end up in two changes.
  const ofIssue =
    jiraIssueId === null
      ? null
      : await tx.cloudAgentRun.findFirst({ where: { workspaceId, jiraIssueId }, select: { changeId: true } });
  const changeId = ofIssue?.changeId ?? input.changeId;
  const ordinal = changeId ? (await tx.cloudAgentRun.count({ where: { workspaceId, changeId } })) + 1 : 1;
  const status = input.failure ? RunStatus.Failed : RunStatus.Queued;
  const run = await tx.cloudAgentRun.create({
    data: {
      ...(id ? { id } : {}),
      // Left out, the column's default makes a new change.
      ...(changeId ? { changeId } : {}),
      workspaceId,
      jiraIssueId: input.jiraIssueId,
      issueKey: input.issueKey,
      issueTitle: issueTitleColumn(input.issueTitle),
      displayTitle: input.displayTitle ?? null,
      jiraConnectorId: input.jiraConnectorId,
      trigger: input.trigger,
      startedBy: input.startedBy,
      runOwnerId: input.runOwnerId,
      previousRunId: input.previousRunId ?? null,
      status,
      phase: firstPhase(input.workflow),
      workflow: input.workflow.id,
      workflowShape: input.workflow as unknown as Prisma.InputJsonObject,
      sessionIds: newSessionIds(input.workflow),
      scopeQuestionsPolicy: input.scopeQuestionsPolicy,
      implementQuestionsPolicy: input.implementQuestionsPolicy,
      scopeAcceptancePolicy: input.scopeAcceptancePolicy,
      model: settings.model,
      seeds: input.seeds,
      notes: input.notes ?? null,
      ...(input.input ? { input: input.input } : {}),
      runOrdinal: ordinal,
      branch: id ? `coredoc/run-${id.slice(0, 8)}` : runBranch(issueKey!, ordinal),
      maxSpendUsd: settings.maxSpendUsd,
      maxActiveSeconds: settings.maxActiveSeconds,
      waitingLimitSeconds: settings.waitingLimitSeconds,
      maxTurnDurationSeconds: settings.maxTurnDurationSeconds,
      maxRepositories: settings.maxRepositories,
      failureCode: input.failure?.code ?? null,
      failureReason: input.failure?.reason ?? null,
      finishedAt: input.failure ? at : null,
      createdAt: at,
      queuedAt: at,
    },
  });
  await appendRunEvents(
    tx,
    { workspaceId, runId: run.id },
    [
      {
        type: ServerEventType.StatusChanged,
        payload: input.failure
          ? {
              from: null,
              to: status,
              code: input.failure.code,
              message: FAILURE_MESSAGES[input.failure.code],
              reason: input.failure.reason,
            }
          : { from: null, to: status },
      },
    ],
    at,
  );
  return run;
}

/**
 * Runs waiting for a person keep their slot. The caller has checked that runs may start. A
 * continued run already has its turn and goes back to its phase; a new one starts its first phase.
 */
export async function promoteQueuedRuns(
  tx: Tx,
  workspaceId: string,
  settings: AgentRunSettings,
  at: Date,
): Promise<string[]> {
  const started = await tx.cloudAgentRun.count({
    where: { workspaceId, status: { notIn: [RunStatus.Queued, ...TERMINAL_RUN_STATUSES] } },
  });
  const free = settings.maxStartedRuns - started;
  if (free <= 0) return [];
  // Without an active GitHub connector the runs that use repositories keep waiting, as its first
  // turn would fail each of them; the runs that use none go ahead of them.
  // The same without Jira: only the runs of a workflow that needs no issue go ahead.
  const github = await tx.deliveryConnector.count({ where: activeGithubConnectors(workspaceId) });
  const issue = await issueUnavailable(tx, workspaceId);
  const queued = await tx.cloudAgentRun.findMany({
    where: {
      workspaceId,
      status: RunStatus.Queued,
      AND: [
        github > 0 ? {} : { workflowShape: { path: ['repositories'], equals: RepositoryMode.None } },
        issue.length === 0 ? {} : { workflowShape: { path: ['issue'], equals: false } },
      ],
    },
    orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
    take: free,
    select: {
      id: true,
      jiraIssueId: true,
      jiraOutcome: true,
      phase: true,
      continuations: true,
      startedAt: true,
      workflow: true,
    },
  });
  for (const { id, jiraIssueId, jiraOutcome, phase, continuations, startedAt, workflow } of queued) {
    const status = activeStatusOf(phase);
    await tx.cloudAgentRun.update({
      where: { id },
      data: {
        status,
        startedAt: startedAt ?? at,
        activeSince: at,
        jiraOutcome: queueStatusTransition(
          jiraOutcomeOf({ jiraOutcome }),
          StatusEvent.Started,
          // A run without an issue has nothing to move yet.
          jiraIssueId === null ? null : issueStatusFor(settings, workflow, settings.startedStatus),
          at,
        ) as unknown as Prisma.InputJsonObject,
      },
    });
    if (continuations === 0) {
      await tx.cloudAgentRunTurn.create({
        data: { workspaceId, runId: id, ordinal: 1, kind: phase, createdAt: at },
      });
    }
    await appendRunEvents(
      tx,
      { workspaceId, runId: id },
      [{ type: ServerEventType.StatusChanged, payload: { from: RunStatus.Queued, to: status } }],
      at,
    );
  }
  return queued.map(({ id }) => id);
}
