import { BadRequestException, HttpException, HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { DEFAULT_WORKFLOW_ID, RepositoryMode, type WorkflowShape } from '@coredoc/core/agent-runner';
import { PrismaService } from '../../database/prisma.service.js';
import type { AgentRunSettings, CloudAgentRun, CloudAgentRunTurn, Prisma } from '../../generated/prisma/client.js';
import { GithubRepositoryResolver } from '../../libs/github/github-repository-resolver.service.js';
import { normalizeJiraBaseUrl } from '../delivery/jira-client.js';
import type { AutoContinueState } from './auto-continue.js';
import { CloudAgentRunAvailability } from './cloud-agent-run-availability.service.js';
import {
  CloudAgentRunDeliveryService,
  type RecordedPullRequest,
  recordedPullRequests,
} from './cloud-agent-run-delivery.service.js';
import { runRepositories } from './cloud-agent-run-implement.service.js';
import { CloudAgentRunIssueReader, JiraReadFailure, type ResolvedIssue } from './cloud-agent-run-issue-reader.js';
import {
  CloudAgentRunQuestionService,
  consultantIndexes,
  openSlotsOutside,
  teamEventPayload,
  undeliveredClosedBatch,
} from './cloud-agent-run-questions.service.js';
import { CloudAgentRunScopeService, type SpecContent } from './cloud-agent-run-scope.service.js';
import { REPOSITORY_LABEL_PREFIX, resolveSeeds, seedKeysFromLabels } from './cloud-agent-run-seeds.js';
import { CloudAgentRunSettingsService } from './cloud-agent-run-settings.service.js';
import { CloudAgentRunWorkflows, type WorkflowActor } from './cloud-agent-run-workflows.service.js';
import type { ListRunsQuery, StartRunInput } from './cloud-agent-runs.contract.js';
import { assignedConsultants } from './run-consultants.js';
import { parseRunInput } from './run-input.js';
import {
  cloudAgentRunError,
  CloudAgentRunErrorCode,
  fromColumn,
  isTerminalRunStatus,
  QuestionsPolicy,
  QuestionState,
  RunEventCode,
  RunFailureCode,
  RunPhase,
  RunStatus,
  RunTrigger,
  ScopeAcceptancePolicy,
  ServerEventType,
  SpecStatus,
  TERMINAL_RUN_STATUSES,
  TurnState,
} from './run-states.js';
import { createRun, type NewRun, promoteQueuedRuns } from './run-queue.js';
import {
  CLOUD_AGENT_RUNS_CLOCK,
  type Clock,
  lockCloudAgentRunCreation,
  MAX_EVENT_PAYLOAD_BYTES,
  systemClock,
  type Tx,
} from './run-store.js';
import { cancelRun, lockRun, queueTurn, setRunStatus } from './run-transitions.js';
import { deliversPullRequests, finalPhase, isGatedPhase, workflowOf } from './run-workflow.js';
import { isUniqueViolation } from '../../libs/coerce.js';

const PENDING_TURN_STATES = [TurnState.Queued, TurnState.Claimed];

/** Transactions under the creation lock wait for other creators, never for outside calls. */
const CREATION_TRANSACTION = { maxWait: 5_000, timeout: 10_000 };

const CHANGE_RUNS_CAP = 50;
const WAITING_SCAN = 500;

type RunWithTurn = CloudAgentRun & { turns: CloudAgentRunTurn[] };

export interface TriggeredIssue {
  id: string;
  key: string;
  summary: string | null;
  labels: string[];
}

type SeedOutcome = { seeds: string[]; failure?: { code: RunFailureCode; reason: string } };

@Injectable()
export class CloudAgentRunService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: CloudAgentRunSettingsService,
    private readonly jira: CloudAgentRunIssueReader,
    private readonly scope: CloudAgentRunScopeService,
    private readonly availability: CloudAgentRunAvailability,
    private readonly repositories: GithubRepositoryResolver,
    private readonly questions: CloudAgentRunQuestionService,
    private readonly delivery: CloudAgentRunDeliveryService,
    private readonly workflows: CloudAgentRunWorkflows,
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
  ) {}

  async start(workspaceId: string, actor: WorkflowActor, input: StartRunInput) {
    const actorId = actor.id;
    const settings = await this.startableSettings(workspaceId);
    const workflow = await this.workflows.startable(workspaceId, input.workflow, actor);
    if (workflow.repositories === RepositoryMode.None && input.repositoryKeys?.length) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.UnknownRepository,
        `Workflow "${workflow.id}" uses no repositories; start it without any`,
        HttpStatus.BAD_REQUEST,
      );
    }
    const runInput = startInput(workflow, input);
    const issue = input.issueKey ? await this.resolveIssue(workspaceId, input.issueKey) : null;
    const seeds = await this.manualSeeds(workspaceId, input.repositoryKeys ?? [], settings.maxRepositories);

    const runId = await this.createLocked(workspaceId, issue?.issueKey ?? null, async (tx) => {
      const ofIssue = issue
        ? await tx.cloudAgentRun.findFirst({
            where: { workspaceId, jiraIssueId: issue.issueId },
            select: { changeId: true },
          })
        : null;
      if (ofIssue) await this.refuseOpenRun(tx, workspaceId, ofIssue.changeId, issue?.issueKey ?? null);
      return this.createAndPromote(tx, workspaceId, settings, {
        jiraIssueId: issue?.issueId ?? null,
        issueKey: issue?.issueKey ?? null,
        issueTitle: issue?.title ?? null,
        input: runInput,
        displayTitle: input.displayTitle ?? titleFromInput(workflow, runInput),
        jiraConnectorId: issue?.jiraConnectorId ?? null,
        trigger: RunTrigger.Manual,
        startedBy: actorId,
        runOwnerId: actorId,
        workflow,
        scopeQuestionsPolicy: input.questionsPolicy ?? fromColumn(QuestionsPolicy, settings.scopeQuestionsPolicy),
        implementQuestionsPolicy:
          input.questionsPolicy ?? fromColumn(QuestionsPolicy, settings.implementQuestionsPolicy),
        scopeAcceptancePolicy:
          input.scopeAcceptancePolicy ??
          workflow.acceptance ??
          fromColumn(ScopeAcceptancePolicy, settings.scopeAcceptancePolicy),
        seeds,
        notes: input.notes,
      });
    });
    return this.detail(workspaceId, runId);
  }

  /** Policies and seeds come from the previous run; budgets and the model from current settings. */
  async rerun(workspaceId: string, actor: WorkflowActor, previousRunId: string) {
    const actorId = actor.id;
    const settings = await this.startableSettings(workspaceId);
    const previous = await this.prisma.cloudAgentRun.findFirst({ where: { id: previousRunId, workspaceId } });
    if (!previous) throw runNotFound();
    // The workflow as the runners define it now, not the previous run's copy.
    const workflow = await this.workflows.startable(workspaceId, previous.workflow, actor);
    const runInput = rerunInput(workflow, previous);

    const runId = await this.createLocked(workspaceId, previous.issueKey, async (tx) => {
      const current = await tx.cloudAgentRun.findUniqueOrThrow({
        where: { id: previous.id },
        // The change as it is under the lock: an attach may have moved it since the read above.
        select: { status: true, changeId: true },
      });
      if (!isTerminalRunStatus(current.status)) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.RunNotTerminal,
          'Only a done, failed or cancelled run can be re-run',
        );
      }
      await this.refuseOpenRun(tx, workspaceId, current.changeId, previous.issueKey);
      return this.createAndPromote(tx, workspaceId, settings, {
        jiraIssueId: previous.jiraIssueId,
        issueKey: previous.issueKey,
        issueTitle: previous.issueTitle,
        input: runInput,
        displayTitle: previous.displayTitle,
        jiraConnectorId: previous.jiraConnectorId,
        trigger: RunTrigger.Rerun,
        startedBy: actorId,
        runOwnerId: actorId,
        previousRunId: previous.id,
        changeId: current.changeId,
        workflow,
        scopeQuestionsPolicy: fromColumn(QuestionsPolicy, previous.scopeQuestionsPolicy),
        implementQuestionsPolicy: fromColumn(QuestionsPolicy, previous.implementQuestionsPolicy),
        scopeAcceptancePolicy: fromColumn(ScopeAcceptancePolicy, previous.scopeAcceptancePolicy),
        seeds: previous.seeds,
        notes: previous.notes,
      });
    });
    return this.detail(workspaceId, runId);
  }

  /**
   * Only when the issue never had a run of that workflow in this workspace: the label starts the
   * default workflow, a status the workflow it is configured for. Invalid seed labels create the
   * run `failed`, so the trigger never retries it.
   */
  async createFromJira(
    workspaceId: string,
    settings: AgentRunSettings & { runOwnerId: string },
    jiraConnectorId: string,
    issue: TriggeredIssue,
    workflowId: string = DEFAULT_WORKFLOW_ID,
    trigger: RunTrigger.JiraLabel | RunTrigger.JiraStatus = RunTrigger.JiraLabel,
  ): Promise<boolean> {
    // Without a runner that has the workflow, the next tick tries again.
    const workflow = await this.workflows.shape(workspaceId, workflowId);
    if (!workflow) return false;
    const outcome: SeedOutcome =
      workflow.repositories === RepositoryMode.None
        ? { seeds: [] }
        : await this.labelSeeds(workspaceId, seedKeysFromLabels(issue.labels), settings.maxRepositories);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockCloudAgentRunCreation(tx, workspaceId);
        const existing = await tx.cloudAgentRun.findFirst({
          where: { workspaceId, jiraIssueId: issue.id, workflow: workflowId },
          select: { id: true },
        });
        if (existing) return false;
        await this.createAndPromote(tx, workspaceId, settings, {
          jiraIssueId: issue.id,
          issueKey: issue.key,
          issueTitle: issue.summary,
          jiraConnectorId,
          trigger,
          startedBy: null,
          runOwnerId: settings.runOwnerId,
          workflow,
          scopeQuestionsPolicy: fromColumn(QuestionsPolicy, settings.scopeQuestionsPolicy),
          implementQuestionsPolicy: fromColumn(QuestionsPolicy, settings.implementQuestionsPolicy),
          // The workspace's acceptance policy was chosen for the label's workflow; a run nobody
          // started, of another workflow, never goes past its proposal without a person.
          scopeAcceptancePolicy:
            trigger === RunTrigger.JiraStatus
              ? ScopeAcceptancePolicy.Required
              : (workflow.acceptance ?? fromColumn(ScopeAcceptancePolicy, settings.scopeAcceptancePolicy)),
          ...outcome,
        });
        return true;
      }, CREATION_TRANSACTION);
    } catch (error) {
      // The partial unique index backs the locked check up.
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  /** The caller has checked that runs may start. */
  async promote(workspaceId: string, settings: AgentRunSettings): Promise<string[]> {
    return this.prisma.$transaction(async (tx) => {
      await lockCloudAgentRunCreation(tx, workspaceId);
      return promoteQueuedRuns(tx, workspaceId, settings, this.now());
    }, CREATION_TRANSACTION);
  }

  /** `ownerId` narrows the list to the runs that member owns. */
  async list(
    workspaceId: string,
    { limit, offset, workflow, status, author, epic, q }: ListRunsQuery,
    ownerId?: string,
  ) {
    const rows = await this.prisma.cloudAgentRun.findMany({
      where: {
        workspaceId,
        ...(workflow ? { workflow } : {}),
        ...(status ? { status: { in: status } } : {}),
        ...(author ? { startedBy: author } : {}),
        ...(ownerId ? { runOwnerId: ownerId } : {}),
        ...(epic ? { epicKey: epic } : {}),
        ...(q ? { OR: runSearch(q) } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      skip: offset,
      include: { turns: { where: { state: { in: PENDING_TURN_STATES } }, take: 1 } },
    });
    const page = rows.slice(0, limit);
    const owners = await this.memberEmails(
      workspaceId,
      page.map((run) => run.runOwnerId),
    );
    return {
      runs: page.map((run) => this.project(run, owners)),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }

  /**
   * The runs waiting at a gate the actor may act on, newest first: a proposal to review, or a
   * question with a part left for the team. A question only its consultant has left to answer is not
   * waiting on the actor. `yours` marks the runs the actor owns; `mine` leaves only those.
   */
  async waitingOn(workspaceId: string, actor: WorkflowActor, limit: number, offset: number, mine = false) {
    const responds = await this.workflows.responds(workspaceId, actor);
    // ponytail: the responder rule is applied in memory to the newest WAITING_SCAN waiting runs;
    // move it into the query if a workspace ever holds more than that at its gates.
    const atGate = await this.prisma.cloudAgentRun.findMany({
      where: {
        workspaceId,
        status: { in: [RunStatus.AwaitingAnswer, RunStatus.AwaitingScopeAcceptance] },
        ...(mine ? { runOwnerId: actor.id } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: WAITING_SCAN,
      include: { turns: { where: { state: { in: PENDING_TURN_STATES } }, take: 1 } },
    });
    const respondable = atGate.filter((run) => responds(run.workflow));
    const open = await this.prisma.cloudAgentRunQuestion.findMany({
      where: { workspaceId, runId: { in: respondable.map((run) => run.id) }, state: QuestionState.Open },
    });
    const consultantsOnly = new Set(
      open.filter((row) => openSlotsOutside(row, consultantIndexes(row)) === 0).map((row) => row.runId),
    );
    const waiting = respondable.filter((run) => !consultantsOnly.has(run.id));
    const page = waiting.slice(offset, offset + limit);
    const owners = await this.memberEmails(
      workspaceId,
      page.map((run) => run.runOwnerId),
    );
    return {
      runs: page.map((run) => ({ ...this.project(run, owners), yours: run.runOwnerId === actor.id })),
      nextOffset: waiting.length > offset + limit ? offset + limit : null,
      // The scan stopped at its cap: older runs at a gate were not looked at.
      truncated: atGate.length === WAITING_SCAN,
    };
  }

  /** `viewerRole` is the reader's workspace role; without it a proposal's rules come without their wording. */
  async detail(workspaceId: string, runId: string, viewerRole?: string) {
    const run = await this.prisma.cloudAgentRun.findFirst({
      where: { id: runId, workspaceId },
      include: { turns: { where: { state: { in: PENDING_TURN_STATES } }, take: 1 } },
    });
    if (!run) throw runNotFound();
    const questions = await this.questions.forRun(workspaceId, run.id);
    const changeRuns = await this.changeRuns(run);
    return {
      ...this.project(run, await this.memberEmails(workspaceId, [run.runOwnerId])),
      issueUrl: await this.issueUrl(run),
      seeds: run.seeds,
      repositories: run.repositories,
      droppedSeeds: run.droppedSeeds,
      assumptions: run.assumptions,
      result: run.result,
      pullRequests: run.pullRequests,
      jiraOutcome: run.jiraOutcome,
      latestSpec: await this.scope.latest(workspaceId, run.id, viewerRole),
      resultDocuments: await this.scope.resultDocuments(workspaceId, run.id),
      changeRuns,
      epic: await this.epic(run),
      // Of the other runs only: the run's own are `latestSpec` and `resultDocuments`.
      changeDocuments: await this.scope.documentsOf(
        workspaceId,
        changeRuns.map((other) => other.id),
      ),
      consultants: await assignedConsultants(this.prisma, workspaceId, run.id),
      openQuestion: questions.find((question) => question.state === QuestionState.Open) ?? null,
      questions,
    };
  }

  /**
   * The epic of the run's issue: its stories as the newest accepted plan lists them, or those that have
   * runs when there is none, each with its runs, their pull requests and the deviations recorded against it.
   */
  private async epic(run: CloudAgentRun) {
    const { workspaceId, epicKey } = run;
    if (epicKey === null) return null;
    const plan = await this.scope.epicSpecification(workspaceId, epicKey);
    const rows = await this.prisma.cloudAgentRun.findMany({
      where: { workspaceId, epicKey },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: CHANGE_RUNS_CAP,
      select: {
        id: true,
        issueKey: true,
        issueTitle: true,
        displayTitle: true,
        workflowShape: true,
        status: true,
        failureCode: true,
        createdAt: true,
        branch: true,
        repositories: true,
        pullRequests: true,
      },
    });
    const storyOfBranch = new Map(rows.map(({ branch, issueKey }) => [branch, issueKey]));
    const runs = rows.map(({ workflowShape, createdAt, branch, repositories, issueTitle, ...row }) => {
      const { title, labels } = workflowOf({ workflowShape });
      const bases = new Map(runRepositories({ repositories }).map(({ key, baseBranch }) => [key, baseBranch ?? null]));
      return {
        ...row,
        workflow: { title, labels },
        createdAt: createdAt.toISOString(),
        pullRequests: recordedPullRequests(row).map(({ repository, number, url, state }) => ({
          repository,
          number,
          url,
          state,
          // The story whose run branch this pull request opens into; null for any other base.
          stackedOn: storyOfBranch.get(bases.get(repository) ?? '') ?? null,
        })),
      };
    });
    const accepted = await this.prisma.cloudAgentRunSpecVersion.findMany({
      where: { workspaceId, runId: { in: rows.map(({ id }) => id) }, status: SpecStatus.Accepted },
      orderBy: [{ runId: 'asc' }, { version: 'desc' }],
      distinct: ['runId'],
      select: { runId: true, content: true },
    });
    const deviations = accepted.flatMap(({ runId, content }) =>
      ((content as unknown as SpecContent).epicDeviations ?? []).map((deviation) => ({ runId, ...deviation })),
    );
    // Every run of the epic, not the newest shown above: a story whose runs are older than those is not ready again.
    const states = await this.prisma.cloudAgentRun.groupBy({
      by: ['issueKey', 'status'],
      where: { workspaceId, epicKey },
    });
    const started = new Set(states.map(({ issueKey }) => issueKey));
    const done = new Set(states.filter(({ status }) => status === RunStatus.Done).map(({ issueKey }) => issueKey));
    const titles = new Map(rows.map(({ issueKey, issueTitle }) => [issueKey, issueTitle]));
    const keys = plan
      ? plan.stories.map(({ key }) => key)
      : [...new Set(rows.map(({ issueKey }) => issueKey))].filter((key): key is string => !!key && key !== epicKey);
    return {
      key: epicKey,
      planRun: plan ? { id: plan.run.id, version: plan.version } : null,
      stories: keys.map((key) => {
        const planned = plan?.stories.find((story) => story.key === key);
        return {
          key,
          title: titles.get(key) ?? null,
          dependsOn: planned?.dependsOn ?? [],
          // A story of the plan that never had a run and whose dependencies each have a run that is done.
          ready: !!planned && !started.has(key) && planned.dependsOn.every((dependency) => done.has(dependency)),
          runs: runs.filter(({ issueKey }) => issueKey === key),
          deviations: deviations
            .filter(({ stories }) => stories.includes(key))
            .map(({ runId, text }) => ({ runId, text })),
        };
      }),
      otherRuns: runs.filter(({ id, issueKey }) => id !== plan?.run.id && (!issueKey || !keys.includes(issueKey))),
    };
  }

  /** The other runs of the run's change, newest first, with what names each of them and its documents. */
  private async changeRuns(run: CloudAgentRun) {
    const rows = await this.prisma.cloudAgentRun.findMany({
      where: { workspaceId: run.workspaceId, changeId: run.changeId, id: { not: run.id } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: CHANGE_RUNS_CAP,
      select: {
        id: true,
        issueKey: true,
        displayTitle: true,
        workflowShape: true,
        status: true,
        failureCode: true,
        createdAt: true,
      },
    });
    return rows.map(({ workflowShape, createdAt, ...row }) => {
      const { title, labels } = workflowOf({ workflowShape });
      return { ...row, workflow: { title, labels }, createdAt: createdAt.toISOString() };
    });
  }

  private async issueUrl(run: CloudAgentRun): Promise<string | null> {
    const connector = await this.prisma.deliveryConnector.findFirst({
      where: {
        workspaceId: run.workspaceId,
        provider: 'jira',
        ...(run.jiraConnectorId ? { id: run.jiraConnectorId } : {}),
      },
      orderBy: { createdAt: 'asc' },
      select: { baseUrl: true },
    });
    if (!connector?.baseUrl || run.issueKey === null) return null;
    try {
      return `${normalizeJiraBaseUrl(connector.baseUrl)}/browse/${encodeURIComponent(run.issueKey)}`;
    } catch {
      return null;
    }
  }

  /** A raw update: `@updatedAt` would move the time the consultant page shows as the run's last change. */
  async rename(workspaceId: string, runId: string, displayTitle: string | null) {
    const count = await this.prisma.$executeRaw`
      UPDATE cloud_agent_runs SET display_title = ${displayTitle}
      WHERE id = ${runId}::uuid AND workspace_id = ${workspaceId}::uuid`;
    if (count === 0) throw runNotFound();
    return this.detail(workspaceId, runId);
  }

  async specs(workspaceId: string, runId: string, viewerRole?: string) {
    const run = await this.prisma.cloudAgentRun.findFirst({ where: { id: runId, workspaceId }, select: { id: true } });
    if (!run) throw runNotFound();
    return { versions: await this.scope.versions(workspaceId, runId, viewerRole) };
  }

  async resultDocuments(workspaceId: string, runId: string) {
    const run = await this.prisma.cloudAgentRun.findFirst({ where: { id: runId, workspaceId }, select: { id: true } });
    if (!run) throw runNotFound();
    return { versions: await this.scope.resultDocumentVersions(workspaceId, runId) };
  }

  async acceptScope(workspaceId: string, runId: string, version: number, actor: WorkflowActor) {
    await this.scope.acceptLatest(workspaceId, runId, version, actor);
    return this.detail(workspaceId, runId, actor.role);
  }

  async reviseScope(workspaceId: string, runId: string, version: number, actor: WorkflowActor, markdown: string) {
    await this.scope.reviseLatest(workspaceId, runId, version, actor, markdown);
    return this.detail(workspaceId, runId, actor.role);
  }

  async requestScopeChanges(workspaceId: string, runId: string, version: number, actor: WorkflowActor, text: string) {
    await this.scope.requestChanges(workspaceId, runId, version, actor.id, text);
    return this.detail(workspaceId, runId, actor.role);
  }

  /**
   * A failed run goes on in the phase it failed in; a done run goes back to the workflow's final
   * phase with the person's review feedback. So does a delivery failure with text, and any
   * delivery failure of a workflow that delivers no pull requests: a delivery turn would open them.
   * Each continuation gets a fresh allowance from the current settings.
   */
  async continueRun(workspaceId: string, runId: string, actor: WorkflowActor, text: string) {
    const actorId = actor.id;
    const settings = await this.startableSettings(workspaceId);
    const seen = await this.prisma.cloudAgentRun.findFirst({ where: { id: runId, workspaceId } });
    if (!seen) throw runNotFound();
    await this.workflows.assertAllowed(workspaceId, seen.workflow, actor);
    await this.workflows.assertAvailable(workspaceId, workflowOf(seen));
    if (seen.status !== RunStatus.Failed && seen.status !== RunStatus.Done) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.RunNotContinuable,
        'Only a failed or done run can be continued; re-run a cancelled one',
      );
    }
    if (seen.status === RunStatus.Done && !text) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.TextRequired,
        'Say what to change in the pull requests',
        HttpStatus.BAD_REQUEST,
      );
    }
    // Any run with recorded pull requests, failed ones too: work pushed after a merge would reach none.
    // GitHub is read outside the transaction; the lock then checks the run has not moved since.
    let closed: RecordedPullRequest[];
    try {
      closed = await this.delivery.closedPullRequests(seen);
    } catch (error) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.GithubUnavailable,
        `GitHub could not confirm the run's pull requests: ${(error as Error).message}`,
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    if (closed.length) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.PullRequestClosed,
        `${closed.map((pull) => pull.url).join(', ')} ${closed.length === 1 ? 'is' : 'are'} merged or closed; start a new run instead`,
      );
    }

    await this.reopen(seen, settings, { by: actorId, text });
    return this.detail(workspaceId, runId);
  }

  /**
   * Continues a delivered run without a person, on what its pull requests show (failed checks, a review
   * that requests changes). False when the run moved meanwhile or cannot start now; the next poll decides again.
   */
  async continueAutomatically(seen: CloudAgentRun, text: string, autoContinue: AutoContinueState): Promise<boolean> {
    try {
      const settings = await this.startableSettings(seen.workspaceId);
      await this.workflows.assertAvailable(seen.workspaceId, workflowOf(seen));
      await this.reopen(seen, settings, { by: null, text, autoContinue });
      return true;
    } catch (error) {
      if (error instanceof HttpException) return false;
      throw error;
    }
  }

  /** Under the creation lock: a reopened run counts as an open one, like a started run. */
  private async reopen(
    seen: CloudAgentRun,
    settings: AgentRunSettings,
    continued: { by: string | null; text: string; autoContinue?: AutoContinueState },
  ): Promise<void> {
    const { workspaceId, id: runId } = seen;
    const { by, text } = continued;
    await this.createLocked(workspaceId, seen.issueKey, async (tx) => {
      const run = await lockRun(tx, workspaceId, runId);
      if (!run) throw runNotFound();
      if (run.status !== seen.status || run.continuations !== seen.continuations) {
        throw cloudAgentRunError(CloudAgentRunErrorCode.RunStateConflict, 'The run changed; reload it and try again');
      }
      await this.refuseOpenRun(tx, workspaceId, run.changeId, run.issueKey);
      const newer = await tx.cloudAgentRun.findFirst({
        where: { workspaceId, changeId: run.changeId, runOrdinal: { gt: run.runOrdinal } },
        select: { id: true },
      });
      if (newer) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.RunSuperseded,
          `${run.issueKey ?? 'This change'} has a newer run; continue that one instead`,
        );
      }

      const at = this.now();
      const phase =
        run.status === RunStatus.Done || (run.phase === RunPhase.Delivery && (text || !deliversPullRequests(run)))
          ? finalPhase(workflowOf(run))
          : run.phase;
      // Queued like a new run: promotion starts it in its phase, with the started transition.
      const updated = await setRunStatus(
        tx,
        run,
        RunStatus.Queued,
        at,
        {
          phase,
          queuedAt: at,
          finishedAt: null,
          failureCode: null,
          failureReason: null,
          continuations: run.continuations + 1,
          maxSpendUsd: run.spendUsd + settings.maxSpendUsd,
          maxActiveSeconds: run.activeSeconds + settings.maxActiveSeconds,
          unknownSpendTurns: 0,
          outcomeLessCount: 0,
          jiraOutcome: {},
          ...(continued.autoContinue ? { autoContinue: continued.autoContinue } : {}),
        },
        [
          {
            type: ServerEventType.RunEvent,
            payload: continuedPayload(
              {
                code: RunEventCode.Continued,
                // Null: continued by the server, on what the pull requests show.
                by,
                // The reopened run clears these; the timeline keeps how it had ended.
                from: run.status,
                failureCode: run.failureCode,
                failureReason: run.failureReason && byteCut(run.failureReason, 4 * 1024),
                finishedAt: run.finishedAt?.toISOString() ?? null,
              },
              text,
            ),
          },
        ],
      );
      // The answers people saved on a batch that was closed with the run, or handed over in a turn that never ran:
      // the agent gets them with the continuation.
      const closed = phase === RunPhase.Delivery ? null : await undeliveredClosedBatch(tx, run);
      const input =
        phase === RunPhase.Delivery ? null : continuationInput(run, isGatedPhase(run, phase), text, by === null);
      const turnId = await queueTurn(tx, updated, phase, input && closed ? `${input}\n\n${closed.text}` : input, at);
      if (closed && turnId) {
        await tx.cloudAgentRunQuestion.update({ where: { id: closed.id }, data: { resumeTurnId: turnId } });
      }
      await promoteQueuedRuns(tx, workspaceId, settings, at);
      return run.id;
    });
  }

  async cancel(workspaceId: string, runId: string) {
    await this.prisma.$transaction(async (tx) => {
      const run = await lockRun(tx, workspaceId, runId);
      if (!run) throw runNotFound();
      if (isTerminalRunStatus(run.status)) {
        throw cloudAgentRunError(CloudAgentRunErrorCode.RunTerminal, 'This run has already ended');
      }
      await cancelRun(tx, run, this.now());
    });
    return this.detail(workspaceId, runId);
  }

  async events(workspaceId: string, runId: string, after: number, limit: number) {
    const run = await this.prisma.cloudAgentRun.findFirst({
      where: { id: runId, workspaceId },
      select: { id: true, lastEventSeq: true },
    });
    if (!run) throw runNotFound();
    const events = await this.prisma.cloudAgentRunEvent.findMany({
      where: { runId, seq: { gt: after } },
      orderBy: { seq: 'asc' },
      take: limit,
      select: { seq: true, turnId: true, type: true, payload: true, truncated: true, createdAt: true },
    });
    return {
      events: events.map((event) => ({
        ...event,
        payload: teamEventPayload(event.type, event.payload),
        createdAt: event.createdAt.toISOString(),
      })),
      lastSeq: run.lastEventSeq,
    };
  }

  private async startableSettings(workspaceId: string): Promise<AgentRunSettings> {
    const settings = await this.settings.get(workspaceId);
    if (!settings.enabled) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.AgentRunsDisabled,
        'Agent runs are not enabled for this workspace',
        HttpStatus.BAD_REQUEST,
      );
    }
    const availability = await this.availability.check(workspaceId, settings);
    if (!availability.available) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.AgentRunsUnavailable,
        `Agent runs cannot start: ${availability.reasons.map((reason) => reason.message).join(' ')}`,
        HttpStatus.BAD_REQUEST,
      );
    }
    return settings;
  }

  private async createLocked(workspaceId: string, issueKey: string | null, create: (tx: Tx) => Promise<string>) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockCloudAgentRunCreation(tx, workspaceId);
        return create(tx);
      }, CREATION_TRANSACTION);
    } catch (error) {
      // The partial unique index backs the locked check up.
      if (isUniqueViolation(error)) throw activeRunExists(issueKey);
      throw error;
    }
  }

  private async refuseOpenRun(tx: Tx, workspaceId: string, changeId: string, issueKey: string | null) {
    const open = await tx.cloudAgentRun.findFirst({
      where: { workspaceId, changeId, status: { notIn: [...TERMINAL_RUN_STATUSES] } },
      select: { id: true },
    });
    if (open) throw activeRunExists(issueKey);
  }

  private async createAndPromote(tx: Tx, workspaceId: string, settings: AgentRunSettings, input: NewRun) {
    const at = this.now();
    const run = await createRun(tx, workspaceId, settings, input, at);
    if (!input.failure) await promoteQueuedRuns(tx, workspaceId, settings, at);
    return run.id;
  }

  /** A manual start's repository keys: unknown, ambiguous or too many refuse; ineligible ones wait for scope review. */
  private async manualSeeds(workspaceId: string, keys: string[], cap: number): Promise<string[]> {
    if (keys.length === 0) return [];
    const resolution = resolveSeeds(keys, await this.repositories.eligibility(workspaceId), cap);
    if (resolution.status === 'too_many') {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.TooManyRepositories,
        `${resolution.count} repositories were named; a run allows ${cap}`,
        HttpStatus.BAD_REQUEST,
      );
    }
    if (resolution.status !== 'ok') {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.UnknownRepository,
        resolution.status === 'unknown'
          ? `${resolution.key} names no workspace repository`
          : `${resolution.key} matches more than one workspace repository`,
        HttpStatus.BAD_REQUEST,
      );
    }
    return resolution.seeds;
  }

  /** `coredoc-repo:` labels: an unknown, ambiguous or ineligible one, or too many, fail the run at creation. */
  private async labelSeeds(workspaceId: string, keys: string[], cap: number): Promise<SeedOutcome> {
    if (keys.length === 0) return { seeds: [] };
    const resolution = resolveSeeds(keys, await this.repositories.eligibility(workspaceId), cap);
    const label = (key: string) => `${REPOSITORY_LABEL_PREFIX}${key}`;
    const invalid = (reason: string): SeedOutcome => ({
      seeds: [],
      failure: { code: RunFailureCode.InvalidRepositoryLabel, reason },
    });
    switch (resolution.status) {
      case 'too_many':
        return {
          seeds: [],
          failure: {
            code: RunFailureCode.TooManyRepositories,
            reason: `${resolution.count} repository labels are set; a run allows ${cap}.`,
          },
        };
      case 'unknown':
        return invalid(`Label ${label(resolution.key)} names no workspace repository.`);
      case 'ambiguous':
        return invalid(`Label ${label(resolution.key)} matches more than one workspace repository.`);
      case 'ok': {
        const [ineligible] = resolution.ineligible;
        return ineligible
          ? invalid(`Label ${label(ineligible.key)} names a repository that is not eligible (${ineligible.reason}).`)
          : { seeds: resolution.seeds };
      }
    }
  }

  /** Missing, invisible to the connector or outside its configured projects is `ISSUE_NOT_READABLE`. */
  private async resolveIssue(workspaceId: string, issueKey: string): Promise<ResolvedIssue> {
    try {
      return await this.jira.resolveIssue(workspaceId, issueKey);
    } catch (error) {
      if (!(error instanceof JiraReadFailure)) throw error;
      if (error.code === RunFailureCode.JiraError) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.JiraUnavailable,
          'Jira kept failing; try again shortly',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      throw cloudAgentRunError(CloudAgentRunErrorCode.IssueNotReadable, error.message, HttpStatus.BAD_REQUEST);
    }
  }

  private async memberEmails(workspaceId: string, userIds: string[]): Promise<Map<string, string>> {
    const members = await this.prisma.workspaceMember.findMany({
      where: { workspaceId, userId: { in: [...new Set(userIds)] } },
      select: { userId: true, email: true },
    });
    return new Map(members.map((member) => [member.userId, member.email]));
  }

  private project(run: RunWithTurn, emails: Map<string, string>) {
    const turn = run.turns[0];
    return {
      id: run.id,
      workflow: workflowOf(run),
      notes: run.notes,
      issueKey: run.issueKey,
      input: run.input as Record<string, string> | null,
      displayTitle: run.displayTitle,
      status: run.status,
      phase: run.phase,
      trigger: run.trigger,
      startedBy: run.startedBy,
      previousRunId: run.previousRunId,
      changeId: run.changeId,
      epicKey: run.epicKey,
      runOwner: { userId: run.runOwnerId, email: emails.get(run.runOwnerId) ?? null },
      scopeQuestionsPolicy: run.scopeQuestionsPolicy,
      implementQuestionsPolicy: run.implementQuestionsPolicy,
      scopeAcceptancePolicy: run.scopeAcceptancePolicy,
      model: run.model,
      branch: run.branch,
      seeds: run.seeds,
      failureCode: run.failureCode,
      failureReason: run.failureReason,
      continuations: run.continuations,
      spend: { usd: run.spendUsd, maxUsd: run.maxSpendUsd, unknownTurns: run.unknownSpendTurns },
      currentTurn: turn
        ? {
            id: turn.id,
            kind: turn.kind,
            state: turn.state,
            ordinal: turn.ordinal,
            attempt: turn.attempts,
            queuedAt: turn.createdAt.toISOString(),
            claimedAt: turn.claimedAt?.toISOString() ?? null,
          }
        : null,
      createdAt: run.createdAt.toISOString(),
      startedAt: run.startedAt?.toISOString() ?? null,
      finishedAt: run.finishedAt?.toISOString() ?? null,
    };
  }
}

/**
 * A payload over the event cap would be replaced by a bare preview, losing the fields the timeline
 * needs, so the text is cut until it fits. The turn input keeps the whole text.
 */
function continuedPayload(fields: Record<string, unknown>, text: string): Record<string, unknown> {
  for (let budget = MAX_EVENT_PAYLOAD_BYTES; ; budget = Math.floor(budget / 2)) {
    const payload = { ...fields, text: byteCut(text, budget) };
    if (budget === 0 || Buffer.byteLength(JSON.stringify(payload), 'utf8') <= MAX_EVENT_PAYLOAD_BYTES) return payload;
  }
}

/** At most `bytes` of UTF-8 on a character boundary, marked when cut. */
function byteCut(text: string, bytes: number): string {
  const encoded = Buffer.from(text, 'utf8');
  if (encoded.length <= bytes) return text;
  return `${encoded.subarray(0, bytes).toString('utf8').replace(/�+$/, '')} […]`;
}

/** Server-written: what stopped the run, the person's text, and how the phase ends. */
function continuationInput(
  run: Pick<CloudAgentRun, 'status' | 'failureCode' | 'failureReason' | 'pullRequests'>,
  gated: boolean,
  text: string,
  automatic = false,
): string {
  if (automatic) {
    const pulls = recordedPullRequests(run).map((pull) => pull.url);
    return `This run was continued automatically after it was delivered, because of what its pull requests show:\n\n${text}\n\nRead the checks and the review with read_pr_feedback, make the changes in the run branch and call submit_result again. Its pull requests are open and are updated, not reopened: ${pulls.join(', ')}.`;
  }
  const stopped =
    run.status === RunStatus.Done
      ? 'was delivered'
      : run.failureCode === RunFailureCode.IncompleteResult
        ? `delivered a partial result. Acceptance criteria not met: ${run.failureReason ?? 'none were listed'}`
        : `failed (${run.failureCode ?? 'unknown'}): ${run.failureReason ?? 'no reason was recorded'}`;
  const pulls = recordedPullRequests(run).map((pull) => pull.url);
  const message = text ? `\n\nTheir message:\n\n${text}` : '\n\nContinue where you stopped.';
  const closing = gated
    ? 'Finish the specification and call propose_scope.'
    : pulls.length
      ? `Make the changes in the run branch and call submit_result again. Its pull requests are open and are updated, not reopened: ${pulls.join(', ')}. read_pr_feedback reads the review comments on them.`
      : 'Finish the work and call submit_result.';
  return `A person continued this run after it ${stopped}.${message}\n\n${closing}`;
}

/**
 * What a new run keeps of the request's `input`: a workflow that declares none starts from an issue
 * and takes none; one that declares an input starts from it, from an issue, or from both. One that
 * takes no PRD needs its input, since that is its only task source.
 */
function startInput(workflow: WorkflowShape, input: StartRunInput): Record<string, string> | null {
  if (!workflow.input) {
    if (input.input) throw new BadRequestException(`Workflow "${workflow.id}" takes no input`);
    if (!input.issueKey) throw new BadRequestException('issueKey must be a string');
    return null;
  }
  if (!input.input && input.issueKey) {
    if (workflow.prd === false) {
      throw new BadRequestException(`Workflow "${workflow.id}" takes no PRD, so it starts from its input`);
    }
    return null;
  }
  const parsed = parseRunInput(workflow.input, input.input ?? {});
  if ('errors' in parsed) throw new BadRequestException(parsed.errors[0]);
  return parsed.values;
}

/** The value of the field the workflow marks as the title. Only a `text` is one line, whatever a runner advertises. */
function titleFromInput(workflow: WorkflowShape, values: Record<string, string> | null): string | null {
  const field = workflow.input?.fields.find(({ title, type }) => title && type === 'text');
  return (field && values?.[field.name]?.slice(0, 255)) ?? null;
}

/**
 * A run that has its issue starts from it again, whatever its input was. One without an issue starts
 * from its input alone, so the input must still be what the workflow takes.
 */
function rerunInput(workflow: WorkflowShape, previous: CloudAgentRun): Record<string, string> | null {
  const stored = previous.input as Record<string, string> | null;
  if (previous.jiraIssueId !== null) {
    if (workflow.prd === false && stored === null) {
      throw new BadRequestException(
        `Workflow "${workflow.id}" takes no PRD, so a run that has no input cannot be re-run; start a new run`,
      );
    }
    return stored;
  }
  if (!workflow.input) {
    throw new BadRequestException(
      `Workflow "${workflow.id}" no longer takes an input, so a run without an issue cannot be re-run; start a new run`,
    );
  }
  const parsed = parseRunInput(workflow.input, stored ?? {});
  if ('errors' in parsed) {
    throw new BadRequestException(
      `This run’s input no longer fits workflow "${workflow.id}" (${parsed.errors.join('; ')}); start a new run`,
    );
  }
  return parsed.values;
}

function activeRunExists(issueKey: string | null) {
  return cloudAgentRunError(
    CloudAgentRunErrorCode.ActiveRunExists,
    `${issueKey ?? 'This change'} already has an active agent run`,
  );
}

/**
 * Prisma's `contains` on PostgreSQL is an ILIKE that does not escape its value, so `%` and `_` would
 * match anything; backslash is the default LIKE escape.
 */
function runSearch(text: string): Prisma.CloudAgentRunWhereInput[] {
  const contains = text.replace(/[\\%_]/g, (character) => `\\${character}`);
  const filter = { contains, mode: 'insensitive' } as const;
  return [{ issueKey: filter }, { displayTitle: filter }, { issueTitle: filter }];
}

function runNotFound() {
  return cloudAgentRunError(CloudAgentRunErrorCode.RunNotFound, 'Agent run not found', HttpStatus.NOT_FOUND);
}
