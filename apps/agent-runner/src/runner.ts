/** One turn at a time per process; a stopped or lease-lost turn is not completed. */
import { setTimeout as delay } from 'node:timers/promises';
import {
  type AssignSubscriptionKeyRequest,
  type AssignSubscriptionKeyResponse,
  type AttachIssueRequest,
  type AttachIssueResponse,
  type DeliveryReport,
  type ProposeScopeRequest,
  type ProposeScopeResponse,
  type ReportQuestionRequest,
  type ReportQuestionResponse,
  type RepositoryReport,
  type RequestRepoRequest,
  type RequestRepoResponse,
  RUNNER_PROTOCOL_VERSION,
  type RunnerEvent,
  RunnerStartupProblemCode,
  type RunnerVersions,
  type SetRunTitleRequest,
  type SetRunTitleResponse,
  type SubscriptionKeyStatus,
  type SubmitResultRequest,
  type SubmitResultResponse,
  type TurnAssignment,
  TurnKind,
  type TurnOutcome,
} from '@coredoc/core/agent-runner';
import { secretMasker } from './mask-secrets.js';
import { LeaseLostError, type RunnerApiClient, type TurnRef } from './runner-api.js';

export interface TurnIO {
  /** The subscription key the next session should run on; null when the server does not assign keys. */
  assignSubscriptionKey(request: AssignSubscriptionKeyRequest): Promise<AssignSubscriptionKeyResponse | null>;
  emit(events: RunnerEvent[]): Promise<void>;
  /** Aborted when the server answers `stop` or the lease is lost: end the session at once. */
  signal: AbortSignal;
  /**
   * Aborted when the runner is shutting down: wind the session down and finish the turn as a
   * checkpoint (work pushed, state archived) within the shutdown grace. Before a session has
   * started, throw `TurnAbandoned` instead.
   */
  checkpoint: AbortSignal;
  proposeScope(proposal: ProposeScopeRequest): Promise<ProposeScopeResponse>;
  submitResult(result: SubmitResultRequest): Promise<SubmitResultResponse>;
  requestRepo(request: RequestRepoRequest): Promise<RequestRepoResponse>;
  attachIssue(request: AttachIssueRequest): Promise<AttachIssueResponse>;
  setRunTitle(request: SetRunTitleRequest): Promise<SetRunTitleResponse>;
  /** Called before the run branch's first push to a repository. */
  reserveBranch(repository: string): Promise<void>;
  reportQuestion(question: ReportQuestionRequest): Promise<ReportQuestionResponse>;
  /** Call only when the assignment says one exists. */
  downloadArchive(): Promise<Buffer>;
  uploadArchive(archive: Buffer): Promise<void>;
  /** An image a result's document shows; false when the server keeps none. */
  uploadImage(sha256: string, image: Buffer): Promise<boolean>;
}

export interface TurnResult {
  spend: { costUsd: number; sdkTurns?: number } | null;
  /** Defaults to `ended`: the server judges the turn from what it reported. */
  outcome?: TurnOutcome;
  repositories?: RepositoryReport[];
  deliveries?: DeliveryReport[];
  /** The server keeps it as the reason when outcome-less turns fail the run. */
  lastMessage?: string | null;
}

export interface TurnExecutor {
  run(turn: TurnAssignment, io: TurnIO): Promise<TurnResult>;
}

export interface StartupProblem {
  code: RunnerStartupProblemCode;
  detail?: string;
}

export interface StartupReport {
  versions: RunnerVersions;
  problem: StartupProblem | null;
}

export type TurnEnd = 'idle' | 'completed' | 'stopped' | 'lease_lost' | 'shutdown';

export interface RunnerOptions {
  api: RunnerApiClient;
  executor: TurnExecutor;
  versions: RunnerVersions;
  /** A development runner's subscription keys as they stand now, sent with the versions. */
  subscriptionKeys?: () => SubscriptionKeyStatus[];
  /** Every 20 s by default, well inside the 2-minute lease. */
  heartbeatIntervalMs?: number;
  idlePollMs?: number;
  /** While it reports a problem the runner claims nothing and checks again after `startupRetryMs`. */
  startupCheck?: () => Promise<StartupReport>;
  startupRetryMs?: number;
  /** Masked, with the turn's MCP token, in everything a turn sends. */
  secrets?: string[];
  /** How long a turn may take to reach its checkpoint after a shutdown; the platform's stop timeout must exceed it. */
  shutdownGraceMs?: number;
  /**
   * One turn, then `start` returns: a scaler starts a fresh runner per queued turn. Without a turn
   * within `onceIdleExitMs` it returns too, so a runner started for a turn another runner took does
   * not hold its node.
   */
  once?: boolean;
  onceIdleExitMs?: number;
  log?: (message: string) => void;
}

const HEARTBEAT_INTERVAL_MS = 20_000;
const IDLE_POLL_MS = 5_000;
const ERROR_BACKOFF_MS = 30_000;
const STARTUP_RETRY_MS = 60_000;
const ONCE_IDLE_EXIT_MS = 5 * 60_000;
/** Inside Fargate's 120-second maximum stop timeout and the chart's 180-second termination grace. */
const SHUTDOWN_GRACE_MS = 100_000;

/** A shutdown came before the turn's session started: nothing to save, so the turn is left to be redone. */
export class TurnAbandoned extends Error {
  constructor() {
    super('The runner is shutting down before the session started.');
    this.name = 'TurnAbandoned';
  }
}

export class Runner {
  private readonly heartbeatIntervalMs: number;
  private readonly idlePollMs: number;
  private readonly log: (message: string) => void;
  private versions: RunnerVersions;

  constructor(private readonly options: RunnerOptions) {
    this.versions = options.versions;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.idlePollMs = options.idlePollMs ?? IDLE_POLL_MS;
    this.log = options.log ?? (() => undefined);
  }

  /**
   * When `shutdown` aborts, the turn winds down to a checkpoint and completes. If that takes longer
   * than the shutdown grace, or no session had started, pushes are skipped and the turn is not
   * completed: its lease expires and it is redone.
   */
  async runOnce(shutdown?: AbortSignal): Promise<TurnEnd> {
    const turn = await this.options.api.claim({
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      versions: this.reportedVersions(),
    });
    if (!turn) return 'idle';
    this.log(
      `claimed ${turn.turn.kind} turn ${turn.turn.ordinal} of ${turn.run.issueKey ?? `run ${turn.run.id}`} (attempt ${turn.turn.attempt})`,
    );
    return this.execute(turn, shutdown);
  }

  /** Claims and heartbeats are what settings show, so they carry the keys; a turn's own record does not. */
  private reportedVersions(): RunnerVersions {
    const subscriptionKeys = this.options.subscriptionKeys?.();
    return subscriptionKeys ? { ...this.versions, subscriptionKeys } : this.versions;
  }

  async checkStartup(): Promise<boolean> {
    if (!this.options.startupCheck) return true;
    let report: StartupReport;
    try {
      report = await this.options.startupCheck();
    } catch (error) {
      report = {
        versions: this.versions,
        problem: {
          code: RunnerStartupProblemCode.SdkUnusable,
          detail: error instanceof Error ? error.message : String(error),
        },
      };
    }
    this.versions = { ...this.versions, ...report.versions };
    const { runner, sdk, claudeCode, plugin } = this.versions;
    this.log(
      `versions: runner ${runner}, sdk ${sdk ?? '?'}, claude code ${claudeCode ?? '?'}, plugin ${plugin ?? '?'}`,
    );
    if (report.problem === null) return true;
    const { code } = report.problem;
    const detail = secretMasker(this.options.secrets ?? [])(report.problem.detail?.trim() ?? '');
    this.log(`start-up check failed (${code}); claiming nothing${detail ? `: ${detail}` : ''}`);
    try {
      await this.options.api.reportStartupProblem({
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        versions: this.versions,
        code,
        ...(detail ? { detail: detail.slice(0, 500) } : {}),
      });
    } catch (error) {
      // Informational only: an older server without the route, or one that is down, must not stop the checks.
      this.log(`could not report the start-up problem: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  }

  /**
   * The start-up check, then one report of what this runner is, and no claim. Run after a new image
   * is deployed, it tells the server the image's workflows where no runner waits between turns.
   * False when the check failed, which the check has reported.
   */
  async announce(): Promise<boolean> {
    if (!(await this.checkStartup())) return false;
    await this.options.api.reportStartupProblem({
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      versions: this.reportedVersions(),
    });
    return true;
  }

  async start(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !(await this.checkStartup())) {
      await sleep(this.options.startupRetryMs ?? STARTUP_RETRY_MS, signal);
    }
    const idleExitAt = Date.now() + (this.options.onceIdleExitMs ?? ONCE_IDLE_EXIT_MS);
    while (!signal.aborted) {
      if (this.options.once && Date.now() >= idleExitAt) {
        this.log('no turn to run; exiting');
        return;
      }
      let end: TurnEnd;
      try {
        end = await this.runOnce(signal);
      } catch (error) {
        this.log(`runner API error: ${error instanceof Error ? error.message : String(error)}`);
        await sleep(ERROR_BACKOFF_MS, signal);
        continue;
      }
      if (end === 'idle') await sleep(this.idlePollMs, signal);
      else {
        this.log(`turn ended: ${end}`);
        if (this.options.once) return;
      }
    }
  }

  private async execute(assignment: TurnAssignment, shutdown?: AbortSignal): Promise<TurnEnd> {
    const ref: TurnRef = {
      turnId: assignment.turn.id,
      leaseToken: assignment.lease.token,
      leaseExpiresAt: Date.parse(assignment.lease.expiresAt),
    };
    const session = new AbortController();
    let end: TurnEnd | null = null;
    const stop = (reason: TurnEnd) => {
      end ??= reason;
      session.abort();
    };
    const checkpoint = new AbortController();
    let hardStop: NodeJS.Timeout | undefined;
    const onShutdown = () => {
      checkpoint.abort();
      hardStop = setTimeout(() => stop('shutdown'), this.options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS);
    };
    if (shutdown?.aborted) onShutdown();
    shutdown?.addEventListener('abort', onShutdown, { once: true });

    const heartbeat = setInterval(() => {
      this.options.api.heartbeat(ref, this.reportedVersions()).then(
        (answer) => {
          ref.leaseExpiresAt = Date.parse(answer.leaseExpiresAt);
          if (answer.stop) stop('stopped');
        },
        (error: unknown) => {
          if (error instanceof LeaseLostError) stop('lease_lost');
          // A transient failure is retried by the next beat; the lease outlives several misses.
          else this.log(`heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      );
    }, this.heartbeatIntervalMs);

    const mask = secretMasker([...(this.options.secrets ?? []), assignment.mcp?.token]);
    try {
      const io: TurnIO = {
        signal: session.signal,
        checkpoint: checkpoint.signal,
        emit: async (events) => {
          if (events.length === 0 || session.signal.aborted) return;
          try {
            const answer = await this.options.api.postEvents(ref, mask(events));
            if (answer.stop) stop('stopped');
          } catch (error) {
            if (error instanceof LeaseLostError) stop('lease_lost');
            else throw error;
          }
        },
        assignSubscriptionKey: (request) => this.options.api.assignSubscriptionKey(ref, request),
        proposeScope: (proposal) => this.options.api.proposeScope(ref, mask(proposal)),
        submitResult: (submitted) => this.options.api.submitResult(ref, mask(submitted)),
        requestRepo: async (requested) => {
          const answer = await this.options.api.requestRepo(ref, mask(requested));
          if (answer.stop) stop('stopped');
          return answer;
        },
        attachIssue: async (request) => {
          const answer = await this.options.api.attachIssue(ref, request);
          if (answer.stop) stop('stopped');
          return answer;
        },
        setRunTitle: async (request) => {
          const answer = await this.options.api.setRunTitle(ref, mask(request));
          if (answer.stop) stop('stopped');
          return answer;
        },
        reserveBranch: async (repository) => {
          await this.options.api.reserveBranch(ref, { repository });
        },
        reportQuestion: async (question) => {
          const answer = await this.options.api.reportQuestion(ref, mask(question));
          if (answer.stop) stop('stopped');
          return answer;
        },
        downloadArchive: () => this.options.api.downloadArchive(ref),
        uploadArchive: (archive) => this.options.api.uploadArchive(ref, archive),
        uploadImage: (sha256, image) => this.options.api.uploadImage(ref, sha256, image),
      };
      const result = await this.options.executor.run(assignment, io);
      // A stopped delivery turn still completes, so the pull requests it opened are recorded.
      const stoppedDelivery = end === 'stopped' && assignment.turn.kind === TurnKind.Delivery;
      if (end && !stoppedDelivery) return end;

      await this.options.api.complete(
        ref,
        mask({
          outcome: result.outcome ?? { kind: 'ended' },
          spend: result.spend,
          versions: this.versions,
          ...(result.repositories?.length ? { repositories: result.repositories } : {}),
          ...(result.deliveries?.length ? { deliveries: result.deliveries } : {}),
          ...(result.lastMessage ? { lastMessage: result.lastMessage.slice(0, 2_000) } : {}),
        }),
      );
      return stoppedDelivery ? 'stopped' : 'completed';
    } catch (error) {
      if (error instanceof LeaseLostError) return 'lease_lost';
      if (error instanceof TurnAbandoned) return 'shutdown';
      if (end) return end;
      throw error;
    } finally {
      clearInterval(heartbeat);
      clearTimeout(hardStop);
      shutdown?.removeEventListener('abort', onShutdown);
      session.abort();
    }
  }
}

/** Resolves early, never rejects, on shutdown. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal }).catch(() => undefined);
}
