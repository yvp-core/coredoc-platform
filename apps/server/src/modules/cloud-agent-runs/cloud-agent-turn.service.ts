import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  type AssignSubscriptionKeyRequest,
  type AssignSubscriptionKeyResponse,
  type AttachIssue,
  type AttachIssueResponse,
  chooseSubscriptionKey,
  type ClaimRequest,
  type CompleteTurn,
  type CompleteTurnResponse,
  type DocumentImage,
  documentImageType,
  type EventBatch,
  type EventBatchResponse,
  type HeartbeatResponse,
  keyBlockedUntil,
  type ProposeScope,
  type ProposeScopeResponse,
  type ReportQuestion,
  type ReportQuestionResponse,
  type RequestRepo,
  type RequestRepoResponse,
  type ReserveBranchResponse,
  type RunnerStartupProblem,
  RUNNER_PROTOCOL_VERSION,
  type RunnerVersions,
  RunnerVersionsSchema,
  type SetRunTitle,
  type SetRunTitleResponse,
  type SubmitResult,
  type SubmitResultResponse,
  ToolAccess,
  type TurnAssignment,
} from '@coredoc/core/agent-runner';
import { TokenPermission } from '../../auth/token-permissions.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { CloudAgentRun, Prisma } from '../../generated/prisma/client.js';
import { isUniqueViolation } from '../../libs/coerce.js';
import {
  CLOUD_AGENT_RUN_ARCHIVE_STORE,
  type CloudAgentRunArchiveStore,
  documentImageKey,
} from './cloud-agent-run-archive.store.js';
import { CloudAgentRunIssueReader, JiraReadFailure, type ResolvedIssue } from './cloud-agent-run-issue-reader.js';
import {
  answerForTurn,
  phaseQuestionsPolicy,
  recordQuestion,
  settleTurnQuestions,
} from './cloud-agent-run-questions.service.js';
import { CloudAgentRunDeliveryService } from './cloud-agent-run-delivery.service.js';
import { CloudAgentRunImplementService, RunCheckFailure } from './cloud-agent-run-implement.service.js';
import {
  CloudAgentRunRepositoryRequestService,
  openRepositoryRequest,
  repositoryDecisionForTurn,
} from './cloud-agent-run-repository-requests.service.js';
import { CloudAgentRunScopeService } from './cloud-agent-run-scope.service.js';
import {
  cloudAgentRunError,
  CloudAgentRunErrorCode,
  fromColumn,
  MAX_TURN_ATTEMPTS,
  QuestionsPolicy,
  RunEventCode,
  RunFailureCode,
  RunnerSeenAction,
  RunPhase,
  RunStatus,
  ScopeAcceptancePolicy,
  ServerEventType,
  TERMINAL_RUN_STATUSES,
  TurnOutcome,
  TurnState,
} from './run-states.js';
import {
  appendRunEvents,
  CLOUD_AGENT_RUNS_CLOCK,
  type Clock,
  lockCloudAgentRunCreation,
  systemClock,
  type Tx,
} from './run-store.js';
import {
  CLOUD_AGENT_RUN_REPORT_CAPS,
  chargeReport,
  DEFAULT_REPORT_CAPS,
  type Report,
  type ReportCaps,
} from './report-limits.js';
import { releaseScopeOf } from './release-scope.js';
import { checkRunOwnerAndConnectors } from './run-checks.js';
import { issueTitleColumn } from './run-queue.js';
import { failIfBudgetSpent, spendBudgetFailure } from './run-budget.js';
import { deleteTurnTokens, failRun, lockRun, queueTurn } from './run-transitions.js';
import {
  firstPhase,
  isFinalPhase,
  isGatedPhase,
  issueStatusFor,
  sessionIdOf,
  usesRepositories,
  workflowOf,
} from './run-workflow.js';
import { jiraOutcomeOf, queueStatusTransition, StatusEvent } from './jira-outcome.js';
import { lockRunnerKeys, recordRunnerSeen, startupProblemText } from './runner-seen.js';
import { keysInUse } from './subscription-key-use.js';
import {
  type FencedTurn,
  fenceLiveTurn,
  fenceTurn,
  leaseLost,
  type RunnerPrincipal,
  type TurnLease,
} from './turn-lease.js';

/** A claim's lease; the runner heartbeats every 20 s, so this tolerates several missed beats. */
export const LEASE_MS = 2 * 60_000;
const MCP_TOKEN_GRACE_MS = 15 * 60_000;
/** Claim attempts per request when a claimed turn's run fails its run-level re-check. */
const MAX_CLAIM_ATTEMPTS = 5;
/** Reference clones a turn may make with `read_repo`: more than the repositories a run may change, since checking who else uses a thing takes more reads than changing it. */
const MAX_REPOSITORY_READS = 20;
interface ClaimedRow {
  id: string;
  run_id: string;
  kind: string;
  ordinal: number;
  attempts: number;
  input_text: string | null;
  lease_token: string;
  lease_expires_at: Date;
}

interface ClaimedTurn {
  assignment: TurnAssignment;
  run: CloudAgentRun;
}

const CONTINUE_WHERE_YOU_STOPPED = 'Continue where you stopped.';

@Injectable()
export class CloudAgentTurnService {
  private readonly logger = new Logger(CloudAgentTurnService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jira: CloudAgentRunIssueReader,
    private readonly scope: CloudAgentRunScopeService,
    private readonly implement: CloudAgentRunImplementService,
    private readonly repositoryRequests: CloudAgentRunRepositoryRequestService,
    private readonly delivery: CloudAgentRunDeliveryService,
    @Inject(CLOUD_AGENT_RUN_ARCHIVE_STORE) private readonly archives: CloudAgentRunArchiveStore,
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
    @Optional() @Inject(CLOUD_AGENT_RUN_REPORT_CAPS) private readonly caps: ReportCaps = DEFAULT_REPORT_CAPS,
  ) {}

  /**
   * Oldest queued turn of a non-terminal run in the runner's workspace whose
   * workflow the runner advertises, or null. Before an agent turn is handed out its run is re-checked by reading
   * the PRD from Jira; a run that fails the re-check is failed, and the next
   * queued turn is tried instead.
   */
  async claim(runner: RunnerPrincipal, request: ClaimRequest): Promise<TurnAssignment | null> {
    await this.refuseIncompatible(runner, request);

    let assignment: TurnAssignment | null = null;
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS && !assignment; attempt += 1) {
      const claimed = await this.claimNext(runner, request);
      if (!claimed) break;
      if (claimed === 'refused') continue;
      assignment = await this.withRunChecks(claimed);
    }
    await recordRunnerSeen(
      this.prisma,
      runner,
      RunnerSeenAction.Claim,
      { ...request, refusedReason: null },
      this.now(),
    );
    return assignment;
  }

  /**
   * Turns this runner could claim now: a scaler starts one runner per queued turn. A token that
   * never claimed, or last reported before runners advertised workflows, counts every queued
   * turn: its runner has to start once to say what it runs.
   */
  async queuedTurns(runner: RunnerPrincipal): Promise<number> {
    const seen = await this.prisma.agentRunnerSeen.findUnique({
      where: { serviceTokenId: runner.tokenId },
      select: { versions: true },
    });
    const manifest = (seen?.versions as { manifest?: { workflows?: unknown } } | null | undefined)?.manifest;
    const workflows = Array.isArray(manifest?.workflows)
      ? RunnerVersionsSchema.safeParse(seen?.versions).data?.manifest?.workflows
      : undefined;
    return this.prisma.cloudAgentRunTurn.count({
      where: {
        workspaceId: runner.workspaceId,
        state: TurnState.Queued,
        run: {
          status: { notIn: [...TERMINAL_RUN_STATUSES] },
          ...(workflows
            ? {
                workflow: { in: workflows.map((workflow) => workflow.id) },
                // As in the claim: a run without an issue is for runners that know the workflow's input.
                OR: [
                  { jiraIssueId: { not: null } },
                  { workflow: { in: workflows.filter((workflow) => workflow.input).map((workflow) => workflow.id) } },
                ],
              }
            : {}),
        },
      },
    });
  }

  /**
   * A runner whose start-up check fails reports why instead of claiming;
   * settings show the reason until its next claim clears it. A report without a code is a runner
   * announcing itself: its versions and workflows are kept as a claim's are, and nothing is refused.
   */
  async recordStartupProblem(runner: RunnerPrincipal, report: RunnerStartupProblem): Promise<void> {
    await this.refuseIncompatible(runner, report);
    const { code } = report;
    await recordRunnerSeen(
      this.prisma,
      runner,
      RunnerSeenAction.StartupCheck,
      { ...report, refusedReason: code ? startupProblemText({ ...report, code }) : null },
      this.now(),
    );
  }

  private async refuseIncompatible(
    runner: RunnerPrincipal,
    request: { protocolVersion: number; versions: RunnerVersions },
  ): Promise<void> {
    if (request.protocolVersion === RUNNER_PROTOCOL_VERSION) return;
    const reason = `Protocol version ${request.protocolVersion} is not supported; this server supports ${RUNNER_PROTOCOL_VERSION}`;
    await recordRunnerSeen(
      this.prisma,
      runner,
      RunnerSeenAction.Claim,
      { ...request, refusedReason: reason },
      this.now(),
    );
    throw cloudAgentRunError(CloudAgentRunErrorCode.RunnerIncompatible, reason);
  }

  /** A run whose issue is unreadable or whose repository stopped resolving fails here, after the claim commits. */
  private async withRunChecks(claimed: ClaimedTurn): Promise<TurnAssignment | null> {
    const { assignment, run } = claimed;
    try {
      if (assignment.turn.kind === RunPhase.Delivery)
        return { ...assignment, ...(await this.delivery.assignment(run)) };
      await checkRunOwnerAndConnectors(this.prisma, run);
      const withRepositories = usesRepositories(run);
      // A run without an input, started before its workflow gave up the PRD, keeps working from the PRD.
      const takesPrd = assignment.workflow.prd !== false || assignment.run.input === null;
      // The PRD is read fresh every turn: the final phase checks its acceptance criteria against it.
      const [repositories, prd, eligible] = await Promise.all([
        withRepositories ? this.implement.repositoriesFor(run, assignment.turn.kind) : [],
        // A run started from an input has no issue, so no PRD, until its first phase attaches one.
        // A turn that takes no PRD still has its issue read, for the checks and the key, without its children's text.
        run.jiraIssueId === null
          ? null
          : this.jira.readPrd(run.workspaceId, run.jiraIssueId, takesPrd ? {} : { children: false }),
        withRepositories ? this.scope.eligibleRepositories(run.workspaceId) : null,
      ]);
      if (prd && prd.epicKey !== run.epicKey) {
        await this.prisma.cloudAgentRun.updateMany({
          where: { id: run.id, workspaceId: run.workspaceId },
          data: { epicKey: prd.epicKey },
        });
        run.epicKey = prd.epicKey;
      }
      const prdDocument = prd && takesPrd ? { markdown: prd.markdown } : null;
      const readable = [...(eligible?.resolved ?? [])]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, { cloneUrl }]) => ({ key, cloneUrl }));
      const acceptedSpec = await this.implement.acceptedSpec(run);
      const changeDocuments = await this.scope.earlierChangeDocuments(run);
      if (isFinalPhase(run, assignment.turn.kind)) {
        return {
          ...assignment,
          changeDocuments,
          prd: prdDocument,
          repositories,
          acceptedSpec,
          // For read_repo only: the final phase never lists base-branch candidates.
          branchScan: withRepositories
            ? { epicKey: null, repositories: readable, maxReads: MAX_REPOSITORY_READS, siblings: [] }
            : null,
        };
      }
      if (prd && prd.issueKey !== assignment.run.issueKey) {
        // The key changes when an issue moves between projects; the id is the identity.
        await this.prisma.cloudAgentRun.updateMany({
          where: { id: assignment.run.id, workspaceId: run.workspaceId },
          data: { issueKey: prd.issueKey },
        });
      }
      return {
        ...assignment,
        run: { ...assignment.run, issueKey: prd?.issueKey ?? assignment.run.issueKey },
        prd: prdDocument,
        repositories,
        // What an earlier phase's reviewer accepted; null in a workflow's first phase.
        acceptedSpec,
        changeDocuments,
        branchScan: withRepositories
          ? {
              epicKey: prd?.epicKey ?? null,
              repositories: readable,
              maxReads: MAX_REPOSITORY_READS,
              siblings: await this.scope.siblingBranches(run),
            }
          : null,
      };
    } catch (error) {
      if (!(error instanceof JiraReadFailure) && !(error instanceof RunCheckFailure)) throw error;
      await this.prisma.$transaction(async (tx) => {
        const locked = await lockRun(tx, run.workspaceId, assignment.run.id);
        if (locked) {
          await failRun(tx, locked, error.code, error instanceof RunCheckFailure ? error.message : null, this.now());
        }
      });
      return null;
    }
  }

  /** The next claimable turn; `refused` when its run failed a check under the claim and another may be tried. */
  private async claimNext(runner: RunnerPrincipal, request: ClaimRequest): Promise<ClaimedTurn | 'refused' | null> {
    const at = this.now();
    const advertised = request.versions.manifest?.workflows ?? [];
    const workflows = advertised.map((workflow) => workflow.id);
    // A runner from before inputs would start a run that has no issue as if it had one.
    const withInput = advertised.filter((workflow) => workflow.input).map((workflow) => workflow.id);
    // A runner from before a field type cannot read an assignment whose workflow has such a field, and
    // its manifest cannot declare one: `url` and `text` came with inputs, any other type it has to advertise.
    const fieldTypes = [
      ...new Set(['url', 'text', ...advertised.flatMap(({ input }) => input?.fields.map(({ type }) => type) ?? [])]),
    ];
    return this.prisma.$transaction(async (tx) => {
      // One statement: a skip-locked pick plus the lease, so two runners never
      // claim the same turn and neither waits on the other's row.
      const rows = await tx.$queryRaw<ClaimedRow[]>`
        WITH next AS (
          SELECT t.id
          FROM cloud_agent_run_turns t
          JOIN cloud_agent_runs r ON r.id = t.run_id
          WHERE t.workspace_id = ${runner.workspaceId}::uuid
            AND t.state = ${TurnState.Queued}
            AND r.status <> ALL(${[...TERMINAL_RUN_STATUSES, RunStatus.Queued]}::text[])
            AND r.workflow = ANY(${workflows}::text[])
            AND (r.jira_issue_id IS NOT NULL OR r.workflow = ANY(${withInput}::text[]))
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(r.workflow_shape->'input'->'fields') AS field
              WHERE field->>'type' <> ALL(${fieldTypes}::text[])
            )
          ORDER BY t.created_at, t.id
          LIMIT 1
          FOR UPDATE OF t SKIP LOCKED
        )
        UPDATE cloud_agent_run_turns t
        SET state = ${TurnState.Claimed},
            attempts = t.attempts + 1,
            lease_token = gen_random_uuid(),
            lease_expires_at = ${new Date(at.getTime() + LEASE_MS)},
            claimed_by_token_id = ${runner.tokenId}::uuid,
            claimed_at = ${at},
            subscription_key = NULL,
            runner_versions = ${JSON.stringify(request.versions)}::jsonb
        FROM next
        WHERE t.id = next.id
        RETURNING t.id, t.run_id, t.kind, t.ordinal, t.attempts, t.input_text, t.lease_token::text AS lease_token,
                  t.lease_expires_at`;
      const claimed = rows[0];
      if (!claimed) return null;

      const run = (await lockRun(tx, runner.workspaceId, claimed.run_id))!;
      // No agent session starts without spend left to bound it.
      const overBudget = claimed.kind === RunPhase.Delivery ? null : spendBudgetFailure(run);
      if (overBudget) {
        await failRun(tx, run, RunFailureCode.BudgetExhausted, overBudget, at);
        return 'refused' as const;
      }
      const mcpToken =
        claimed.kind === RunPhase.Delivery ? null : await this.mintMcpToken(tx, run, claimed.id, claimed.kind, at);
      // The pinned SDK reports a resumed session's cost cumulatively; the
      // runner subtracts what this phase's session already reported.
      const prior = await tx.cloudAgentRunTurn.aggregate({
        where: { runId: run.id, kind: claimed.kind, state: TurnState.Completed },
        _sum: { spendUsd: true },
      });
      await appendRunEvents(
        tx,
        { workspaceId: runner.workspaceId, runId: run.id, turnId: claimed.id },
        [
          {
            type: ServerEventType.TurnStarted,
            payload: { kind: claimed.kind, attempt: claimed.attempts, versions: request.versions },
          },
        ],
        at,
      );
      const assignment: TurnAssignment = {
        turn: {
          id: claimed.id,
          kind: claimed.kind,
          ordinal: claimed.ordinal,
          attempt: claimed.attempts,
          inputText: claimed.input_text,
        },
        lease: { token: claimed.lease_token, expiresAt: claimed.lease_expires_at.toISOString() },
        run: {
          id: run.id,
          issueKey: run.issueKey,
          input: run.input as Record<string, string> | null,
          questionsPolicy: phaseQuestionsPolicy(run, claimed.kind),
          scopeAcceptancePolicy: fromColumn(ScopeAcceptancePolicy, run.scopeAcceptancePolicy),
          model: run.model,
          notes: run.notes,
          releaseScope: releaseScopeOf(run),
          // A delivery turn runs no session; the field is required, so it carries the first phase's.
          sessionId: (sessionIdOf(run, claimed.kind) ?? sessionIdOf(run, firstPhase(workflowOf(run))))!,
          remainingSpendUsd: Math.max(0, run.maxSpendUsd - run.spendUsd),
          priorSessionSpendUsd: prior._sum.spendUsd ?? 0,
          maxTurnDurationSeconds: run.maxTurnDurationSeconds,
          seeds: run.seeds,
          branch: run.branch,
        },
        workflow: workflowOf(run),
        prd: null,
        // Repositories and the accepted spec are resolved after the claim commits (withRunChecks).
        acceptedSpec: null,
        changeDocuments: null,
        repositories: [],
        branchScan: null,
        delivery: null,
        mcp: mcpToken ? { token: mcpToken, path: `/api/v1/workspaces/${run.workspaceId}/mcp` } : null,
        hasStateArchive: run.stateArchiveKey !== null,
        answer: await answerForTurn(tx, run.workspaceId, claimed.id),
        repositoryDecision: await repositoryDecisionForTurn(tx, run.workspaceId, claimed.id),
      };
      return { assignment, run };
    });
  }

  /**
   * The turn's MCP-only credential, acting as the run owner: intent read in
   * a phase that ends with a proposal (proposing intent could overwrite the PRD tooling's
   * candidates), read and propose in the final phase; a workflow that grants `intent: write` is
   * that PRD tooling and proposes in every phase. No phase accepts, rejects or supersedes intent. Google and Jira-write permissions only as the
   * run's workflow grants them: Google in every phase, Jira write in the final one. Hash-only; returned once.
   */
  private async mintMcpToken(tx: Tx, run: CloudAgentRun, turnId: string, kind: string, at: Date): Promise<string> {
    // A re-claimed turn replaces the token its lost attempt held.
    await deleteTurnTokens(tx, [turnId]);
    const { tools, issue } = workflowOf(run);
    const final = isFinalPhase(run, kind);
    // Intent is sourced at a ticket: a workflow that needs no issue proposes none, also once it attached one.
    const proposes = issue !== false && (final || tools.intent.includes(ToolAccess.Write));
    const plaintext = `cdt_${randomBytes(32).toString('hex')}`;
    await tx.serviceToken.create({
      data: {
        workspaceId: run.workspaceId,
        name: `agent-turn:${turnId}`,
        tokenHash: createHash('sha256').update(plaintext).digest('hex'),
        tokenPrefix: plaintext.slice(0, 12),
        tokenEncrypted: null,
        // The run checks an active Jira connector before every agent turn.
        permissions: [
          TokenPermission.IntentRead,
          TokenPermission.JiraRead,
          ...(proposes ? [TokenPermission.IntentPropose] : []),
          ...(final && tools.jira.includes(ToolAccess.Write) ? [TokenPermission.JiraWrite] : []),
          ...(tools.google.includes(ToolAccess.Read) ? [TokenPermission.GoogleRead] : []),
          ...(tools.google.includes(ToolAccess.Write) ? [TokenPermission.GoogleWrite] : []),
        ],
        expiresAt: new Date(at.getTime() + run.maxTurnDurationSeconds * 1000 + MCP_TOKEN_GRACE_MS),
        createdBy: run.runOwnerId,
        owningTurnId: turnId,
      },
    });
    return plaintext;
  }

  async heartbeat(lease: TurnLease, versions: RunnerVersions): Promise<HeartbeatResponse> {
    const result = await this.prisma.$transaction(async (tx) => {
      const { turn, standing } = await fenceTurn(tx, lease, this.now());
      if (standing !== 'live') {
        return { stop: true, leaseExpiresAt: (turn.lease_expires_at ?? this.now()).toISOString() };
      }
      const expiresAt = new Date(this.now().getTime() + LEASE_MS);
      await tx.cloudAgentRunTurn.update({ where: { id: turn.id }, data: { leaseExpiresAt: expiresAt } });
      return { stop: false, leaseExpiresAt: expiresAt.toISOString() };
    });
    if (!result.stop)
      await recordRunnerSeen(
        this.prisma,
        lease.runner,
        RunnerSeenAction.Heartbeat,
        { protocolVersion: null, versions, refusedReason: null },
        this.now(),
      );
    return result;
  }

  /**
   * The key the turn's next session runs on. The token's lock makes two runners that ask at once
   * choose one after the other, so the second sees the first one's key in use.
   */
  async assignSubscriptionKey(
    lease: TurnLease,
    { model, keys: reported }: AssignSubscriptionKeyRequest,
  ): Promise<AssignSubscriptionKeyResponse> {
    const at = this.now();
    return this.prisma.$transaction(async (tx) => {
      const turn = await fenceLiveTurn(tx, lease, at);
      const { tokenId } = lease.runner;
      const { versions, keys } = await lockRunnerKeys(tx, tokenId, reported, at);
      if (versions) {
        await tx.agentRunnerSeen.update({
          where: { serviceTokenId: tokenId },
          data: { versions: { ...versions, subscriptionKeys: keys } as Prisma.InputJsonObject },
        });
      }
      // A key the asking runner was just refused is never handed back, whatever another clock says of it.
      const refused = new Set(
        reported.filter((key) => keyBlockedUntil(key, model, at) !== null).map((key) => key.label),
      );
      const inUse = (await keysInUse(tx, [tokenId], at, turn.id)).get(tokenId);
      const chosen = chooseSubscriptionKey(
        keys.filter((key) => !refused.has(key.label)),
        { model, inUse, at },
      );
      const label = chosen?.label ?? null;
      await tx.cloudAgentRunTurn.update({ where: { id: turn.id }, data: { subscriptionKey: label } });
      return {
        label,
        keys: keys.map(({ limitSeenAt, ...key }) => ({
          ...key,
          exhaustedSince: key.exhaustedUntil ? (limitSeenAt ?? null) : null,
        })),
      };
    });
  }

  async recordEvents(lease: TurnLease, batch: EventBatch): Promise<EventBatchResponse> {
    return this.prisma.$transaction(async (tx) => {
      const { turn, stopped } = await this.fenceOpen(tx, lease);
      const eventBytes = batch.events.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0);
      const report = { events: batch.events.length, eventBytes };
      if (await chargeReport(tx, turn, report, this.caps, this.now())) return { seqs: [], stop: true };
      // Events are the turn's own facts, so a stopped turn still records them.
      const seqs = await appendRunEvents(
        tx,
        { workspaceId: lease.runner.workspaceId, runId: turn.run_id, turnId: turn.id },
        batch.events.map(({ type, ...payload }) => ({ type, payload })),
        this.now(),
      );
      return { seqs, stop: stopped };
    });
  }

  /** A valid proposal becomes this turn's draft, published only when the turn completes. */
  async proposeScope(lease: TurnLease, proposal: ProposeScope): Promise<ProposeScopeResponse> {
    const { eligibility, resolved } = await this.scope.eligibleRepositories(lease.runner.workspaceId);
    // GitHub is asked only for a proposing turn that names a base; toolCall refuses every other case anyway.
    const turn = proposal.repositories.some((repository) => repository.baseBranch)
      ? await this.prisma.cloudAgentRunTurn.findFirst({
          where: { id: lease.turnId, workspaceId: lease.runner.workspaceId },
          select: { kind: true, run: { select: { workflowShape: true } } },
        })
      : null;
    const baseErrors = [
      ...(turn && isGatedPhase(turn.run, turn.kind) ? await this.scope.baseBranchErrors(proposal, resolved) : []),
      ...(proposal.stories.length ? await this.storiesOutsideEpic(lease, proposal) : []),
    ];
    return this.toolCall<ProposeScopeResponse>(
      lease,
      {
        when: 'gated',
        needsIssue: true,
        wrongPhase: 'propose_scope is available only in a phase that ends with a proposal.',
        charge: { report: { proposals: 1 }, overCap: 'This turn sent too many proposals; the run has ended.' },
      },
      (error, stop) => ({ accepted: false, errors: [error], stop }),
      async (tx, turn) => {
        // The fenced turn's own run, in the runner's workspace: a draft is never written for another run.
        const run = await tx.cloudAgentRun.findFirstOrThrow({
          where: { id: turn.run_id, workspaceId: lease.runner.workspaceId },
        });
        const errors = [
          ...this.scope.validate(proposal, {
            eligibility,
            seeds: run.seeds,
            maxRepositories: run.maxRepositories,
            branch: run.branch,
            usesRepositories: usesRepositories(run),
            intentWrite: workflowOf(run).tools.intent.includes(ToolAccess.Write),
            issueKey: run.issueKey,
            epicKey: run.epicKey,
          }),
          ...baseErrors,
        ];
        if (errors.length) return { accepted: false, errors, stop: false };
        const intent = await this.scope.intentReviewSubjects(tx, run.workspaceId, proposal);
        const intentErrors = [
          ...intent.errors,
          ...(await this.scope.intentDeliveryErrors(tx, run.workspaceId, proposal)),
        ];
        if (intentErrors.length) return { accepted: false, errors: intentErrors, stop: false };
        const version = await this.scope.saveDraft(tx, run, turn.id, proposal, this.now(), intent.subjects);
        return { accepted: true, version, stop: false };
      },
    );
  }

  /** Jira is asked only for a proposal that lists stories: each must be a child of the run's issue. */
  private async storiesOutsideEpic(lease: TurnLease, proposal: ProposeScope): Promise<string[]> {
    const turn = await this.prisma.cloudAgentRunTurn.findFirst({
      where: { id: lease.turnId, workspaceId: lease.runner.workspaceId },
      select: { run: { select: { jiraIssueId: true } } },
    });
    if (!turn?.run.jiraIssueId) return [];
    try {
      const { childKeys } = await this.jira.readPrd(lease.runner.workspaceId, turn.run.jiraIssueId, {
        children: false,
      });
      return proposal.stories
        .filter(({ key }) => !childKeys.includes(key))
        .map(({ key }) => `stories: ${key} is not a story of this epic.`);
    } catch (error) {
      if (!(error instanceof JiraReadFailure)) throw error;
      return ['Jira could not confirm the stories of this epic; propose again.'];
    }
  }

  async submitResult(lease: TurnLease, result: SubmitResult): Promise<SubmitResultResponse> {
    const imageErrors = await this.imageErrors(lease, result.documentImages ?? []);
    if (imageErrors.length) return { accepted: false, errors: imageErrors, stop: false };
    return this.toolCall<SubmitResultResponse>(
      lease,
      { when: 'final', needsIssue: true, wrongPhase: 'submit_result is available only in the final phase.' },
      (error, stop) => ({ accepted: false, errors: [error], stop }),
      async (tx, turn) => {
        const run = await tx.cloudAgentRun.findFirstOrThrow({
          where: { id: turn.run_id, workspaceId: lease.runner.workspaceId },
        });
        const errors = this.implement.validateResult(run, result);
        if (errors.length) return { accepted: false, errors, stop: false };
        await this.implement.saveResult(tx, turn.id, result);
        return { accepted: true, stop: false };
      },
    );
  }

  /**
   * The runner's list is not taken on trust: each image must be held for the turn's run with that
   * hash, type and size. Read outside the transaction; an image is never replaced once stored.
   */
  private async imageErrors(lease: TurnLease, images: DocumentImage[]): Promise<string[]> {
    if (images.length === 0) return [];
    const turn = await this.prisma.cloudAgentRunTurn.findFirst({
      where: { id: lease.turnId, workspaceId: lease.runner.workspaceId },
      select: { runId: true },
    });
    // No such turn: the fence of the call that follows answers.
    if (!turn) return [];
    const errors: string[] = [];
    for (const image of images) {
      const body = await this.archives.get(documentImageKey(lease.runner.workspaceId, turn.runId, image.sha256));
      if (!body || body.length !== image.bytes || documentImageType(body) !== image.contentType) {
        errors.push(`Image ${image.path} was not uploaded for this run with that hash, type and size.`);
      }
    }
    return errors;
  }

  /** Under automatic acceptance the repository is added and the turn continues; under required, the turn ends. */
  async requestRepo(lease: TurnLease, request: RequestRepo): Promise<RequestRepoResponse> {
    const eligibility = await this.scope.eligibility(lease.runner.workspaceId);
    return this.toolCall<RequestRepoResponse>(
      lease,
      { when: 'final', wrongPhase: 'request_repo is available only in the final phase.' },
      (error, stop) => ({ state: 'rejected', errors: [error], stop }),
      async (tx, turn) => {
        const run = (await lockRun(tx, lease.runner.workspaceId, turn.run_id))!;
        return this.repositoryRequests.request(tx, run, turn.id, request, eligibility, this.now());
      },
    );
  }

  /**
   * The issue the first phase of a run started from an input found or created. From here the run is
   * a run of that issue, and its newest; the branch stays as it is.
   */
  async attachIssue(lease: TurnLease, request: AttachIssue): Promise<AttachIssueResponse> {
    const { workspaceId } = lease.runner;
    const rejected = (error: string, stop = false): AttachIssueResponse => ({ accepted: false, errors: [error], stop });
    const attaching = async (
      tx: Tx,
    ): Promise<{ refusal: AttachIssueResponse } | { turn: FencedTurn; run: CloudAgentRun }> => {
      const { turn, stopped } = await this.fenceOpen(tx, lease);
      if (stopped) return { refusal: rejected('The run has ended; stop.', true) };
      const run = (await lockRun(tx, workspaceId, turn.run_id))!;
      if (!startsFromInput(run, turn.kind)) return { refusal: rejected(notFromInput('attach_issue')) };
      return { turn, run };
    };
    // Checked once before Jira is asked anything: a turn that may not attach reads no issue.
    const allowed = await this.prisma.$transaction(attaching);
    if ('refusal' in allowed) return allowed.refusal;
    let issue: ResolvedIssue;
    try {
      issue = await this.jira.resolveIssue(workspaceId, request.issueKey);
    } catch (error) {
      if (!(error instanceof JiraReadFailure)) throw error;
      return rejected(error.message);
    }
    const taken = `${issue.issueKey} already has an active agent run`;
    try {
      return await this.prisma.$transaction(async (tx) => {
        // As a start does: one open run per change is decided under the workspace's creation lock.
        await lockCloudAgentRunCreation(tx, workspaceId);
        const fenced = await attaching(tx);
        if ('refusal' in fenced) return fenced.refusal;
        const { turn, run } = fenced;
        if (run.jiraIssueId === issue.issueId) return { accepted: true, issueKey: issue.issueKey, stop: false };
        if (run.jiraIssueId !== null) {
          return rejected(`This run is attached to ${run.issueKey}; an attached issue cannot be changed`);
        }
        const ofIssue = await tx.cloudAgentRun.findFirst({
          where: { workspaceId, jiraIssueId: issue.issueId },
          select: { changeId: true },
        });
        // The runs of the change this run ends up in: the issue's, or its own.
        const others = { workspaceId, changeId: ofIssue?.changeId ?? run.changeId, id: { not: run.id } };
        const open = await tx.cloudAgentRun.findFirst({
          where: { ...others, status: { notIn: [...TERMINAL_RUN_STATUSES] } },
          select: { id: true },
        });
        if (open) return rejected(taken);
        if (ofIssue) {
          // The whole change moves, so a re-run stays with its original and the issue keeps one change.
          // A raw update: `@updatedAt` would move the time the consultant page shows as a run's last change.
          await tx.$executeRaw`
            UPDATE cloud_agent_runs SET change_id = ${ofIssue.changeId}::uuid
            WHERE workspace_id = ${workspaceId}::uuid AND change_id = ${run.changeId}::uuid`;
        }
        const at = this.now();
        const settings = await tx.agentRunSettings.findUnique({ where: { workspaceId } });
        await tx.cloudAgentRun.update({
          where: { id: run.id },
          data: {
            jiraIssueId: issue.issueId,
            issueKey: issue.issueKey,
            issueTitle: issueTitleColumn(issue.title),
            jiraConnectorId: issue.jiraConnectorId,
            // The change's other runs are superseded by this one, as by a run started from the issue.
            runOrdinal: (await tx.cloudAgentRun.count({ where: others })) + 1,
            // Promotion queued nothing for a run without an issue.
            jiraOutcome: queueStatusTransition(
              jiraOutcomeOf(run),
              StatusEvent.Started,
              issueStatusFor(settings, run.workflow, settings?.startedStatus),
              at,
            ) as unknown as Prisma.InputJsonObject,
          },
        });
        await appendRunEvents(
          tx,
          { workspaceId, runId: run.id, turnId: turn.id },
          [
            {
              type: ServerEventType.RunEvent,
              payload: {
                code: RunEventCode.IssueAttached,
                text: `Attached Jira issue ${issue.issueKey}`,
                issueKey: issue.issueKey,
              },
            },
          ],
          at,
        );
        return { accepted: true, issueKey: issue.issueKey, stop: false };
      });
    } catch (error) {
      // The partial unique index backs the locked check up.
      if (isUniqueViolation(error)) return rejected(taken);
      throw error;
    }
  }

  /** Names a run nobody named: a title a person gave, at the start or since, is kept. */
  async setRunTitle(lease: TurnLease, { title }: SetRunTitle): Promise<SetRunTitleResponse> {
    const { workspaceId } = lease.runner;
    return this.prisma.$transaction(async (tx) => {
      const { turn, stopped } = await this.fenceOpen(tx, lease);
      if (stopped) return { accepted: false, errors: ['The run has ended; stop.'], stop: true };
      const run = (await lockRun(tx, workspaceId, turn.run_id))!;
      if (!startsFromInput(run, turn.kind)) {
        return { accepted: false, errors: [notFromInput('set_run_title')], stop: false };
      }
      if (run.displayTitle !== null) return { accepted: true, title: run.displayTitle, stop: false };
      // A raw update, as a person's rename is: `@updatedAt` would move the run's last change.
      await tx.$executeRaw`
        UPDATE cloud_agent_runs SET display_title = ${title}
        WHERE id = ${run.id}::uuid AND workspace_id = ${workspaceId}::uuid`;
      return { accepted: true, title, stop: false };
    });
  }

  /**
   * Before the runner's first push of the run branch to a repository: records
   * that this run created it there, so a retried attempt that finds the
   * branch on the remote continues on it.
   */
  async reserveBranch(lease: TurnLease, repository: string): Promise<ReserveBranchResponse> {
    return this.prisma.$transaction(async (tx) => {
      const turn = await fenceLiveTurn(tx, lease, this.now());
      const run = (await lockRun(tx, lease.runner.workspaceId, turn.run_id))!;
      if (!isFinalPhase(run, turn.kind) || !usesRepositories(run)) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.RunStateConflict,
          'Run branches are reserved only in the final phase of a workflow with repositories',
          HttpStatus.CONFLICT,
        );
      }
      await this.implement.reserveBranch(tx, run, repository);
      return { reserved: true, branch: run.branch };
    });
  }

  /**
   * An AskUserQuestion call from the live turn: answered at once under the
   * assume policy, parked for a person under pause (the run moves to
   * `awaiting_answer` and the runner ends the session).
   */
  async reportQuestion(lease: TurnLease, report: ReportQuestion): Promise<ReportQuestionResponse> {
    return this.toolCall<ReportQuestionResponse>(
      lease,
      {
        when: 'agent',
        wrongPhase: 'Questions are asked only in an agent phase.',
        charge: { report: { questions: 1 }, overCap: 'This turn asked too many questions; the run has ended.' },
      },
      (reason, stop) => ({ state: 'refused', reason, stop }),
      async (tx, turn) => {
        const run = (await lockRun(tx, lease.runner.workspaceId, turn.run_id))!;
        const at = this.now();
        const answer = await recordQuestion(tx, run, turn.id, report, at);
        // Only the last phase's turn: a gated phase's turn publishes its draft as a proposal when it ends.
        if (answer.state === 'open' && report.documentMarkdown && isFinalPhase(run, turn.kind)) {
          await this.scope.saveQuestionDocument(tx, run, turn.id, report.documentMarkdown, at);
        }
        return answer;
      },
    );
  }

  /**
   * An agent tool call made during the turn: refused when the run has ended,
   * outside the tool's phases, or over the turn's report caps. `gated` is a phase that
   * ends with a proposal, `final` the one that ends with the result, `agent` either. `needsIssue`
   * refuses a phase's outcome while a run started from an input has no issue attached, unless its
   * workflow needs none.
   */
  private toolCall<T>(
    lease: TurnLease,
    rules: {
      when: 'gated' | 'final' | 'agent';
      wrongPhase: string;
      needsIssue?: boolean;
      charge?: { report: Report; overCap: string };
    },
    refuse: (message: string, stop: boolean) => T,
    call: (tx: Tx, turn: FencedTurn) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      const { turn, stopped } = await this.fenceOpen(tx, lease);
      if (stopped) return refuse('The run has ended; stop.', true);
      const run = await tx.cloudAgentRun.findUniqueOrThrow({
        where: { id: turn.run_id },
        select: { workflowShape: true, jiraIssueId: true },
      });
      const final = isFinalPhase(run, turn.kind);
      const gated = isGatedPhase(run, turn.kind);
      const inPhase = rules.when === 'gated' ? gated : rules.when === 'final' ? final : gated || final;
      if (!inPhase) return refuse(rules.wrongPhase, false);
      if (rules.needsIssue && run.jiraIssueId === null && workflowOf(run).issue !== false) {
        return refuse('This run has no issue yet. Attach the issue with attach_issue first, then call again.', false);
      }
      if (rules.charge && (await chargeReport(tx, turn, rules.charge.report, this.caps, this.now()))) {
        return refuse(rules.charge.overCap, true);
      }
      return call(tx, turn);
    });
  }

  /** A repeated completion is a no-op; a stopped turn records its facts without advancing the run. */
  async complete(lease: TurnLease, request: CompleteTurn): Promise<CompleteTurnResponse> {
    const eligibility = await this.scope.eligibility(lease.runner.workspaceId);
    // Delivery turns: reported pull requests are read back from GitHub before the transaction.
    const delivered = await this.delivery.verify(lease.runner.workspaceId, lease.turnId, request.deliveries);
    const replacedArchive = await this.prisma.$transaction(async (tx) => {
      const { turn, standing } = await fenceTurn(tx, lease, this.now());
      if (standing === 'completed') return null;

      const at = this.now();
      const spend = request.spend;
      const row = await tx.cloudAgentRunTurn.findUniqueOrThrow({ where: { id: turn.id } });
      const run = (await lockRun(tx, lease.runner.workspaceId, turn.run_id))!;
      const live = standing === 'live';
      // Untrusted: refused before anything is written, so the runner can correct and complete again.
      const final = isFinalPhase(run, turn.kind);
      if (final) this.implement.validateReports(run, request.repositories);

      // The model was unavailable: like a lost lease, the turn goes back to the queue unless this was its last attempt.
      const requeue = live && request.outcome.kind === 'transient' && row.attempts < MAX_TURN_ATTEMPTS;

      let outcome: TurnOutcome | RunFailureCode = TurnOutcome.NoOutcome;
      if (request.outcome.kind === 'failed') outcome = request.outcome.code;
      if (request.outcome.kind === 'transient') {
        outcome = requeue ? TurnOutcome.ModelUnavailable : RunFailureCode.AgentError;
      }

      // The turn is completed before any next turn is queued (one pending turn per run).
      await tx.cloudAgentRunTurn.update({
        where: { id: turn.id },
        data: requeue
          ? // A new lease token, so the attempt's runner gets LEASE_LOST. Its spend is charged to the run
            // below; the turn records the spend of the attempt that completes it, which is what the
            // session's cumulative total builds on (this attempt's session state is not kept).
            {
              state: TurnState.Queued,
              leaseToken: randomUUID(),
              leaseExpiresAt: null,
              stateArchiveKey: null,
              runnerVersions: request.versions as Prisma.InputJsonObject,
            }
          : {
              // A stopped (abandoned) turn keeps its state; it only gains its facts.
              ...(live ? { state: TurnState.Completed } : {}),
              spendUsd: spend?.costUsd ?? null,
              runnerVersions: request.versions as Prisma.InputJsonObject,
              completedAt: at,
            },
      });
      await deleteTurnTokens(tx, [turn.id]);
      const adoptArchive = live && !requeue && row.stateArchiveKey !== null;
      const charged = await tx.cloudAgentRun.update({
        where: { id: run.id },
        data: {
          ...(spend
            ? { spendUsd: { increment: spend.costUsd }, agentTurns: { increment: spend.sdkTurns ?? 0 } }
            : turn.kind === RunPhase.Delivery
              ? {}
              : { unknownSpendTurns: { increment: 1 } }),
          ...(adoptArchive ? { stateArchiveKey: row.stateArchiveKey } : {}),
          lastTurnEndedAt: at,
        },
      });
      // Pushes are facts of the turn: recorded even when it failed or was stopped.
      // So are verified pull requests, including those a cancelled delivery already opened.
      const updated = final
        ? await this.implement.recordReports(tx, charged, turn.id, request.repositories, at)
        : turn.kind === RunPhase.Delivery
          ? await this.delivery.record(tx, charged, turn.id, delivered, at)
          : charged;

      if (live && request.outcome.kind === 'failed') {
        await failRun(tx, updated, request.outcome.code, request.outcome.reason || null, at);
      } else if (live && request.outcome.kind === 'transient') {
        if (!requeue) await failRun(tx, updated, RunFailureCode.AgentError, request.outcome.reason || null, at);
      } else if (live && turn.kind !== RunPhase.Delivery) {
        outcome = await this.advanceAfterAgentTurn(tx, updated, turn.kind, turn.id, request, eligibility, at);
        await failIfBudgetSpent(tx, await tx.cloudAgentRun.findUniqueOrThrow({ where: { id: run.id } }), at);
      } else if (live && turn.kind === RunPhase.Delivery) {
        // No agent ran, so no spend check: delivery is exempt.
        outcome = await this.delivery.settle(tx, updated, delivered, at);
      }

      // A re-queued turn has no outcome yet; the event records this attempt's.
      if (!requeue) await tx.cloudAgentRunTurn.update({ where: { id: turn.id }, data: { outcome } });
      await appendRunEvents(
        tx,
        { workspaceId: lease.runner.workspaceId, runId: run.id, turnId: turn.id },
        [{ type: ServerEventType.TurnEnded, payload: { outcome, spendUsd: spend?.costUsd ?? null } }],
        at,
      );
      // The run never adopts a re-queued attempt's archive; the next attempt starts from the previous one.
      if (requeue) return row.stateArchiveKey;
      return adoptArchive && run.stateArchiveKey && run.stateArchiveKey !== row.stateArchiveKey
        ? run.stateArchiveKey
        : null;
    });
    // The previous archive goes only after the run points at the new one.
    if (replacedArchive) {
      await this.archives.delete(replacedArchive).catch((error: unknown) => {
        this.logger.warn(
          `could not delete a replaced state archive: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    return { completed: true };
  }

  /**
   * What an agent turn that ended normally achieved: a parked question, a
   * published proposal, or nothing. An outcome-less turn is resumed once with
   * a nudge; the second in a row fails the run with the agent's last message.
   */
  private async advanceAfterAgentTurn(
    tx: Tx,
    run: CloudAgentRun,
    kind: string,
    turnId: string,
    request: CompleteTurn,
    eligibility: Map<string, string | null>,
    at: Date,
  ): Promise<TurnOutcome | RunFailureCode> {
    if (await settleTurnQuestions(tx, run, turnId, at)) return TurnOutcome.QuestionAsked;
    const gated = isGatedPhase(run, kind);
    if (gated && (await this.scope.publishDraft(tx, run, turnId, eligibility, at))) {
      return TurnOutcome.ScopeProposed;
    }
    if (!gated && (await openRepositoryRequest(tx, run, turnId, at))) {
      return TurnOutcome.RepositoryRequested;
    }
    if (!gated) {
      const settled = await this.implement.settleResult(tx, run, turnId, at);
      if (settled) return settled;
    }
    // A checkpoint continues the same session; it neither counts toward nor resets the nudge rule.
    if (request.outcome.kind === 'checkpoint') {
      await queueTurn(tx, run, kind, CONTINUE_WHERE_YOU_STOPPED, at);
      return TurnOutcome.Checkpoint;
    }
    const count = run.outcomeLessCount + 1;
    if (count >= MAX_OUTCOME_LESS_TURNS) {
      await failRun(tx, run, RunFailureCode.NoOutcome, request.lastMessage?.trim() || null, at);
    } else {
      const nudged = await tx.cloudAgentRun.update({ where: { id: run.id }, data: { outcomeLessCount: count } });
      await queueTurn(tx, nudged, kind, nudge(phaseQuestionsPolicy(run, kind), gated), at);
    }
    return TurnOutcome.NoOutcome;
  }

  /**
   * The fenced turn of a report made during the turn: a completed turn's lease
   * is lost; `stopped` means its run has ended and the runner should stop.
   */
  private async fenceOpen(tx: Tx, lease: TurnLease): Promise<{ turn: FencedTurn; stopped: boolean }> {
    const { turn, standing } = await fenceTurn(tx, lease, this.now());
    if (standing === 'completed') throw leaseLost();
    return { turn, stopped: standing === 'stopped' };
  }
}

const MAX_OUTCOME_LESS_TURNS = 2;

/** A run started from an input finds or creates its issue, and may name itself, in its first phase. */
function startsFromInput(run: CloudAgentRun, phase: string): boolean {
  return run.input !== null && phase === firstPhase(workflowOf(run));
}

function notFromInput(tool: string): string {
  return `${tool} is available only in the first phase of a run started from an input.`;
}

function nudge(questionsPolicy: string, gated: boolean): string {
  const tool = gated ? 'propose_scope' : 'submit_result';
  return questionsPolicy === QuestionsPolicy.Assume
    ? `Your last turn ended without an outcome. Finish on stated assumptions: call ${tool} and list every assumption you made in it.`
    : `Your last turn ended without an outcome. Finish with ${tool}, or ask a person through AskUserQuestion.`;
}
