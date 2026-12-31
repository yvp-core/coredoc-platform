import { existsSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  HookCallback,
  Options,
  SDKAssistantMessageError,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  MAX_STATE_ARCHIVE_BYTES,
  type PhaseEffort,
  PhaseGate,
  RepositoryMode,
  type ResolvedManifest,
  type ResolvedWorkflow,
  RunFailureCode,
  type RunnerEvent,
  RunnerStartupProblemCode,
  ToolAccess,
  defaultRetryDelay,
  type TurnAssignment,
  TurnKind,
  type TurnOutcome,
  type WorkflowPhase,
} from '@coredoc/core/agent-runner';
import { Git, gitEnvironment } from '../git/git.js';
import { SecretScanner } from '../git/secret-scan.js';
import { listBaseCandidates } from '../git/branch-scan.js';
import { branchLister, repositoryReader } from '../git/read-repo.js';
import { type Clone, TurnGit } from '../git/turn-git.js';
import { type BotGithubOptions, botGithub, checkBotPermissions, requireBot } from '../github/bot-github.js';
import { pullFeedback } from '../github/pull-feedback.js';
import { sdkPlugins } from '../manifest.js';
import { type PackageRegistry, writeUserRegistryConfig } from '../package-registries.js';
import { LeaseLostError, type RunnerApiClient } from '../runner-api.js';
import { type TurnExecutor, type TurnIO, type TurnResult, TurnAbandoned } from '../runner.js';
import { deliver } from '../delivery/deliver.js';
import { failedOutcome as failed, reportingFailures, TurnFailure } from '../turn-failure.js';
import { serverDriveFiles } from './drive-files.js';
import { classifyModelFailure } from './model-failure.js';
import {
  CHANGE_DOCUMENTS_DIR,
  changeDocumentFiles,
  implementPrompt,
  inputDocument,
  RESULT_FILE,
  runPreamble,
  scopePrompt,
  startsFromInput,
  takesPrd,
  workFilesNotice,
} from './prompts.js';
import { QuestionBridge } from './question-bridge.js';
import { FILE_TRANSFER_TOOLS, RUN_CONTROL_SERVER, type RunControlState, runControlServer } from './run-control.js';
import { endLeftoverProcesses } from './leftover-processes.js';
import { sessionEnvironment } from './session-environment.js';
import { SessionEvents } from './session-events.js';
import { extractStateArchive, packStateArchive } from './state-archive.js';
import {
  epochMs,
  limitNames,
  type PlanUsage,
  type SubscriptionKey,
  type SubscriptionKeys,
  usageLimitReached,
} from './subscription-keys.js';
import { deniedTools, evaluateToolUse } from './tool-policy.js';
import { restoreWorkFiles, stageWorkFiles } from './work-files.js';
import { createTurnDirectories, sessionExists, type TurnPaths, turnPaths, wipeScratch } from './turn-paths.js';

/** The session's input stays open until `open` settles; until then the session can reach the runner. */
export type QueryFn = (params: {
  prompt: string;
  open: Promise<void>;
  options: Options;
}) => AsyncIterable<SDKMessage> & {
  /** The plan's usage windows, read while the session is open; null when the credential has none. */
  planUsage?: () => Promise<PlanUsage | null>;
};

/**
 * The prompt as an input stream that closes when `open` settles. Given a plain string the SDK closes the
 * session's stdin at the first result, and a session that wakes afterwards for a background task finds every
 * hook, permission and run-control call cancelled, worded as if a person had declined it.
 */
export async function* heldOpen(prompt: string, open: Promise<void>): AsyncGenerator<SDKUserMessage> {
  yield { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: prompt } };
  await open;
}

/** A high fixed runaway guard, not a setting. */
const SDK_MAX_TURNS = 500;
/** Coredoc MCP tool calls are otherwise effectively unbounded. */
const MCP_TOOL_TIMEOUT_MS = 120_000;
/** setTimeout's ceiling; a longer turn limit is clamped to it. */
const MAX_TIMER_MS = 2_147_483_647;
/** Long enough for the plugin to suspend its run at session end, with several clones. */
const SESSION_END_HOOK_TIMEOUT_MS = 120_000;
const WIND_DOWN_GRACE_MS = 60_000;
/** Leaves most of the runner's shutdown grace for pushing, archiving and completing. */
const SHUTDOWN_WIND_DOWN_MS = 30_000;

const DURATION_REACHED =
  'This turn reached its duration limit. Stop now and end your turn without calling more tools: the runner pushes your work and the run continues in a new turn.';

const SHUTTING_DOWN =
  'The runner is shutting down. Stop now and end your turn without calling more tools: the runner pushes your work and the run continues in a new turn.';

export interface ClaudeExecutorOptions extends BotGithubOptions {
  query: QueryFn;
  api: Pick<RunnerApiClient, 'resolve'>;
  /** The only writable volume; wiped at the end of every turn. */
  scratchRoot: string;
  manifest: ResolvedManifest;
  /** The coredoc-workflows plugin whose launcher scans every commit and push, loaded into the session or not. */
  scannerPluginPath: string;
  modelApiKey: string;
  modelCredentialKind?: 'api_key' | 'subscription';
  /** Development only: the subscription tokens to rotate through; `modelApiKey` is then unused. */
  subscriptionKeys?: SubscriptionKeys;
  modelBaseUrl?: string;
  /**
   * Development only: the session's `coredoc` server is this one, on another deployment, with a
   * read-only token. The turn's own server still answers Jira and Google.
   */
  coredocMcp?: { url: string; token: string };
  hostEnv: NodeJS.ProcessEnv;
  packageRegistries?: PackageRegistry[];
  maxArchiveBytes?: number;
  windDownGraceMs?: number;
  log?: (message: string) => void;
}

interface SessionFailure {
  code: RunFailureCode.PluginMissing | RunFailureCode.SessionMismatch | RunFailureCode.AgentError;
  reason: string;
  /** The model was unavailable: the turn goes back to the queue instead of failing the run. */
  transient?: boolean;
}

interface SessionOutcome {
  failure: SessionFailure | null;
  result: Extract<SDKMessage, { type: 'result' }> | null;
  checkpoint: boolean;
  /** The subscription key reached its limit and another one is free: continue the session with it. */
  rotate?: boolean;
  /** What the session ended on: a second invocation in the same turn starts there. */
  ranOn?: SessionModel;
}

/** What one session invocation runs on. */
interface SessionModel {
  model: string | null | undefined;
  effort?: PhaseEffort;
  /** The phase's backup, while the session is on the phase's own model. */
  fallback?: SessionModel;
  /** On the backup: the phase's own model, which no key could run. */
  fallbackFor?: string;
}

const PLAN_USAGE_TIMEOUT_MS = 5_000;
const KEY_ROTATED = 'Continue where you stopped.';
/** Starts the activity line of a session on its phase's fallback; the run page reads the line by it. */
const FALLBACK_TAG = '[fallback] ';

/** Shared by every session invocation in the same turn. */
interface SessionLimits {
  deadlineAt: number;
  budgetUsd: number;
}

type RepositoryReports = NonNullable<TurnResult['repositories']>;

/** The pinned SDK ends a session whose AskUserQuestion call the hook deferred with this reason. */
const TOOL_DEFERRED = 'tool_deferred';

export class ClaudeExecutor implements TurnExecutor {
  private readonly log: (message: string) => void;

  constructor(private readonly options: ClaudeExecutorOptions) {
    this.log = options.log ?? (() => undefined);
  }

  /** The manifest's side of the turn's phase; its gate and repository mode are the ones the run started with. */
  private phase(turn: TurnAssignment): { workflow: ResolvedWorkflow; phase: WorkflowPhase } {
    const workflow = this.options.manifest.workflows.find((candidate) => candidate.id === turn.workflow.id);
    const phase = workflow?.phases.find((candidate) => candidate.id === turn.turn.kind);
    const started = turn.workflow.phases.find((candidate) => candidate.id === turn.turn.kind);
    if (!workflow || !phase || phase.gate !== started?.gate || workflow.repositories !== turn.workflow.repositories) {
      throw new TurnFailure(
        RunFailureCode.WorkflowMismatch,
        `This runner's manifest has no phase "${turn.turn.kind}" of workflow "${turn.workflow.id}" as the run started it: the runner image changed the workflow since.`,
      );
    }
    return { workflow, phase };
  }

  async run(turn: TurnAssignment, io: TurnIO): Promise<TurnResult> {
    if (turn.turn.kind === TurnKind.Delivery) {
      // No agent session and no scratch: only the bot check and draft pull requests.
      return reportingFailures(async () => {
        await checkBotPermissions(this.options, turn.repositories);
        return deliver(turn, io, botGithub(this.options), this.options.retryDelay ?? defaultRetryDelay);
      });
    }
    // Fail closed: a session never starts without a spend budget and a duration limit to bound it.
    const unbounded = missingLimit(turn);
    if (unbounded) return { spend: null, outcome: unbounded };
    const paths = turnPaths(this.options.scratchRoot, turn.run.id, turn.turn.id);
    try {
      return await reportingFailures(async () => {
        const { workflow, phase } = this.phase(turn);
        // Before any session, in every turn: the bot must be neither admin nor maintainer where the run may work.
        await checkBotPermissions(this.options, turn.repositories);
        await createTurnDirectories(paths);
        await writeUserRegistryConfig(paths.home, this.options.packageRegistries ?? []);
        if (turn.hasStateArchive) await extractStateArchive(await io.downloadArchive(), paths.state);
        // Before anything the runner writes there, so its fresh files win.
        const carried = workFilesNotice(await restoreWorkFiles(paths.state, paths.work));
        // A paused session's result file travels by its own rule: kept until it is handed in, whatever its size.
        const keptResult = join(paths.state, RESULT_FILE);
        if (existsSync(keptResult)) await copyFile(keptResult, join(paths.work, RESULT_FILE));
        if (phase.gate === PhaseGate.None && workflow.repositories === RepositoryMode.Write) {
          return this.implementTurn(turn, io, paths, carried);
        }
        return this.unpushedTurn(turn, io, paths, carried);
      });
    } finally {
      await endLeftoverProcesses(paths.home);
      await wipeScratch(this.options.scratchRoot);
    }
  }

  /** A blocked scan resumes the session once with the findings; a second block fails the run and pushes nothing. */
  private async implementTurn(
    turn: TurnAssignment,
    io: TurnIO,
    paths: TurnPaths,
    carried: string | null,
  ): Promise<TurnResult> {
    const bot = requireBot(this.options);
    const git = new Git(gitEnvironment({ hostEnv: this.options.hostEnv, home: paths.home, author: bot }), bot.token);
    const { workflow, phase } = this.phase(turn);
    const turnGit = new TurnGit({
      git,
      scanner: new SecretScanner(this.options.scannerPluginPath),
      // A run started from an input may still have no issue; its commits then go by the run, like its branch.
      issueKey: turn.run.issueKey ?? `run-${turn.run.id.slice(0, 8)}`,
      branch: turn.run.branch,
      turnNumber: turn.turn.ordinal,
      tmp: paths.tmp,
      reserveBranch: (repository) => io.reserveBranch(repository),
      stopped: () => io.signal.aborted,
      writePaths: workflow.writePaths,
      retryDelay: this.options.retryDelay,
    });
    const clones = await turnGit.prepare(turn.repositories, paths.work);
    const specPath = join(paths.work, 'SPEC.md');
    await writeFile(specPath, turn.acceptedSpec?.markdown ?? '(The server sent no accepted specification.)\n', 'utf8');
    const prdPath = await writeTaskSource(turn, paths.work);

    const resume = sessionExists(paths, turn.run.sessionId);
    const firstPrompt = implementPrompt(
      turn,
      specPath,
      prdPath,
      clones.map(promptClone),
      phase.entrySkill !== undefined,
      workflow.writePaths,
    );
    const prompt = withNotice(
      resume
        ? resumeInput(turn, clones)
        : turn.turn.inputText
          ? `${firstPrompt}\n\n${turn.turn.inputText}`
          : firstPrompt,
      carried,
    );

    const control: RunControlState = {
      proposedVersion: null,
      submitted: false,
      resultPath: join(paths.work, RESULT_FILE),
      startsFromInput: startsFromInput(turn),
    };
    if (turn.branchScan) {
      control.readRepository = repositoryReader(git, turn.branchScan, paths.work);
      control.listBranches = branchLister(git, turn.branchScan, paths.work);
    }
    control.readPullFeedback = () =>
      pullFeedback(
        botGithub(this.options),
        clones.map((clone) => clone.repository),
        turn.run.branch,
      );
    control.saveProgress = async () => {
      const saved = await this.publish(turnGit, clones, null);
      if (saved.kind === 'blocked') {
        throw new Error(
          `The secret scan blocked the push, so nothing was saved. Fix these and call again: ${saved.findings.join('; ')}`,
        );
      }
      if (saved.kind === 'failed') {
        throw new Error(
          saved.outcome.kind === 'failed' ? saved.outcome.reason : 'The push failed, so nothing was saved.',
        );
      }
      const heads = saved.reports
        .filter((report) => report.pushedHead)
        .map((report) => `${report.key} at ${report.pushedHead!.slice(0, 7)}`);
      return heads.length
        ? `Saved: ${turn.run.branch} is pushed in ${heads.join(', ')}. Continue your work.`
        : 'There is nothing to save yet. Continue your work.';
    };
    // request_repo under automatic acceptance: the server added the repository, so clone it mid-turn.
    let cloneFailure: TurnFailure | null = null;
    control.cloneRepository = async (repository) => {
      const cloned = clones.find((clone) => clone.repository.key === repository.key);
      if (cloned) return cloned.dir;
      try {
        await checkBotPermissions(this.options, [repository]);
        const [clone] = await turnGit.prepare([repository], paths.work);
        clones.push(clone!);
        return clone!.dir;
      } catch (error) {
        if (error instanceof TurnFailure) {
          cloneFailure ??= error;
          control.endTurn?.(`${error.message} The run cannot continue; end your turn now.`);
        }
        throw error;
      }
    };
    const limits: SessionLimits = {
      deadlineAt: Date.now() + turn.run.maxTurnDurationSeconds * 1000,
      budgetUsd: turn.run.remainingSpendUsd,
    };
    const questions = new QuestionBridge(turn, io, control.resultPath);
    if (io.checkpoint.aborted) throw new TurnAbandoned();
    let session = await this.runSession(turn, io, paths, prompt, resume, control, questions, limits);
    let result = session.result;
    const keep = (outcome: TurnOutcome) => this.keepFailedState(paths, io, control, outcome);
    for (let invocation = 1; ; invocation += 1) {
      const spend = spendOf(result, turn);
      const lastMessage = lastMessageOf(result);
      if (io.signal.aborted) return { spend };
      if (cloneFailure) {
        return { spend, outcome: await keep(failed(cloneFailure)), repositories: turnGit.untouchedReports(clones) };
      }
      // Classified from the runner's own state: a recorded result outlives a late SDK error.
      if (
        session.failure &&
        (session.failure.code !== RunFailureCode.AgentError || !(control.submitted || control.questionsAsked))
      ) {
        return {
          spend,
          outcome: await keep(sessionFailureOutcome(session.failure)),
          repositories: turnGit.untouchedReports(clones),
        };
      }
      // The turn that recorded the result names its commit after the accepted scope.
      const title = control.submitted ? (turn.acceptedSpec?.title ?? null) : null;
      const published = await this.publish(turnGit, clones, title);
      if (published.kind === 'failed') {
        return { spend, outcome: await keep(published.outcome), repositories: published.reports };
      }
      if (published.kind === 'published') {
        // A parked question pauses the run with the work pushed; a checkpoint continues it.
        const checkpoint =
          !control.submitted &&
          !control.repositoryRequested &&
          questions.state.parkedQuestion === null &&
          session.checkpoint;
        const outcome: TurnOutcome = checkpoint ? { kind: 'checkpoint' } : { kind: 'ended' };
        const archived = await this.uploadState(paths, io, control);
        return { spend, outcome: archived ?? outcome, repositories: published.reports, lastMessage };
      }
      // Resuming a session that parked a question would re-run the deferred question, so it is not resumed.
      if (invocation === 2 || questions.state.parkedQuestion !== null) {
        const reason = `The secret scan blocked the push${invocation === 2 ? ' twice' : ' while a question was open'}, so nothing was pushed. Blocked: ${published.findings.join('; ')}`;
        return {
          spend,
          // Not kept: the session holds what the scan flagged.
          outcome: failed(new TurnFailure(RunFailureCode.SecretScanBlocked, reason)),
          repositories: turnGit.untouchedReports(clones),
        };
      }
      // On a shutdown a scan-blocked turn is abandoned and redone rather than resumed.
      if (io.checkpoint.aborted) throw new TurnAbandoned();
      // Both invocations count toward the turn's spend and limits.
      const budgetUsd = Math.max(0.01, limits.budgetUsd - (spend?.costUsd ?? 0));
      session = await this.runSession(
        turn,
        io,
        paths,
        scanBlockedPrompt(published.findings),
        true,
        control,
        questions,
        {
          ...limits,
          budgetUsd,
        },
        session.ranOn,
      );
      result = session.result ?? result;
    }
  }

  private async publish(
    turnGit: TurnGit,
    clones: Clone[],
    title: string | null,
  ): Promise<
    | { kind: 'published'; reports: RepositoryReports }
    | { kind: 'blocked'; findings: string[] }
    | { kind: 'failed'; outcome: TurnOutcome; reports: RepositoryReports }
  > {
    try {
      const outcome = await turnGit.publish(clones, title);
      if (outcome.kind === 'failed')
        return { kind: 'failed', outcome: failed(outcome.failure), reports: outcome.reports };
      return outcome.kind === 'published' ? outcome : { kind: 'blocked', findings: outcome.findings };
    } catch (error) {
      if (!(error instanceof TurnFailure)) throw error;
      return { kind: 'failed', outcome: failed(error), reports: turnGit.untouchedReports(clones) };
    }
  }

  private async uploadState(
    paths: TurnPaths,
    io: TurnIO,
    control: RunControlState,
    handedIn = control.submitted,
  ): Promise<TurnOutcome | null> {
    // Every archive is packed here: none carries a submitted result's file. One too large to submit is kept too, so
    // the agent can still shorten it; the archive's own limit bounds it.
    const keptResult = join(paths.state, RESULT_FILE);
    await rm(keptResult, { force: true });
    const written =
      control.resultPath && !handedIn ? statSync(control.resultPath, { throwIfNoEntry: false }) : undefined;
    if (written?.isFile()) await copyFile(control.resultPath!, keptResult);
    // What the session left running must not write the files while they are copied.
    await endLeftoverProcesses(paths.home);
    const staged = await stageWorkFiles(paths.work, paths.state, RUNNER_FILES, this.log);
    let archive = await packStateArchive(paths.state);
    const cap = this.options.maxArchiveBytes ?? MAX_STATE_ARCHIVE_BYTES;
    // The limit is the state's own: the work files give way before it fails a turn.
    if (archive.length > cap && staged > 0) {
      await stageWorkFiles(paths.work, paths.state, RUNNER_FILES, this.log, false);
      archive = await packStateArchive(paths.state);
    }
    if (archive.length > cap) {
      return {
        kind: 'failed',
        code: RunFailureCode.ArchiveTooLarge,
        reason: `The session state archive is ${archive.length} bytes; the limit is ${cap}.`,
      };
    }
    await io.uploadArchive(archive);
    return null;
  }

  /** A failed run keeps its archive for the transcript download; not keeping it never hides the failure. */
  private async keepFailedState(
    paths: TurnPaths,
    io: TurnIO,
    control: RunControlState,
    outcome: TurnOutcome,
  ): Promise<TurnOutcome> {
    // The server records a result's document only when its turn completes unfailed, so a failed turn's file is kept.
    if (outcome.kind === 'failed') await this.uploadState(paths, io, control, false).catch(() => undefined);
    return outcome;
  }

  /** A gated phase, or the last phase of a workflow without repositories: nothing is committed or pushed. */
  private async unpushedTurn(
    turn: TurnAssignment,
    io: TurnIO,
    paths: TurnPaths,
    carried: string | null,
  ): Promise<TurnResult> {
    const { workflow, phase } = this.phase(turn);
    const final = phase.gate === PhaseGate.None;
    const prdPath = await writeTaskSource(turn, paths.work);

    // Read-only, so the git identity carries no author.
    const git = new Git(
      gitEnvironment({ hostEnv: this.options.hostEnv, home: paths.home }),
      this.options.bot?.token ?? null,
    );
    const resume = sessionExists(paths, turn.run.sessionId);
    const branchScan = workflow.repositories === RepositoryMode.Write ? turn.branchScan : null;
    const candidates = branchScan && !resume ? await listBaseCandidates(git, branchScan, paths.work) : null;
    const specPath = join(paths.work, final ? 'SPEC.md' : 'spec.md');
    // Not SPEC.md: on a case-insensitive filesystem that is the spec.md the phase writes its own proposal to.
    const acceptedPath = final ? specPath : join(paths.work, 'ACCEPTED.md');
    if (turn.acceptedSpec) await writeFile(acceptedPath, turn.acceptedSpec.markdown, 'utf8');
    // The work directory is not archived, so a sent-back proposal's file travels with the state.
    const keptSpec = join(paths.state, 'spec.md');
    if (!final && existsSync(keptSpec)) await copyFile(keptSpec, specPath);
    const methodOwnedBySkill = phase.entrySkill !== undefined;
    const firstPrompt = final
      ? implementPrompt(turn, specPath, prdPath, [], methodOwnedBySkill)
      : scopePrompt(
          turn,
          prdPath,
          specPath,
          candidates,
          methodOwnedBySkill,
          turn.acceptedSpec ? acceptedPath : undefined,
        );
    const prompt = withNotice(
      resume
        ? (turn.turn.inputText ?? 'Continue where you stopped.')
        : turn.turn.inputText
          ? `${firstPrompt}\n\n${turn.turn.inputText}`
          : firstPrompt,
      carried,
    );

    const control: RunControlState = final
      ? { proposedVersion: null, submitted: false, resultPath: join(paths.work, RESULT_FILE) }
      : {
          proposedVersion: null,
          submitted: false,
          specPath,
          candidateKeys: candidates?.listings.map(({ key }) => key) ?? [],
        };
    control.startsFromInput = startsFromInput(turn);
    if (branchScan) {
      control.readRepository = repositoryReader(git, branchScan, paths.work);
      control.listBranches = branchLister(git, branchScan, paths.work);
    }
    const questions = new QuestionBridge(turn, io, control.resultPath);
    if (io.checkpoint.aborted) throw new TurnAbandoned();
    const session = await this.runSession(turn, io, paths, prompt, resume, control, questions);
    const spend = spendOf(session.result, turn);
    if (io.signal.aborted) return { spend };
    const lastMessage = lastMessageOf(session.result);

    // A recorded batch of questions closes the turn as a proposal or a result does: people are already answering it.
    const closed = control.proposedVersion !== null || control.submitted || control.questionsAsked === true;
    if (session.failure && (session.failure.code !== RunFailureCode.AgentError || !closed)) {
      // Classified from the runner's own state: a recorded proposal or result outlives a late SDK error.
      return {
        spend,
        outcome: await this.keepFailedState(paths, io, control, sessionFailureOutcome(session.failure)),
        lastMessage,
      };
    }
    // Like an implement turn, a limit hit before any proposal, result or question continues the session.
    const checkpoint = session.checkpoint && !closed && questions.state.parkedQuestion === null;
    if (!final && existsSync(specPath)) await copyFile(specPath, keptSpec);
    const archived = await this.uploadState(paths, io, control);
    return { spend, outcome: archived ?? { kind: checkpoint ? 'checkpoint' : 'ended' }, lastMessage };
  }

  /**
   * One session, continued under the next subscription key each time the current one reaches its limit.
   * When no key can run the phase's model it moves to the phase's fallback, and stays there until it ends.
   */
  private async runSession(
    turn: TurnAssignment,
    io: TurnIO,
    paths: TurnPaths,
    prompt: string,
    resume: boolean,
    control: RunControlState,
    questions: QuestionBridge,
    limits: SessionLimits = {
      deadlineAt: Date.now() + turn.run.maxTurnDurationSeconds * 1000,
      budgetUsd: turn.run.remainingSpendUsd,
    },
    startOn?: SessionModel,
  ): Promise<SessionOutcome> {
    const keys = this.options.subscriptionKeys;
    const { phase } = this.phase(turn);
    let session: SessionModel = startOn ?? {
      model: phase.model ?? turn.run.model,
      effort: phase.effort,
      ...(phase.model && phase.fallback
        ? {
            fallback: {
              model: phase.fallback.model,
              effort: phase.fallback.effort ?? phase.effort,
              fallbackFor: phase.model,
            },
          }
        : {}),
    };
    // What an earlier invocation of this turn recorded does not close this one: the session that repairs a
    // scan-blocked push starts with the result already handed in, and is closed only by handing one in again.
    const closesBefore = control.closes ?? 0;
    let previous: SessionOutcome | null = null;
    for (;;) {
      const next = keys ? await this.nextKey(io, keys, session) : null;
      if (keys && !next) {
        if (previous?.result) {
          await io.emit([doneEvent(previous.result, false, turn)]).catch((error) => {
            this.log(`the session's end was not recorded: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        return {
          failure: allKeysExhausted(keys, session),
          result: previous?.result ?? null,
          checkpoint: false,
          ranOn: session,
        };
      }
      const key = next?.key ?? null;
      const continuing = previous !== null && sessionExists(paths, turn.run.sessionId);
      if (keys && next && next.session !== session) {
        session = next.session;
        this.log(
          `no subscription key can run ${session.fallbackFor}: the session is on the fallback model ${session.model} with ${key?.label}`,
        );
        // The line is for people reading the run; a session is not lost over it.
        await io.emit([{ type: 'raw', text: fallbackNotice(keys, session) }]).catch((error) => {
          this.log(`the fallback notice was not recorded: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      const outcome = await this.runSessionOnce(
        turn,
        io,
        paths,
        continuing ? KEY_ROTATED : prompt,
        resume || continuing,
        control,
        questions,
        limits,
        key,
        session,
        closesBefore,
      );
      outcome.result ??= previous?.result ?? null;
      outcome.ranOn = session;
      if (!outcome.rotate) return outcome;
      this.log(`subscription key ${key?.label} reached its limit`);
      previous = outcome;
    }
  }

  /** The key and the model the session runs on next: the model it is on, else the phase's fallback. */
  private async nextKey(
    io: TurnIO,
    keys: SubscriptionKeys,
    session: SessionModel,
  ): Promise<{ key: SubscriptionKey; session: SessionModel } | null> {
    for (const candidate of [session, session.fallback]) {
      const key = candidate && (await this.assignedKey(io, keys, candidate.model));
      if (key) {
        this.log(`the session runs on subscription key ${key.label}`);
        return { key, session: candidate };
      }
    }
    return null;
  }

  /** The server's choice, which knows what the other runners use; this process's own when it gives none. */
  private async assignedKey(
    io: TurnIO,
    keys: SubscriptionKeys,
    model: string | null | undefined,
  ): Promise<SubscriptionKey | null> {
    try {
      const answer = await io.assignSubscriptionKey({ model: model ?? null, keys: keys.report() });
      if (answer) {
        keys.recordShared(answer.keys);
        return answer.label === null ? null : (keys.named(answer.label) ?? keys.current(model));
      }
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      this.log(`the server assigned no subscription key: ${error instanceof Error ? error.message : String(error)}`);
    }
    return keys.current(model);
  }

  private async runSessionOnce(
    turn: TurnAssignment,
    io: TurnIO,
    paths: TurnPaths,
    prompt: string,
    resume: boolean,
    control: RunControlState,
    questions: QuestionBridge,
    limits: SessionLimits,
    key: SubscriptionKey | null,
    session: SessionModel,
    closesBefore: number,
  ): Promise<SessionOutcome> {
    const keys = this.options.subscriptionKeys;
    const abort = new AbortController();
    const stop = () => abort.abort();
    io.signal.addEventListener('abort', stop, { once: true });
    // A stop that arrived before the session (while cloning, say) never fires the listener.
    if (io.signal.aborted) stop();
    const outcome: SessionOutcome = { failure: null, result: null, checkpoint: false };

    // Ending a turn refuses further tools so the session ends itself and reports its spend; else it is stopped.
    const defaultGraceMs = this.options.windDownGraceMs ?? WIND_DOWN_GRACE_MS;
    let windDown: string | null = null;
    let grace: NodeJS.Timeout | undefined;
    let stopAt = Number.POSITIVE_INFINITY;
    control.endTurn = (reason, graceMs = defaultGraceMs) => {
      windDown ??= reason;
      // A later, more urgent end (a shutdown) may shorten the grace; nothing lengthens it.
      if (Date.now() + graceMs >= stopAt) return;
      stopAt = Date.now() + graceMs;
      clearTimeout(grace);
      grace = setTimeout(stop, graceMs);
    };
    const checkpointAt = (reason: string, graceMs?: number) => {
      outcome.checkpoint = true;
      control.endTurn?.(reason, graceMs);
    };
    const deadline = setTimeout(
      () => checkpointAt(DURATION_REACHED),
      Math.min(Math.max(0, limits.deadlineAt - Date.now()), MAX_TIMER_MS),
    );
    const onShutdown = () => checkpointAt(SHUTTING_DOWN, Math.min(SHUTDOWN_WIND_DOWN_MS, defaultGraceMs));
    io.checkpoint.addEventListener('abort', onShutdown, { once: true });
    if (io.checkpoint.aborted) onShutdown();

    const fail = (failure: SessionFailure) => {
      outcome.failure ??= failure;
      stop();
    };
    const { model } = session;
    // A model API failure arrives as a synthetic assistant message naming its kind, then the result.
    let apiError: SDKAssistantMessageError | null = null;
    const activity = new SessionEvents();
    // A result with background work still running is not the session's end: it wakes when the work finishes,
    // so its input stays open. The turn's duration limit ends a wait that never finishes.
    let closeInput = (): void => undefined;
    const open = new Promise<void>((resolve) => {
      closeInput = resolve;
    });
    let backgroundTasks = 0;
    // A rejected window alone is not a failure: extra usage may still carry the session.
    let rejectedResetsAt: number | null | undefined;
    let atLimit = false;
    try {
      const stream = this.options.query({
        prompt,
        open,
        options: this.sessionOptions(
          turn,
          io,
          paths,
          resume,
          control,
          questions,
          abort,
          () => windDown,
          limits.budgetUsd,
          key?.token ?? this.options.modelApiKey,
          session,
        ),
      });
      for await (const message of stream) {
        if (keys && key && message.type === 'rate_limit_event') {
          const info = message.rate_limit_info;
          keys.recordRateLimit(key.label, info, model, session.fallbackFor !== undefined);
          if (info.status === 'rejected')
            rejectedResetsAt = info.resetsAt === undefined ? null : epochMs(info.resetsAt);
        }
        if (message.type === 'system' && message.subtype === 'init') {
          const problem = this.initProblem(message, turn.run.sessionId, this.phase(turn).workflow);
          if (problem) {
            fail(problem);
            break;
          }
        }
        if (message.type === 'assistant' && message.error) apiError = message.error;
        if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
          backgroundTasks = message.tasks.length;
        }
        if (message.type === 'result') {
          outcome.result = message;
          // A parked question ends the session by design, whatever subtype the SDK gives it.
          // So does a recorded batch: an error of the call that only ends the turn neither fails nor restarts it.
          const parked =
            control.questionsAsked === true ||
            (message.terminal_reason === TOOL_DEFERRED && questions.state.parkedQuestion !== null);
          // A turn that recorded what it ends with is over: a limit after that neither continues the session nor fails it.
          const closed = (control.closes ?? 0) > closesBefore;
          // The SDK turn cap is a runaway guard, not a failure: a checkpoint like the duration limit.
          if (message.subtype === 'error_max_turns') outcome.checkpoint = true;
          else if (message.terminal_reason === 'api_error') {
            const text = message.subtype === 'success' ? message.result : (message.errors ?? []).join('; ');
            if (keys && key && (rejectedResetsAt !== undefined || usageLimitReached(text))) {
              atLimit = true;
              if (limitNames(text, session.fallbackFor)) {
                // A helper that names the phase's model was refused. The fallback itself is not at a limit, so
                // the key is left as it is: set aside for this, it could run no model at all.
                if (!closed) fail(helperRefused(keys, session));
              } else {
                // Read before the key is set aside: the windows say when it resets if the stream did not.
                await recordPlanUsage(keys, key.label, stream.planUsage);
                keys.markExhausted(key.label, rejectedResetsAt ?? null, text, model);
                // Also after the last key this process knows of: asking for the next one reports the refusal.
                if (!closed) outcome.rotate = true;
              }
            } else if (!parked) {
              const failure = classifyModelFailure({
                error: apiError,
                status: message.subtype === 'success' ? message.api_error_status : undefined,
                text,
              });
              fail({ code: RunFailureCode.AgentError, ...failure });
            }
          } else if (!parked && (message.subtype !== 'success' || message.is_error)) {
            const errors = 'errors' in message ? message.errors : [];
            fail({
              code: RunFailureCode.AgentError,
              reason: errors?.join('; ') || `The session ended with ${message.subtype}`,
            });
          }
        }
        const events = activity.eventsFor(message);
        if (message.type === 'result') {
          if (keys && key && !atLimit && !outcome.failure) {
            await recordPlanUsage(keys, key.label, stream.planUsage);
          }
          const waking =
            backgroundTasks > 0 &&
            windDown === null &&
            questions.state.parkedQuestion === null &&
            !outcome.failure &&
            !outcome.checkpoint &&
            !outcome.rotate;
          if (!waking) closeInput();
          // Calls the session ended without answering are reported before the session's end.
          events.push(...activity.flush());
          // A session continuing under another key is not done.
          if (!outcome.rotate) {
            events.push(doneEvent(message, outcome.failure === null, turn));
          }
        }
        await io.emit(events);
      }
      await io.emit(activity.flush());
    } catch (error) {
      if (!abort.signal.aborted) {
        fail({ code: RunFailureCode.AgentError, reason: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      closeInput();
      clearTimeout(deadline);
      clearTimeout(grace);
      control.endTurn = undefined;
      io.signal.removeEventListener('abort', stop);
      io.checkpoint.removeEventListener('abort', onShutdown);
    }
    return outcome;
  }

  private initProblem(
    init: Extract<SDKMessage, { type: 'system'; subtype: 'init' }>,
    sessionId: string,
    workflow: ResolvedWorkflow,
  ): SessionOutcome['failure'] {
    if (init.session_id !== sessionId) {
      return {
        code: RunFailureCode.SessionMismatch,
        reason: `Claude Code reported session ${init.session_id}; the run expects ${sessionId}.`,
      };
    }
    const problem = pluginProblem(
      init,
      workflow.plugins.map(({ path }) => path),
    );
    return problem ? { code: RunFailureCode.PluginMissing, reason: problem.detail } : null;
  }

  private sessionOptions(
    turn: TurnAssignment,
    io: TurnIO,
    paths: TurnPaths,
    resume: boolean,
    control: RunControlState,
    questions: QuestionBridge,
    abortController: AbortController,
    windDown: () => string | null,
    budgetUsd: number,
    modelApiKey: string,
    { model, effort }: SessionModel,
  ): Options {
    const { workflow, phase } = this.phase(turn);
    const denied = deniedTools(workflow.allowTools);
    // The run state records the entry skill once invoked; a resumed session that did is not asked again.
    const invokedMarker = join(paths.state, 'entry-skill-invoked');
    const entrySkill = resume && readMarker(invokedMarker) === phase.entrySkill ? undefined : phase.entrySkill;
    const preToolUse: HookCallback = async (input) => {
      if (input.hook_event_name !== 'PreToolUse') return {};
      // A subagent's run-control call would end or redirect the turn the main agent owns.
      const runControlTool = input.tool_name.startsWith(`mcp__${RUN_CONTROL_SERVER}__`)
        ? input.tool_name.slice(`mcp__${RUN_CONTROL_SERVER}__`.length)
        : null;
      if (input.agent_id && runControlTool !== null && !FILE_TRANSFER_TOOLS.includes(runControlTool)) {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: SUBAGENT_RUN_CONTROL_REFUSAL,
          },
        };
      }
      // A turn that is ending refuses every further tool, questions included.
      const ending = windDown();
      if (ending) {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: ending,
          },
        };
      }
      const bridged = await questions.preToolUse(input);
      if (bridged) return bridged;
      const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
      const verdict = evaluateToolUse(input.tool_name, toolInput, denied, phase.mcpTools);
      if (verdict.decision === 'allow') {
        const skill = typeof toolInput.skill === 'string' ? toolInput.skill.replace(/^\//, '') : null;
        if (input.tool_name === 'Skill' && entrySkill && skill === entrySkill) {
          control.entrySkillInvoked = true;
          await writeFile(invokedMarker, entrySkill);
        }
        return {};
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: verdict.reason,
        },
      };
    };
    // The session's Google tools and the runner's file transfers answer to the same grant and the same token.
    control.driveFiles =
      turn.mcp && workflow.tools.google.includes(ToolAccess.Read)
        ? serverDriveFiles({
            url: `${this.options.api.resolve(turn.mcp.path)}?toolset=agent-google`,
            token: turn.mcp.token,
            roots: [paths.work, paths.state, paths.tmp],
            write: workflow.tools.google.includes(ToolAccess.Write),
            timeoutMs: MCP_TOOL_TIMEOUT_MS,
          })
        : undefined;
    // Both the run's copy of the workflow and this image's: the server refuses a batch the run did not start with.
    control.questionBatches =
      workflow.questionBatches && turn.workflow.questionBatches
        ? {
            // Not the turn's tmp directory: a file there is gone when the answers arrive.
            roots: [paths.work, paths.state],
            parked: (requestId) => {
              questions.state.parkedQuestion = requestId;
            },
          }
        : undefined;
    const mcpServers: Options['mcpServers'] = {
      [RUN_CONTROL_SERVER]: runControlServer(io, control, phase.gate, entrySkill),
    };
    if (turn.mcp) {
      const server = {
        type: 'http' as const,
        url: this.options.api.resolve(turn.mcp.path),
        headers: { Authorization: `Bearer ${turn.mcp.token}` },
        timeout: MCP_TOOL_TIMEOUT_MS,
      };
      // Under the key `coredoc`: the plugin recognises Coredoc tools by that name segment.
      mcpServers.coredoc = server;
      // No `coredoc` segment: Jira reads must not count as Coredoc reads.
      if (workflow.tools.jira.includes(ToolAccess.Read)) {
        mcpServers.jira = { ...server, url: `${server.url}?toolset=agent-jira` };
      }
      if (workflow.tools.google.includes(ToolAccess.Read)) {
        mcpServers.google = { ...server, url: `${server.url}?toolset=agent-google` };
      }
    }
    if (this.options.coredocMcp) {
      mcpServers.coredoc = {
        type: 'http',
        url: this.options.coredocMcp.url,
        headers: { Authorization: `Bearer ${this.options.coredocMcp.token}` },
        timeout: MCP_TOOL_TIMEOUT_MS,
      };
    }
    // A deployment's own servers: they learn which run is calling from these headers, not from the agent.
    const runContext = {
      'X-Coredoc-Run-Id': turn.run.id,
      'X-Coredoc-Workflow': workflow.id,
      'X-Coredoc-Phase': turn.turn.kind,
      ...(turn.run.issueKey ? { 'X-Coredoc-Issue': turn.run.issueKey } : {}),
    };
    for (const [name, server] of Object.entries(workflow.mcpServers)) {
      mcpServers[name] =
        'url' in server
          ? {
              type: 'http',
              url: server.url,
              headers: { ...server.headers, ...runContext },
              timeout: MCP_TOOL_TIMEOUT_MS,
            }
          : {
              type: 'stdio',
              // Started from `/`, not the session's working directory: a program that reads `./.env` or
              // resolves modules from where it starts must not take them from the repository checkout.
              command: '/bin/sh',
              args: ['-c', 'cd / && exec "$0" "$@"', server.command, ...server.args],
              env: server.env,
              timeout: MCP_TOOL_TIMEOUT_MS,
            };
    }
    return {
      cwd: paths.work,
      ...(resume ? { resume: turn.run.sessionId } : { sessionId: turn.run.sessionId }),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      env: sessionEnvironment({
        hostEnv: this.options.hostEnv,
        paths,
        sessionId: turn.run.sessionId,
        modelApiKey,
        modelCredentialKind: this.options.modelCredentialKind,
        modelBaseUrl: this.options.modelBaseUrl,
        sessionEndHookTimeoutMs: SESSION_END_HOOK_TIMEOUT_MS,
      }),
      // The target repositories' own Claude settings and hooks are never loaded.
      settingSources: [],
      plugins: sdkPlugins(workflow.plugins),
      mcpServers,
      strictMcpConfig: true,
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: runPreamble(turn, entrySkill, phase.entrySkill !== undefined),
      },
      permissionMode: 'default',
      // AskUserQuestion is offered only when a permission callback is set; the policy lives in the hook.
      canUseTool: questions.canUseTool,
      hooks: { PreToolUse: [{ hooks: [preToolUse] }] },
      disallowedTools: [...denied],
      maxTurns: SDK_MAX_TURNS,
      // Positive and finite: checked before the session starts (missingLimit).
      maxBudgetUsd: budgetUsd,
      abortController,
      stderr: (line) => this.log(`[claude] ${line.trimEnd()}`),
    };
  }
}

export function pluginProblem(
  init: {
    plugins?: Array<{ name: string; path: string }>;
    plugin_errors?: Array<{ plugin: string; message: string }>;
    skills?: string[];
  },
  pluginPaths: string[],
): {
  code:
    | RunnerStartupProblemCode.PluginErrors
    | RunnerStartupProblemCode.PluginMissing
    | RunnerStartupProblemCode.PluginSkillsMissing;
  detail: string;
} | null {
  if (init.plugin_errors?.length) {
    return {
      code: RunnerStartupProblemCode.PluginErrors,
      detail: init.plugin_errors.map((error) => `${error.plugin}: ${error.message}`).join('; '),
    };
  }
  for (const pluginPath of pluginPaths) {
    const plugin = init.plugins?.find((candidate) => resolve(candidate.path) === resolve(pluginPath));
    if (!plugin)
      return {
        code: RunnerStartupProblemCode.PluginMissing,
        detail: `The plugin at ${pluginPath} is not listed by Claude Code.`,
      };
    if (!init.skills?.some((skill) => skill.startsWith(`${plugin.name}:`))) {
      return {
        code: RunnerStartupProblemCode.PluginSkillsMissing,
        detail: `The plugin ${plugin.name} loaded without its skills.`,
      };
    }
  }
  return null;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function missingLimit(turn: TurnAssignment): TurnOutcome | null {
  if (!isPositiveFinite(turn.run.remainingSpendUsd)) {
    return {
      kind: 'failed',
      code: RunFailureCode.BudgetExhausted,
      reason: `No spend remains for this run (remaining: ${String(turn.run.remainingSpendUsd)} USD).`,
    };
  }
  if (!isPositiveFinite(turn.run.maxTurnDurationSeconds)) {
    return {
      kind: 'failed',
      code: RunFailureCode.AgentError,
      reason: 'The turn carries no valid duration limit, so no session was started.',
    };
  }
  return null;
}

/** The activity line of a session that moved to its phase's fallback; the run page shows what follows the tag. */
function fallbackNotice(keys: SubscriptionKeys, session: SessionModel): string {
  const resetsAt = keys.nextResetAt(session.fallbackFor)?.toISOString();
  return `${FALLBACK_TAG}Ran on the backup model ${session.model}: ${session.fallbackFor} was at its usage limit${resetsAt ? ` until ${resetsAt}` : ''}.`;
}

function helperRefused(keys: SubscriptionKeys, session: SessionModel): SessionFailure {
  const resetsAt = keys.nextResetAt(session.fallbackFor)?.toISOString();
  return {
    code: RunFailureCode.AgentError,
    reason: `The session ran on the fallback model ${session.model}, and a request for ${session.fallbackFor} was refused there: that model is at its usage limit${resetsAt ? ` until ${resetsAt}` : ''}. A helper agent that names ${session.fallbackFor} cannot run while the session is on the fallback.`,
  };
}

function allKeysExhausted(keys: SubscriptionKeys, session: SessionModel): SessionFailure {
  const own = session.fallbackFor ?? session.model;
  const backup = session.fallbackFor ? session.model : session.fallback?.model;
  const resets = [own, ...(backup ? [backup] : [])].flatMap((model) => keys.nextResetAt(model)?.getTime() ?? []);
  const resetsAt = resets.length > 0 ? new Date(Math.min(...resets)).toISOString() : null;
  const models = backup ? ` for ${own} and for the fallback model ${backup}` : '';
  return {
    code: RunFailureCode.AgentError,
    reason: `Every subscription key is at its usage limit${models}${resetsAt ? `; the first resets at ${resetsAt}` : ''}.`,
  };
}

/** Best effort: the SDK marks the call experimental, and a session at its limit may not answer it. */
async function recordPlanUsage(
  keys: SubscriptionKeys,
  label: string,
  planUsage: (() => Promise<PlanUsage | null>) | undefined,
): Promise<void> {
  if (!planUsage) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    const usage = await Promise.race([
      planUsage(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PLAN_USAGE_TIMEOUT_MS);
      }),
    ]);
    if (usage) keys.recordUsage(label, usage);
  } catch {
    // The stream's rate-limit events remain.
  } finally {
    clearTimeout(timer);
  }
}

function sessionFailureOutcome(failure: SessionFailure): TurnOutcome {
  if (failure.transient) return { kind: 'transient', reason: failure.reason.slice(0, 2_000) };
  return failed(new TurnFailure(failure.code, failure.reason));
}

function doneEvent(result: NonNullable<SessionOutcome['result']>, ok: boolean, turn: TurnAssignment): RunnerEvent {
  return {
    type: 'done',
    ok,
    costUsd: spendOf(result, turn)?.costUsd,
    numTurns: result.num_turns,
    durationMs: result.duration_ms,
  };
}

function lastMessageOf(result: SessionOutcome['result']): string | null {
  const text = result?.subtype === 'success' && typeof result.result === 'string' ? result.result.trim() : '';
  return text || null;
}

/** The pinned SDK reports a resumed session's cost cumulatively; this turn's spend is the difference. */
function spendOf(result: SessionOutcome['result'], turn: TurnAssignment): TurnResult['spend'] {
  if (!result) return null;
  return {
    costUsd: Math.max(0, Math.round((result.total_cost_usd - turn.run.priorSessionSpendUsd) * 1e6) / 1e6),
    sdkTurns: result.num_turns,
  };
}

/**
 * PRD.md, or INPUT.md for a run that started from an input and has no issue, so no PRD, yet.
 * A run with a `longtext` field keeps INPUT.md beside its PRD: the prompt points at the file for that value.
 * A turn that takes no PRD gets INPUT.md alone, also once the run has an issue.
 */
async function writeTaskSource(turn: TurnAssignment, work: string): Promise<string> {
  const earlier = changeDocumentFiles(turn);
  if (earlier.length) {
    const dir = join(work, CHANGE_DOCUMENTS_DIR);
    await mkdir(dir, { recursive: true });
    await Promise.all(earlier.map(({ name, content }) => writeFile(join(dir, name), content, 'utf8')));
  }
  const inputOnly = turn.prd === null || !takesPrd(turn);
  const longtext = turn.workflow.input?.fields.some((field) => field.type === 'longtext');
  if (turn.run.input !== null && (inputOnly || longtext)) {
    const inputPath = join(work, 'INPUT.md');
    await writeFile(inputPath, inputDocument(turn), 'utf8');
    if (inputOnly) return inputPath;
  }
  const prdPath = join(work, 'PRD.md');
  await writeFile(prdPath, turn.prd?.markdown ?? '(The server sent no PRD.)\n', 'utf8');
  return prdPath;
}

/** Written by the runner each turn, or kept by a rule of their own: never carried with the work files. */
const RUNNER_FILES = ['PRD.md', 'INPUT.md', 'SPEC.md', 'spec.md', 'ACCEPTED.md', RESULT_FILE, CHANGE_DOCUMENTS_DIR];

function withNotice(prompt: string, notice: string | null): string {
  return notice ? `${prompt}\n\n${notice}` : prompt;
}

function promptClone(clone: Clone) {
  return {
    key: clone.repository.key,
    path: clone.dir,
    mergeOrder: clone.repository.mergeOrder,
    withheldPaths: clone.repository.withheldPaths,
  };
}

function resumeInput(turn: TurnAssignment, clones: Clone[]): string {
  const decision = turn.repositoryDecision;
  const clone = decision?.added ? clones.find((candidate) => candidate.repository.key === decision.key) : undefined;
  const input = clone
    ? `Repository \`${clone.repository.key}\` is now cloned at \`${clone.dir}\`. Continue where you stopped.`
    : (turn.turn.inputText ?? 'Continue where you stopped.');
  return `${input}\n\n${RECLONED_NOTICE}`;
}

const RECLONED_NOTICE =
  'The repositories were cloned again from the pushed run branch: dependencies and build output are gone, so set the repositories up again before running anything. The branch may hold work that an interrupted attempt saved after the last thing you remember: read `git log` before redoing it.';

export const SUBAGENT_RUN_CONTROL_REFUSAL =
  'Only the main agent may call run-control tools; return what you need to the main agent instead.';

/** Paths and rule ids only, never the matched text. */
function scanBlockedPrompt(findings: string[]): string {
  return [
    'The secret scan blocked the push of your changes, so nothing was pushed. It flagged:',
    ...findings.map((finding) => `- ${finding}`),
    '',
    'Remove the secrets from these files (use configuration or placeholders, or delete files that must not be committed), then end your turn. You need not call submit_result again unless your result changed. A second block fails the run.',
  ].join('\n');
}

function readMarker(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
