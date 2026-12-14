/** Each write runs inside the caller's transaction, after the caller locked the run row. */
import type { CloudAgentRun, Prisma } from '../../generated/prisma/client.js';
import { FAILURE_MESSAGES } from './failure-codes.js';
import {
  type JiraCommentOutcome,
  jiraOutcomeOf,
  queueStatusTransition,
  queueWaitingComment,
  type RunJiraOutcome,
  StatusEvent,
  supersedeStartedTransition,
} from './jira-outcome.js';
import {
  isTerminalRunStatus,
  QuestionState,
  type RunFailureCode,
  RunPhase,
  RunStatus,
  RunTrigger,
  ServerEventType,
  TurnState,
} from './run-states.js';
import { appendRunEvents, type NewRunEvent, type Tx } from './run-store.js';
import { issueStatusFor } from './run-workflow.js';

const WAITING_STATUSES: readonly string[] = [RunStatus.AwaitingAnswer, RunStatus.AwaitingScopeAcceptance];
/** What the member who started the run hears about in Slack. A run they cancelled is no news to them. */
const SLACK_STATUSES: readonly string[] = [...WAITING_STATUSES, RunStatus.Done, RunStatus.Failed];

/** Every state-advancing write starts here; a run of another workspace is neither locked nor returned. */
export async function lockRun(tx: Tx, workspaceId: string, runId: string): Promise<CloudAgentRun | null> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM cloud_agent_runs WHERE id = ${runId}::uuid AND workspace_id = ${workspaceId}::uuid FOR UPDATE`;
  if (!rows[0]) return null;
  return tx.cloudAgentRun.findFirstOrThrow({ where: { id: runId, workspaceId } });
}

/** Active time counts from leaving `queued` and stops while the run waits for a person. */
export async function setRunStatus(
  tx: Tx,
  run: CloudAgentRun,
  to: string,
  at: Date,
  data: Record<string, unknown> = {},
  events: NewRunEvent[] = [],
): Promise<CloudAgentRun> {
  const wasActive = run.activeSince !== null;
  const nowActive = !WAITING_STATUSES.includes(to) && !isTerminalRunStatus(to) && to !== RunStatus.Queued;
  const elapsed = wasActive ? Math.max(0, Math.floor((at.getTime() - run.activeSince!.getTime()) / 1000)) : 0;
  const updated = await tx.cloudAgentRun.update({
    where: { id: run.id },
    data: {
      status: to,
      activeSeconds: run.activeSeconds + (wasActive && !nowActive ? elapsed : 0),
      activeSince: nowActive ? (wasActive ? run.activeSince : at) : null,
      waitingSince: WAITING_STATUSES.includes(to) ? at : null,
      // Nobody started a run a status started, so nobody watches it: Jira tells the issue's people it waits.
      ...(WAITING_STATUSES.includes(to) && run.trigger === RunTrigger.JiraStatus && run.jiraIssueId !== null
        ? { jiraOutcome: queueWaitingComment(jiraOutcomeOf(run), at) as unknown as Prisma.InputJsonObject }
        : {}),
      ...(SLACK_STATUSES.includes(to) && run.startedBy !== null
        ? { slackNotice: { state: 'pending', attempts: 0, nextAttemptAt: at.toISOString() } }
        : {}),
      ...(isTerminalRunStatus(to) ? { finishedAt: at } : {}),
      ...data,
    },
  });
  await appendRunEvents(
    tx,
    { workspaceId: run.workspaceId, runId: run.id },
    [...events, { type: ServerEventType.StatusChanged, payload: { from: run.status, to } }],
    at,
  );
  return updated;
}

export async function deleteTurnTokens(tx: Tx, turnIds: string[]): Promise<void> {
  if (turnIds.length) await tx.serviceToken.deleteMany({ where: { owningTurnId: { in: turnIds } } });
}

export async function failRun(
  tx: Tx,
  run: CloudAgentRun,
  code: RunFailureCode,
  reason: string | null,
  at: Date,
): Promise<void> {
  await endRun(tx, run, RunStatus.Failed, at, {
    failureCode: code,
    failureReason: (reason ?? FAILURE_MESSAGES[code]).slice(0, 2_000),
  });
}

/** The runner hears `stop` at its next heartbeat; a cancelled run gets no Jira comment. */
export async function cancelRun(tx: Tx, run: CloudAgentRun, at: Date): Promise<void> {
  const settings = await tx.agentRunSettings.findUnique({
    where: { workspaceId: run.workspaceId },
    select: { cancelledStatus: true, workflowTriggers: true },
  });
  // A run without an issue has nothing to move.
  const status = run.jiraIssueId === null ? null : issueStatusFor(settings, run.workflow, settings?.cancelledStatus);
  const jiraOutcome = queueStatusTransition(jiraOutcomeOf(run), StatusEvent.Cancelled, status, at);
  await endRun(tx, run, RunStatus.Cancelled, at, { jiraOutcome });
}

export async function markRunDone(
  tx: Tx,
  run: CloudAgentRun,
  at: Date,
  data: Record<string, unknown>,
  events: NewRunEvent[],
): Promise<void> {
  await endRun(tx, run, RunStatus.Done, at, data, events);
}

/** A run with nothing to deliver ends through the same done comment and transition as a delivered one. */
export async function endWithoutDelivery(
  tx: Tx,
  run: CloudAgentRun,
  at: Date,
  data: Record<string, unknown> = {},
  events: NewRunEvent[] = [],
): Promise<void> {
  // Only a workflow that needs no issue gets here without one: there is no comment to wait for.
  if (run.jiraIssueId === null) {
    await markRunDone(tx, run, at, data, events);
    return;
  }
  const done: JiraCommentOutcome = { state: 'pending', attempts: 0, nextAttemptAt: at.toISOString() };
  await setRunStatus(
    tx,
    run,
    RunStatus.Delivering,
    at,
    {
      ...data,
      phase: RunPhase.Delivery,
      jiraOutcome: { ...jiraOutcomeOf(run), done } as unknown as Prisma.InputJsonObject,
    },
    events,
  );
}

/**
 * The turn is abandoned and its MCP token deleted in the same transaction, so
 * neither claim nor lease expiry ever hands the run new work.
 */
async function endRun(
  tx: Tx,
  run: CloudAgentRun,
  to: RunStatus,
  at: Date,
  data: Record<string, unknown>,
  events: NewRunEvent[] = [],
): Promise<void> {
  if (isTerminalRunStatus(run.status)) return;
  const pending = await tx.cloudAgentRunTurn.findMany({
    where: { runId: run.id, state: { in: [TurnState.Queued, TurnState.Claimed] } },
    select: { id: true },
  });
  await tx.cloudAgentRunTurn.updateMany({
    where: { id: { in: pending.map((turn) => turn.id) } },
    data: { state: TurnState.Abandoned },
  });
  await deleteTurnTokens(
    tx,
    pending.map((turn) => turn.id),
  );
  await cancelOpenQuestions(tx, run, at);
  const jiraOutcome = supersedeStartedTransition(
    (data.jiraOutcome as RunJiraOutcome | undefined) ?? jiraOutcomeOf(run),
  );
  await setRunStatus(tx, run, to, at, { ...data, jiraOutcome }, events);
}

export async function cancelOpenQuestions(tx: Tx, run: CloudAgentRun, at: Date): Promise<void> {
  const open = await tx.cloudAgentRunQuestion.findMany({
    where: { workspaceId: run.workspaceId, runId: run.id, state: QuestionState.Open },
    select: { id: true, requestId: true },
  });
  if (open.length === 0) return;
  await tx.cloudAgentRunQuestion.updateMany({
    where: { id: { in: open.map((question) => question.id) } },
    data: { state: QuestionState.Cancelled },
  });
  await appendRunEvents(
    tx,
    { workspaceId: run.workspaceId, runId: run.id },
    open.map((question) => ({
      type: ServerEventType.QuestionResolved,
      payload: { requestId: question.requestId, state: QuestionState.Cancelled },
    })),
    at,
  );
}

/** A turn still completing queues the next one from the stored decision instead. */
export async function queueTurn(
  tx: Tx,
  run: CloudAgentRun,
  kind: string,
  inputText: string | null,
  at: Date,
): Promise<string | null> {
  const pending = await tx.cloudAgentRunTurn.count({
    where: { runId: run.id, state: { in: [TurnState.Queued, TurnState.Claimed] } },
  });
  if (pending > 0) return null;
  const last = await tx.cloudAgentRunTurn.aggregate({ where: { runId: run.id }, _max: { ordinal: true } });
  const turn = await tx.cloudAgentRunTurn.create({
    data: {
      workspaceId: run.workspaceId,
      runId: run.id,
      ordinal: (last._max.ordinal ?? 0) + 1,
      kind,
      inputText,
      createdAt: at,
    },
    select: { id: true },
  });
  return turn.id;
}
