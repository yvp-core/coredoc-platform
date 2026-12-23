import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import type { DocumentImage, ProposeScope, TurnAssignment } from '@coredoc/core/agent-runner';
import { INTENT_CONFIG, type IntentConfig, configFromEnv } from '../../config/app-config.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { CloudAgentRun, CloudAgentRunSpecVersion, Prisma } from '../../generated/prisma/client.js';
import { INTENT_REVIEWER_ROLES } from '../../mcp/intent-auth.js';
import { visibleItems } from '../intent/intent-access.js';
import { isIntentEnabled } from '../intent/intent-enabled.guard.js';
import { IntentReviewOutcome } from '../intent/intent-review.plan.js';
import { IntentReviewService } from '../intent/intent-review.service.js';
import {
  type AppliedIntentReview,
  type IntentReviewSubject,
  intentReviewInput,
  parseProposedIntentReview,
  type ProposedIntentReview,
} from './run-intent-review.js';
import { GithubApiError } from '../../libs/github/github-client.js';
import type { resolveGithubRepository } from '../../libs/github/github-repository.js';
import { GithubRepositoryResolver } from '../../libs/github/github-repository-resolver.service.js';
import { GITHUB_CLIENT_FACTORY, type GithubClientFactory } from '../delivery/github-importer.service.js';
import { connectorClient, defaultGithubFactory, transientGithub } from './github-connector-client.js';
import { withRetries } from './retry.js';
import {
  cloudAgentRunError,
  CloudAgentRunErrorCode,
  isTerminalRunStatus,
  QUESTION_PARKS_ITS_TURN,
  RunEventCode,
  RunStatus,
  RunTrigger,
  ScopeAcceptancePolicy,
  ServerEventType,
  SpecStatus,
} from './run-states.js';
import { CLOUD_AGENT_RUNS_CLOCK, type Clock, systemClock, type Tx } from './run-store.js';
import { endWithoutDelivery, lockRun, queueTurn, setRunStatus } from './run-transitions.js';
import { phaseAfter, usesRepositories, workflowOf } from './run-workflow.js';

/** In bytes; the contract caps characters. */
export const MAX_SPEC_MARKDOWN_BYTES = 256 * 1024;

/** Rows people do not review as proposals: the running turn's draft and a result's document. */
const NOT_A_PROPOSAL = [SpecStatus.Draft, SpecStatus.Result];

const RESULT_DOCUMENT = { version: true, phase: true, title: true, proposedAt: true } as const;
const CHANGE_DOCUMENTS_CAP = 100;
const EARLIER_RUNS_CAP = 50;
/** What a turn assignment carries of its change's earlier documents: one run's largest proposal and result always fit. */
export const TURN_CHANGE_DOCUMENTS_CAP = 10;
export const TURN_CHANGE_DOCUMENTS_BYTES = 2 * MAX_SPEC_MARKDOWN_BYTES;

export interface SpecRepository {
  key: string;
  reason: string;
  changes: string;
  mergeOrder: number;
  eligible: boolean;
  ineligibleReason: string | null;
  /** Absent for the default branch. */
  baseBranch?: string;
}

type ChangeDocumentRelation = NonNullable<TurnAssignment['changeDocuments']>['omitted'][number]['relation'];

/** True for a run on an issue that has an epic other than itself. */
export function isStoryOfEpic(run: Pick<CloudAgentRun, 'epicKey' | 'issueKey'>): boolean {
  return run.epicKey !== null && run.epicKey !== run.issueKey;
}

/** What a later run of the epic reads under a story run's accepted proposal. */
function deviationsSection(content: SpecContent): string {
  if (!content.epicDeviations?.length) return '';
  const lines = content.epicDeviations.map(
    ({ stories, text }) => `- ${stories.length ? `${stories.join(', ')}: ` : ''}${text}`,
  );
  return ['', '', '## Deviations from the epic specification', '', ...lines, ''].join('\n');
}

/** The rules a list of stories must meet; membership in the epic is checked against Jira by the caller. */
function storyErrors(proposal: ProposeScope): string[] {
  const errors: string[] = [];
  const keys = proposal.stories.map(({ key }) => key);
  if (new Set(keys).size !== keys.length) errors.push('stories: each story is listed once.');
  const repositories = new Set(proposal.repositories.map(({ key }) => key));
  for (const story of proposal.stories) {
    for (const dependency of story.dependsOn) {
      if (dependency === story.key || !keys.includes(dependency)) {
        errors.push(`stories: ${story.key} depends on ${dependency}, which is not another listed story.`);
      }
    }
    for (const repository of story.repositories) {
      if (!repositories.has(repository)) {
        errors.push(`stories: ${story.key} names repository "${repository}", which this proposal does not list.`);
      }
    }
  }
  if (errors.length) return errors;
  // Kahn's order: what is left once every story without an unmet dependency is taken lies on a cycle.
  const open = new Map(proposal.stories.map(({ key, dependsOn }) => [key, new Set(dependsOn)]));
  for (let taken = true; taken; ) {
    taken = false;
    for (const [key, dependencies] of open) {
      if (dependencies.size) continue;
      open.delete(key);
      for (const others of open.values()) others.delete(key);
      taken = true;
    }
  }
  if (open.size) errors.push(`stories: ${[...open.keys()].join(', ')} depend on each other in a cycle.`);
  return errors;
}

export interface SpecContent {
  repositories: SpecRepository[];
  risks: string[];
  intentReferences: string[];
  assumptions: string[];
  droppedSeeds: Array<{ key: string; reason: string }>;
  candidates: Array<{ question: string; blocks: string }>;
  /** Review decisions on product intent that accepting this version makes, as the person who accepts it. */
  intentReview?: ProposedIntentReview & { subjects: IntentReviewSubject[] };
  /** Set once, by the acceptance that made them. */
  intentReviewResult?: AppliedIntentReview;
  /** A result's document only: the images it shows, each held in object storage under the run and its hash. */
  images?: DocumentImage[];
  /** A proposal of a run on an epic only. */
  stories?: ProposeScope['stories'];
  /** A proposal of a run on a story of an epic only. */
  epicDeviations?: ProposeScope['epicDeviations'];
}

/** The content of a version that is a document and proposes nothing. */
export const DOCUMENT_ONLY: SpecContent = {
  repositories: [],
  risks: [],
  intentReferences: [],
  assumptions: [],
  droppedSeeds: [],
  candidates: [],
};

export interface RunAssumption {
  phase: string;
  text: string;
}

export interface RunRepository {
  key: string;
  reason: string;
  mergeOrder: number;
  origin: 'label' | 'manual' | 'proposal' | 'request';
  eligible: boolean;
  branchCreated: boolean;
  touched: boolean;
  lastPushedHead: string | null;
  notBuiltOrTested: string | null;
  /** The branch the run branch starts from and its pull request targets; absent for the default branch. */
  baseBranch?: string | null;
  withheldPaths?: string[];
  binaryPaths?: string[];
}

/** The review runs inside it, on another connection: Prisma's default five seconds would be tight. */
const ACCEPT_WITH_REVIEW_TRANSACTION = { maxWait: 5_000, timeout: 30_000 };

type ResolvedRepository = Extract<ReturnType<typeof resolveGithubRepository>, { status: 'resolved' }>;

export interface EligibleRepositories {
  eligibility: Map<string, string | null>;
  resolved: Map<string, ResolvedRepository>;
}

@Injectable()
export class CloudAgentRunScopeService {
  private readonly githubFactory: GithubClientFactory;

  constructor(
    private readonly prisma: PrismaService,
    private readonly repositories: GithubRepositoryResolver,
    private readonly intentReview: IntentReviewService,
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
    @Optional() @Inject(GITHUB_CLIENT_FACTORY) githubFactory?: GithubClientFactory,
    @Optional() @Inject(INTENT_CONFIG) private readonly intent: IntentConfig = configFromEnv().intent,
  ) {
    this.githubFactory = githubFactory ?? defaultGithubFactory;
  }

  /** One read: which repositories may be used, and how each eligible one resolves on GitHub. */
  async eligibleRepositories(workspaceId: string): Promise<EligibleRepositories> {
    const eligibility = new Map<string, string | null>();
    const resolved = new Map<string, ResolvedRepository>();
    for (const { repo, resolution } of await this.repositories.eligibility(workspaceId)) {
      if (!repo.intentRepoKey) continue;
      eligibility.set(repo.intentRepoKey, resolution.status === 'resolved' ? null : resolution.reason);
      if (resolution.status === 'resolved') resolved.set(repo.intentRepoKey, resolution);
    }
    return { eligibility, resolved };
  }

  /** Each named base must be a valid branch name that exists in its repository; unknown repositories are `validate`'s. */
  async baseBranchErrors(proposal: ProposeScope, resolved: Map<string, ResolvedRepository>): Promise<string[]> {
    const checks = proposal.repositories.map(async ({ key, baseBranch }): Promise<string | null> => {
      const repository = resolved.get(key);
      if (!baseBranch || !repository) return null;
      // GitHub's 404 refuses any other bad name, and the runner checks every name with git before using it.
      if (baseBranch.startsWith('-')) return `${key}: "${baseBranch}" is not a valid branch name.`;
      const client = connectorClient(this.githubFactory, repository.connector);
      try {
        await withRetries(
          () => client.getBranch(repository.owner, repository.name, baseBranch),
          transientGithub,
          // Inside the agent's propose_scope call: short waits, like the Jira reads inside a claim.
          (attempt, retryAfterMs) => Math.min(retryAfterMs ?? 1_000 * attempt, 5_000),
        );
        return null;
      } catch (error) {
        return error instanceof GithubApiError && error.status === 404
          ? `${key}: the base branch "${baseBranch}" does not exist.`
          : `${key}: GitHub could not confirm the base branch "${baseBranch}"; propose again.`;
      }
    });
    return (await Promise.all(checks)).filter((error) => error !== null);
  }

  async eligibility(workspaceId: string): Promise<Map<string, string | null>> {
    return (await this.eligibleRepositories(workspaceId)).eligibility;
  }

  validate(
    proposal: ProposeScope,
    context: {
      eligibility: Map<string, string | null>;
      seeds: string[];
      maxRepositories: number;
      branch: string;
      /** False for a workflow that works on no repository: the proposal then names none. */
      usesRepositories: boolean;
      /** True for a workflow that grants `intent: write`: only its proposals may list review decisions. */
      intentWrite: boolean;
      issueKey: string | null;
      epicKey: string | null;
    },
  ): string[] {
    const errors: string[] = [];
    if (proposal.stories.length) {
      if (context.epicKey === null || context.epicKey !== context.issueKey) {
        errors.push('Only a run on an epic lists stories; propose without stories.');
      } else {
        errors.push(...storyErrors(proposal));
      }
    }
    if (proposal.epicDeviations.length && !isStoryOfEpic(context)) {
      errors.push('Only a run on a story of an epic records epicDeviations; propose without them.');
    }
    if (proposal.intentReview) {
      if (!context.intentWrite) {
        errors.push('This workflow does not grant intent write; propose without intentReview.');
      } else {
        const parsed = parseProposedIntentReview(proposal.intentReview);
        if ('errors' in parsed) errors.push(...parsed.errors);
      }
    }
    const keys = proposal.repositories.map((repository) => repository.key);
    if (!context.usesRepositories && keys.length) errors.push('This workflow uses no repositories; propose none.');
    if (context.usesRepositories && keys.length === 0 && !proposal.noCodeChange) {
      errors.push('Propose at least one repository, or set noCodeChange when no repository needs a change.');
    }
    if (proposal.noCodeChange && keys.length) {
      errors.push('noCodeChange proposes no repository change; list no repositories with it.');
    }
    const duplicates = [...new Set(keys.filter((key, index) => keys.indexOf(key) !== index))];
    if (duplicates.length) errors.push(`List each repository once: ${duplicates.join(', ')}.`);
    if (new Set(keys).size > context.maxRepositories) {
      errors.push(
        `This run allows at most ${context.maxRepositories} repositories; the proposal has ${new Set(keys).size}.`,
      );
    }
    for (const key of new Set(keys)) {
      if (!context.eligibility.has(key)) {
        errors.push(
          `Repository "${key}" is not a repository key of this workspace. Use the durable keys the Coredoc MCP reports.`,
        );
      } else if (context.eligibility.get(key)) {
        errors.push(`Repository "${key}" is not eligible for agent runs (${context.eligibility.get(key)}).`);
      }
    }
    const dropped = new Set(proposal.droppedSeeds.map((seed) => seed.key));
    for (const seed of context.seeds) {
      if (!keys.includes(seed) && !dropped.has(seed)) {
        errors.push(`Seed repository "${seed}" must be included or listed in droppedSeeds with a reason.`);
      }
    }
    if (
      proposal.mergeOrder.length &&
      (proposal.mergeOrder.length !== new Set(keys).size || !proposal.mergeOrder.every((key) => keys.includes(key)))
    ) {
      errors.push('mergeOrder must list every proposed repository exactly once.');
    }
    for (const repository of proposal.repositories) {
      if (repository.baseBranch === context.branch) {
        errors.push(`${repository.key}: the base branch cannot be this run's own branch ${context.branch}.`);
      }
    }
    if (Buffer.byteLength(proposal.specMarkdown, 'utf8') > MAX_SPEC_MARKDOWN_BYTES) {
      errors.push('The spec markdown is larger than 256 KiB; shorten it.');
    }
    return errors;
  }

  /**
   * The rules a proposal's review decisions name, as the server has them now. A person approves
   * what the proposal page shows, and the agent wrote everything else on it: so the wording shown
   * for a decision is read here, never taken from the agent, and each decision is held to the
   * version read here. A rule the agent changes afterwards has moved, and its decision is refused.
   */
  async intentReviewSubjects(
    tx: Tx,
    workspaceId: string,
    proposal: ProposeScope,
  ): Promise<{ subjects: IntentReviewSubject[]; errors: string[] }> {
    const parsed = proposal.intentReview ? parseProposedIntentReview(proposal.intentReview) : null;
    if (!parsed || 'errors' in parsed) return { subjects: [], errors: [] };
    const named = parsed.review.decisions.flatMap((decision) => [
      { id: decision.itemId, version: decision.expectedVersion },
      ...(decision.replacementItemId
        ? [{ id: decision.replacementItemId, version: decision.replacementExpectedVersion }]
        : []),
    ]);
    const rows = await tx.intentItem.findMany({
      where: { workspaceId, id: { in: named.map(({ id }) => id) } },
      select: {
        id: true,
        version: true,
        kind: true,
        title: true,
        statement: true,
        authority: true,
        body: true,
        rationale: true,
        payload: true,
        appliesWhen: true,
      },
    });
    const errors = named.flatMap(({ id, version }) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row) return [`intentReview: there is no intent item "${id}".`];
      return row.version === version
        ? []
        : [
            `intentReview: "${id}" is at version ${row.version}, not ${version}; read it again and decide on what it says now.`,
          ];
    });
    return { subjects: errors.length ? [] : rows, errors };
  }

  /** Replaces an earlier draft of the same turn. */
  async saveDraft(
    tx: Tx,
    run: CloudAgentRun,
    turnId: string,
    proposal: ProposeScope,
    at: Date,
    intentSubjects: IntentReviewSubject[] = [],
  ): Promise<number> {
    const order = proposal.mergeOrder.length ? proposal.mergeOrder : proposal.repositories.map((r) => r.key);
    const content: SpecContent = {
      repositories: proposal.repositories.map((repository) => ({
        ...repository,
        mergeOrder: order.indexOf(repository.key),
        eligible: true,
        ineligibleReason: null,
      })),
      risks: proposal.risks,
      intentReferences: proposal.intentReferences,
      assumptions: proposal.assumptions,
      droppedSeeds: proposal.droppedSeeds,
      candidates: proposal.candidates,
      ...(proposal.stories.length ? { stories: proposal.stories } : {}),
      ...(proposal.epicDeviations.length ? { epicDeviations: proposal.epicDeviations } : {}),
    };
    // `validate` passed, so the decisions parse.
    const proposed = proposal.intentReview ? parseProposedIntentReview(proposal.intentReview) : null;
    if (proposed && 'review' in proposed) content.intentReview = { ...proposed.review, subjects: intentSubjects };
    content.repositories.sort((a, b) => a.mergeOrder - b.mergeOrder);
    const data = {
      title: proposal.title,
      summary: proposal.summary,
      markdown: proposal.specMarkdown,
      content: content as unknown as Prisma.InputJsonObject,
      proposedAt: at,
    };
    return this.replaceDraft(tx, run, turnId, data);
  }

  /**
   * The last phase's document as it stood when its turn asked a question: that turn's draft, which
   * `draftsAskedAbout` links to the question. One over the size limit is not kept; the question stands.
   */
  async saveQuestionDocument(tx: Tx, run: CloudAgentRun, turnId: string, markdown: string, at: Date): Promise<void> {
    if (Buffer.byteLength(markdown, 'utf8') > MAX_SPEC_MARKDOWN_BYTES) return;
    await this.replaceDraft(tx, run, turnId, {
      title: (run.displayTitle ?? run.issueTitle ?? workflowOf(run).title).slice(0, 200),
      summary: '',
      markdown,
      content: DOCUMENT_ONLY as unknown as Prisma.InputJsonObject,
      proposedAt: at,
    });
  }

  private async replaceDraft(
    tx: Tx,
    run: CloudAgentRun,
    turnId: string,
    data: Pick<Prisma.CloudAgentRunSpecVersionUncheckedCreateInput, 'title' | 'summary' | 'markdown' | 'content'> & {
      proposedAt: Date;
    },
  ): Promise<number> {
    const draft = await tx.cloudAgentRunSpecVersion.findFirst({
      where: { workspaceId: run.workspaceId, runId: run.id, turnId, status: SpecStatus.Draft },
    });
    if (draft) {
      await tx.cloudAgentRunSpecVersion.update({ where: { id: draft.id }, data });
      return draft.version;
    }
    const version = await nextSpecVersion(tx, run);
    await tx.cloudAgentRunSpecVersion.create({
      data: {
        workspaceId: run.workspaceId,
        runId: run.id,
        turnId,
        version,
        phase: run.phase,
        status: SpecStatus.Draft,
        ...data,
      },
    });
    return version;
  }

  /** Automatic acceptance applies only when every repository is still eligible and no PRD candidate is open. */
  async publishDraft(
    tx: Tx,
    run: CloudAgentRun,
    turnId: string,
    eligibility: Map<string, string | null>,
    at: Date,
  ): Promise<boolean> {
    const draft = await tx.cloudAgentRunSpecVersion.findFirst({
      where: { workspaceId: run.workspaceId, runId: run.id, turnId, status: SpecStatus.Draft },
    });
    if (!draft) return false;
    const content = draft.content as unknown as SpecContent;
    content.repositories = content.repositories.map((repository) => {
      const reason = eligibility.has(repository.key) ? eligibility.get(repository.key)! : 'repository_not_found';
      return { ...repository, eligible: reason === null, ineligibleReason: reason };
    });
    await tx.cloudAgentRunSpecVersion.updateMany({
      where: { workspaceId: run.workspaceId, runId: run.id, status: SpecStatus.Proposed },
      data: { status: SpecStatus.Superseded },
    });
    const published = await tx.cloudAgentRunSpecVersion.update({
      where: { id: draft.id },
      data: { status: SpecStatus.Proposed, content: content as unknown as Prisma.InputJsonObject },
    });
    const proposedEvent = {
      type: ServerEventType.RunEvent,
      payload: {
        code: RunEventCode.ScopeProposed,
        text: `Scope version ${draft.version} proposed`,
        version: draft.version,
      },
    };
    // The run keeps the phase's latest proposal's assumptions; the final phase's come from submit_result.
    const kept = ((Array.isArray(run.assumptions) ? run.assumptions : []) as unknown as RunAssumption[]).filter(
      (assumption) => assumption.phase !== run.phase,
    );
    const assumptions = [...kept, ...content.assumptions.map((text) => ({ phase: run.phase, text }))];
    await tx.cloudAgentRun.update({
      where: { id: run.id },
      data: { assumptions: assumptions as unknown as Prisma.InputJsonArray },
    });
    const automatic =
      run.scopeAcceptancePolicy === ScopeAcceptancePolicy.Automatic &&
      content.repositories.every((repository) => repository.eligible) &&
      content.candidates.length === 0 &&
      // Review decisions on intent are a person's to make: nothing accepts them automatically.
      !content.intentReview;
    if (automatic) {
      await this.accept(tx, run, published, null, at, [proposedEvent]);
    } else {
      await setRunStatus(tx, run, RunStatus.AwaitingScopeAcceptance, at, { outcomeLessCount: 0 }, [proposedEvent]);
    }
    return true;
  }

  /**
   * A proposal that lists review decisions on product intent has them made here, by the person
   * accepting it and in their own request: the one place a run's intent changes authority. A
   * refusal of the whole review leaves the proposal waiting.
   *
   * The review commits in its own transaction, so it is made while this one holds the run's lock:
   * nobody can send the proposal back or cancel the run between the decisions and the acceptance.
   * If this transaction is lost after the review committed, accepting again replays the same review
   * (one idempotency key per run and reviewed version) and then accepts.
   */
  async acceptLatest(
    workspaceId: string,
    runId: string,
    version: number,
    actor: { id: string; role: string | undefined },
  ) {
    await this.prisma.$transaction(async (tx) => {
      const { run, spec } = await this.reviewable(tx, workspaceId, runId, version);
      await this.acceptReviewed(tx, run, spec, version, actor);
    }, ACCEPT_WITH_REVIEW_TRANSACTION);
  }

  /**
   * The person's own text instead of the proposal's: the proposal is superseded, and a version with
   * their markdown and everything else of the proposal is accepted in its place, by them.
   */
  async reviseLatest(
    workspaceId: string,
    runId: string,
    version: number,
    actor: { id: string; role: string | undefined },
    markdown: string,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const { run, spec } = await this.reviewable(tx, workspaceId, runId, version);
      if (sameText(markdown, spec.markdown)) {
        throw cloudAgentRunError(
          CloudAgentRunErrorCode.SpecUnchanged,
          `The text is the same as scope version ${version}; accept that version instead`,
        );
      }
      const at = this.now();
      await tx.cloudAgentRunSpecVersion.update({
        where: { id: spec.id },
        data: { status: SpecStatus.Superseded, reviewedBy: actor.id, reviewedAt: at },
      });
      const edited = await tx.cloudAgentRunSpecVersion.create({
        data: {
          workspaceId,
          runId,
          version: await nextSpecVersion(tx, run),
          phase: spec.phase,
          status: SpecStatus.Proposed,
          authoredBy: actor.id,
          title: spec.title,
          summary: spec.summary,
          markdown,
          content: spec.content as Prisma.InputJsonObject,
          proposedAt: at,
        },
      });
      await this.acceptReviewed(tx, run, edited, version, actor);
    }, ACCEPT_WITH_REVIEW_TRANSACTION);
  }

  /**
   * `reviewed` is the version the person read, and `spec` that version or their edit of it. The
   * decisions are the reviewed version's either way, so its number keys their review: an edit lost
   * after its review committed is finished by the same edit, another one or a plain accept, each
   * replaying that review. An edit's own number never keys one.
   */
  private async acceptReviewed(
    tx: Tx,
    run: CloudAgentRun,
    spec: CloudAgentRunSpecVersion,
    reviewed: number,
    actor: { id: string; role: string | undefined },
  ) {
    const editedFrom = spec.version === reviewed ? undefined : reviewed;
    const proposed = (spec.content as unknown as SpecContent).intentReview;
    const applied = proposed ? await this.applyIntentReview(run, reviewed, actor, proposed) : null;
    if (!applied) return this.accept(tx, run, spec, actor.id, this.now(), [], editedFrom);
    const content = { ...(spec.content as unknown as SpecContent), intentReviewResult: applied };
    const recorded = await tx.cloudAgentRunSpecVersion.update({
      where: { id: spec.id },
      data: { content: content as unknown as Prisma.InputJsonObject },
    });
    const refused = applied.decisions.filter((decision) => decision.outcome === IntentReviewOutcome.Refused);
    const reviewedEvent = {
      type: ServerEventType.RunEvent,
      payload: {
        code: refused.length ? RunEventCode.Warning : RunEventCode.IntentReviewed,
        text: refused.length
          ? `Product intent: ${applied.decisions.length - refused.length} of ${applied.decisions.length} review decisions were made; ${refused.length} refused (${refused.map((decision) => decision.itemId).join(', ')}).`
          : `Product intent: ${applied.decisions.length} review decisions were made.`,
      },
    };
    await this.accept(tx, run, recorded, actor.id, this.now(), [reviewedEvent], editedFrom);
  }

  private async applyIntentReview(
    run: CloudAgentRun,
    version: number,
    actor: { id: string; role: string | undefined },
    proposed: ProposedIntentReview & { subjects: IntentReviewSubject[] },
  ): Promise<AppliedIntentReview> {
    const role = actor.role;
    const reviewer = role !== undefined && (INTENT_REVIEWER_ROLES as readonly string[]).includes(role);
    if (!reviewer || !(await isIntentEnabled(this.prisma, run.workspaceId, role, this.intent))) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.WorkflowNotAllowed,
        'This proposal changes product rules, and your workspace access does not allow reviewing product intent; a member who can review it has to accept this proposal',
        HttpStatus.FORBIDDEN,
      );
    }
    // A rule of a domain withheld from this member does not exist for them: they cannot decide it,
    // and a proposal is accepted whole or not at all on that account.
    const named = proposed.subjects.map((subject) => subject.id);
    const visible = await this.prisma.intentItem.count({
      where: { workspaceId: run.workspaceId, id: { in: named }, ...visibleItems() },
    });
    if (visible !== named.length) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.WorkflowNotAllowed,
        'This proposal decides product rules of a domain your access does not include; a member who can see them has to accept it',
        HttpStatus.FORBIDDEN,
      );
    }
    const { decisions } = await this.intentReview.review(
      run.workspaceId,
      { id: actor.id, role },
      intentReviewInput(run, version, proposed),
    );
    return { decisions };
  }

  async requestChanges(workspaceId: string, runId: string, version: number, actorId: string, text: string) {
    await this.prisma.$transaction(async (tx) => {
      const { run, spec } = await this.reviewable(tx, workspaceId, runId, version);
      const at = this.now();
      await tx.cloudAgentRunSpecVersion.update({
        where: { id: spec.id },
        data: { status: SpecStatus.ChangesRequested, reviewedBy: actorId, reviewedAt: at, reviewText: text },
      });
      const updated = await setRunStatus(tx, run, RunStatus.Running, at, {}, [
        {
          type: ServerEventType.RunEvent,
          payload: {
            code: RunEventCode.ChangesRequested,
            text: `Changes requested on scope version ${version}`,
            version,
          },
        },
      ]);
      await queueTurn(
        tx,
        updated,
        run.phase,
        `A reviewer requested changes to scope version ${version}:\n\n${text}\n\nWhen this asks for a change, revise the specification and the scope, then call propose_scope again. When it only asks a question, answer it at the start of the summary and call propose_scope again with the specification and the scope as they are: do not re-check or rewrite what the question does not touch.`,
        at,
      );
    });
  }

  /**
   * A draft stays hidden unless a question was asked about it; it is then listed as a draft, and
   * `latest` and review still pass over it. `viewerRole` is the reader's workspace role: a rule's
   * wording shows only to those intent is on for.
   */
  async versions(workspaceId: string, runId: string, viewerRole?: string) {
    const askedAbout = [...(await draftsAskedAbout(this.prisma, workspaceId, runId)).values()];
    const rows = await this.prisma.cloudAgentRunSpecVersion.findMany({
      where: {
        workspaceId,
        runId,
        OR: [{ status: { notIn: NOT_A_PROPOSAL } }, { status: SpecStatus.Draft, version: { in: askedAbout } }],
      },
      orderBy: { version: 'asc' },
    });
    return this.withReviewers(workspaceId, rows, viewerRole);
  }

  async latest(workspaceId: string, runId: string, viewerRole?: string) {
    const row = await this.prisma.cloudAgentRunSpecVersion.findFirst({
      where: { workspaceId, runId, status: { notIn: NOT_A_PROPOSAL } },
      orderBy: { version: 'desc' },
    });
    return row ? (await this.withReviewers(workspaceId, [row], viewerRole))[0]! : null;
  }

  /**
   * The documents the run's results handed in, oldest first, without their text: the run detail is
   * polled and a document is up to 256 KiB. A document names no product rule, so every reader gets the same.
   */
  async resultDocuments(workspaceId: string, runId: string) {
    const rows = await this.prisma.cloudAgentRunSpecVersion.findMany({
      where: { workspaceId, runId, status: SpecStatus.Result },
      orderBy: { version: 'asc' },
      select: RESULT_DOCUMENT,
    });
    return rows.map(({ proposedAt, ...row }) => ({ ...row, submittedAt: proposedAt.toISOString() }));
  }

  /**
   * The accepted proposals and result documents of the given runs, newest first, without their text
   * or anything a proposal says about a product rule.
   */
  async documentsOf(workspaceId: string, runIds: string[]) {
    if (runIds.length === 0) return [];
    const rows = await this.prisma.cloudAgentRunSpecVersion.findMany({
      where: { workspaceId, runId: { in: runIds }, status: { in: [SpecStatus.Accepted, SpecStatus.Result] } },
      orderBy: [{ proposedAt: 'desc' }, { id: 'desc' }],
      take: CHANGE_DOCUMENTS_CAP,
      select: { ...RESULT_DOCUMENT, runId: true, status: true },
    });
    return rows.map(({ proposedAt, status, phase: _phase, ...row }) => ({
      ...row,
      kind: status === SpecStatus.Result ? ('result' as const) : ('spec' as const),
      submittedAt: proposedAt.toISOString(),
    }));
  }

  /**
   * What a turn of the run gets of its change: of each run created before it, the latest accepted
   * proposal and the latest result document, newest first. One over the caps is named without its
   * text, never cut.
   */
  async earlierChangeDocuments(run: CloudAgentRun): Promise<TurnAssignment['changeDocuments']> {
    const select = { id: true, issueKey: true, displayTitle: true, workflowShape: true } as const;
    const earlier = await this.prisma.cloudAgentRun.findMany({
      where: { workspaceId: run.workspaceId, changeId: run.changeId, createdAt: { lt: run.createdAt } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: EARLIER_RUNS_CAP,
      select,
    });
    const runs: Array<(typeof earlier)[number] & { relation: ChangeDocumentRelation }> = earlier.map((other) => ({
      ...other,
      relation: 'change',
    }));
    const ofStory = isStoryOfEpic(run);
    const epic = ofStory ? await this.epicSpecification(run.workspaceId, run.epicKey!) : null;
    if (epic) runs.push({ ...epic.run, relation: 'epic' });
    // Without an accepted plan the stories of an epic share nothing: their runs stay as they were before plans.
    if (epic) for (const sibling of await this.siblingRuns(run)) runs.push({ ...sibling, relation: 'sibling' });
    if (runs.length === 0) return null;
    const rows = await this.prisma.cloudAgentRunSpecVersion.findMany({
      where: {
        workspaceId: run.workspaceId,
        OR: [
          {
            runId: { in: runs.filter(({ relation }) => relation !== 'epic').map(({ id }) => id) },
            status: { in: [SpecStatus.Accepted, SpecStatus.Result] },
          },
          ...(epic ? [{ id: epic.id }] : []),
        ],
      },
      orderBy: [{ runId: 'asc' }, { status: 'asc' }, { version: 'desc' }],
      distinct: ['runId', 'status'],
      select: { id: true, runId: true, status: true, version: true, title: true, proposedAt: true },
    });
    if (rows.length === 0) return null;
    // The epic's specification first: the caps never leave it out for a sibling's document.
    const rank = (row: (typeof rows)[number]) => (row.id === epic?.id ? 0 : 1);
    rows.sort(
      (a, b) => rank(a) - rank(b) || b.proposedAt.getTime() - a.proposedAt.getTime() || b.id.localeCompare(a.id),
    );
    const sent = rows.slice(0, TURN_CHANGE_DOCUMENTS_CAP).map(({ id }) => id);
    const texts = new Map(
      (
        await this.prisma.cloudAgentRunSpecVersion.findMany({
          where: { workspaceId: run.workspaceId, id: { in: sent } },
          select: { id: true, markdown: true, content: true },
        })
      ).map(({ id, markdown, content }) => [id, markdown + deviationsSection(content as unknown as SpecContent)]),
    );
    const documents: NonNullable<TurnAssignment['changeDocuments']>['documents'] = [];
    const omitted: NonNullable<TurnAssignment['changeDocuments']>['omitted'] = [];
    let budget = TURN_CHANGE_DOCUMENTS_BYTES;
    for (const row of rows) {
      const from = runs.find(({ id }) => id === row.runId)!;
      const named = {
        workflowTitle: workflowOf(from).title,
        runName: from.displayTitle ?? from.issueKey,
        kind: row.status === SpecStatus.Result ? ('result' as const) : ('spec' as const),
        version: row.version,
        title: row.title,
        submittedAt: row.proposedAt.toISOString(),
        relation: from.relation,
      };
      const markdown = texts.get(row.id);
      if (markdown === undefined || Buffer.byteLength(markdown, 'utf8') > budget) {
        omitted.push(named);
        continue;
      }
      budget -= Buffer.byteLength(markdown, 'utf8');
      documents.push({ ...named, markdown });
    }
    return { documents, omitted };
  }

  /** The newest accepted proposal that lists the epic's stories, among the runs on the epic itself. */
  async epicSpecification(workspaceId: string, epicKey: string) {
    const accepted = await this.prisma.cloudAgentRunSpecVersion.findMany({
      where: { workspaceId, status: SpecStatus.Accepted, run: { issueKey: epicKey } },
      orderBy: [{ proposedAt: 'desc' }, { id: 'desc' }],
      take: EARLIER_RUNS_CAP,
      select: {
        id: true,
        version: true,
        content: true,
        run: { select: { id: true, issueKey: true, displayTitle: true, workflowShape: true } },
      },
    });
    const found = accepted.find(({ content }) => (content as unknown as SpecContent).stories?.length);
    return found ? { ...found, stories: (found.content as unknown as SpecContent).stories! } : null;
  }

  /**
   * Of each other story of the run's epic, the newest run that has a document to read, or with `withBranch` the
   * newest that created its branch: a re-run still in scope hides neither of what an earlier run of the story left.
   */
  async siblingRuns(run: Pick<CloudAgentRun, 'workspaceId' | 'epicKey' | 'changeId'>, withBranch = false) {
    const others = await this.prisma.cloudAgentRun.findMany({
      where: {
        workspaceId: run.workspaceId,
        epicKey: run.epicKey,
        changeId: { not: run.changeId },
        issueKey: { not: run.epicKey },
        ...(withBranch ? {} : { specs: { some: { status: { in: [SpecStatus.Accepted, SpecStatus.Result] } } } }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: EARLIER_RUNS_CAP,
      select: { id: true, issueKey: true, displayTitle: true, workflowShape: true, branch: true, repositories: true },
    });
    const stories = new Set<string | null>();
    return others
      .filter(
        ({ repositories }) =>
          !withBranch || ((repositories ?? []) as unknown as RunRepository[]).some((one) => one.branchCreated),
      )
      .filter(({ issueKey }) => !stories.has(issueKey) && stories.add(issueKey));
  }

  /** Scope turns of a story's run: the run branches the epic's other stories created, as bases to build on. */
  async siblingBranches(run: CloudAgentRun): Promise<Array<{ issueKey: string; branch: string }>> {
    if (!isStoryOfEpic(run) || !(await this.epicSpecification(run.workspaceId, run.epicKey!))) return [];
    return (await this.siblingRuns(run, true)).map(({ issueKey, branch }) => ({ issueKey: issueKey!, branch }));
  }

  /** The same documents with their text. */
  async resultDocumentVersions(workspaceId: string, runId: string) {
    const rows = await this.prisma.cloudAgentRunSpecVersion.findMany({
      where: { workspaceId, runId, status: SpecStatus.Result },
      orderBy: { version: 'asc' },
      select: { ...RESULT_DOCUMENT, markdown: true, content: true },
    });
    return rows.map(({ proposedAt, content, ...row }) => {
      const { images } = content as unknown as SpecContent;
      return { ...row, submittedAt: proposedAt.toISOString(), ...(images ? { images } : {}) };
    });
  }

  /**
   * Who accepted or sent back each version, and who wrote one that is a person's edit, by email;
   * a reviewer is null for a member who left and for automatic acceptance, a writer for the agent. A rule a version's decisions name keeps its wording only for a reader intent is on
   * for and whose access includes the rule's domain (the request's withheld domains, as every intent
   * read); anyone else, and a caller that names no reader, gets its id and version.
   */
  private async withReviewers(workspaceId: string, rows: CloudAgentRunSpecVersion[], viewerRole?: string) {
    const named = rows.flatMap((row) =>
      ((row.content as unknown as SpecContent).intentReview?.subjects ?? []).map((subject) => subject.id),
    );
    const readsIntent =
      named.length > 0 &&
      viewerRole !== undefined &&
      (await isIntentEnabled(this.prisma, workspaceId, viewerRole, this.intent));
    const readable = new Set(
      readsIntent
        ? (
            await this.prisma.intentItem.findMany({
              where: { workspaceId, id: { in: named }, ...visibleItems() },
              select: { id: true },
            })
          ).map((item) => item.id)
        : [],
    );
    const ids = [...new Set(rows.flatMap((row) => [row.reviewedBy, row.authoredBy]).filter((id) => id !== null))];
    const members = ids.length
      ? await this.prisma.workspaceMember.findMany({
          where: { workspaceId, userId: { in: ids } },
          select: { userId: true, email: true },
        })
      : [];
    const emails = new Map(members.map((member) => [member.userId, member.email]));
    return rows.map((row) => {
      const spec = projectSpec(row);
      const intentReview = spec.intentReview && {
        ...spec.intentReview,
        subjects: spec.intentReview.subjects.map((subject) =>
          readable.has(subject.id) ? subject : { id: subject.id, version: subject.version },
        ),
      };
      return {
        ...spec,
        intentReview,
        reviewedByEmail: (row.reviewedBy && emails.get(row.reviewedBy)) || null,
        // Never null for a person's version: a member who left is named by id, as `acceptedSpec` does.
        authoredBy: row.authoredBy && (emails.get(row.authoredBy) ?? row.authoredBy),
      };
    });
  }

  private async reviewable(tx: Tx, workspaceId: string, runId: string, version: number) {
    const run = await lockRun(tx, workspaceId, runId);
    if (!run) {
      throw cloudAgentRunError(CloudAgentRunErrorCode.RunNotFound, 'Agent run not found', HttpStatus.NOT_FOUND);
    }
    if (isTerminalRunStatus(run.status)) {
      throw cloudAgentRunError(CloudAgentRunErrorCode.RunTerminal, 'The run has already ended');
    }
    const latest = await tx.cloudAgentRunSpecVersion.findFirst({
      where: { workspaceId, runId, status: SpecStatus.Proposed },
      orderBy: { version: 'desc' },
    });
    if (!latest || latest.version !== version) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.SpecVersionStale,
        `Scope version ${version} is not the latest proposed version; reload the run to review the current one`,
      );
    }
    if (run.status !== RunStatus.AwaitingScopeAcceptance) {
      throw cloudAgentRunError(CloudAgentRunErrorCode.RunStateConflict, 'The run is not waiting for scope acceptance');
    }
    return { run, spec: latest };
  }

  /** `reviewer` is null for automatic acceptance; `editedFrom` is the version the reviewer's own text replaced. */
  private async accept(
    tx: Tx,
    run: CloudAgentRun,
    spec: CloudAgentRunSpecVersion,
    reviewer: string | null,
    at: Date,
    events: Array<{ type: string; payload: Record<string, unknown> }> = [],
    editedFrom?: number,
  ) {
    await tx.cloudAgentRunSpecVersion.update({
      where: { id: spec.id },
      data: { status: SpecStatus.Accepted, reviewedBy: reviewer, reviewedAt: at, autoAccepted: reviewer === null },
    });
    const content = spec.content as unknown as SpecContent;
    const seedOrigin = run.trigger === RunTrigger.JiraLabel ? 'label' : 'manual';
    const repositories: RunRepository[] = content.repositories.map((repository) => ({
      key: repository.key,
      reason: repository.reason,
      mergeOrder: repository.mergeOrder,
      origin: run.seeds.includes(repository.key) ? seedOrigin : 'proposal',
      eligible: repository.eligible,
      branchCreated: false,
      touched: false,
      lastPushedHead: null,
      notBuiltOrTested: null,
      baseBranch: repository.baseBranch ?? null,
    }));
    const next = phaseAfter(run, run.phase);
    const data = {
      outcomeLessCount: 0,
      repositories: repositories as unknown as Prisma.InputJsonArray,
      droppedSeeds: content.droppedSeeds as unknown as Prisma.InputJsonArray,
    };
    const accepted = [
      ...events,
      {
        type: ServerEventType.RunEvent,
        payload: {
          code: RunEventCode.ScopeAccepted,
          text:
            editedFrom !== undefined
              ? `Scope version ${spec.version} written by a reviewer from version ${editedFrom} and accepted`
              : reviewer
                ? `Scope version ${spec.version} accepted`
                : `Scope version ${spec.version} accepted automatically`,
          version: spec.version,
        },
      },
    ];
    // A proposal that changes no repository leaves the later phases nothing to do.
    if (next === null || (usesRepositories(run) && repositories.length === 0)) {
      await endWithoutDelivery(tx, run, at, data, accepted);
      return;
    }
    const updated = await setRunStatus(tx, run, RunStatus.Running, at, { ...data, phase: next }, accepted);
    await queueTurn(tx, updated, next, null, at);
  }
}

/** Proposals and result documents share the run's version numbers, so every row counts. */
export async function nextSpecVersion(tx: Tx, run: Pick<CloudAgentRun, 'id' | 'workspaceId'>): Promise<number> {
  const last = await tx.cloudAgentRunSpecVersion.aggregate({
    where: { workspaceId: run.workspaceId, runId: run.id },
    _max: { version: true },
  });
  return (last._max.version ?? 0) + 1;
}

/** An edit that changes only line endings changes nothing: they are the browser's, not the person's. */
function sameText(a: string, b: string): boolean {
  const lines = (text: string) => text.replace(/\r\n?/g, '\n');
  return lines(a) === lines(b);
}

/**
 * The draft each question is about, by `requestId`: the one saved in the turn that asked. Only
 * these drafts are shown to people, and never as a proposal.
 */
export async function draftsAskedAbout(
  prisma: PrismaService,
  workspaceId: string,
  runId: string,
): Promise<Map<string, number>> {
  const asked = await prisma.cloudAgentRunQuestion.findMany({
    where: { workspaceId, runId, askedInTurnId: { not: null }, ...QUESTION_PARKS_ITS_TURN },
    select: { requestId: true, askedInTurnId: true },
  });
  if (asked.length === 0) return new Map();
  const drafts = await prisma.cloudAgentRunSpecVersion.findMany({
    where: { workspaceId, runId, status: SpecStatus.Draft, turnId: { in: asked.map((row) => row.askedInTurnId!) } },
    select: { turnId: true, version: true },
  });
  const versions = new Map(drafts.map((draft) => [draft.turnId, draft.version]));
  return new Map(
    asked.flatMap((row) => {
      const version = versions.get(row.askedInTurnId);
      return version === undefined ? [] : [[row.requestId, version] as const];
    }),
  );
}

export function projectSpec(row: CloudAgentRunSpecVersion) {
  const content = row.content as unknown as SpecContent;
  return {
    version: row.version,
    status: row.status,
    title: row.title,
    summary: row.summary,
    markdown: row.markdown,
    repositories: content.repositories,
    risks: content.risks,
    intentReferences: content.intentReferences,
    assumptions: content.assumptions,
    droppedSeeds: content.droppedSeeds,
    candidates: content.candidates,
    stories: content.stories ?? [],
    epicDeviations: content.epicDeviations ?? [],
    intentReview: content.intentReview ?? null,
    intentReviewResult: content.intentReviewResult ?? null,
    proposedAt: row.proposedAt.toISOString(),
    reviewedBy: row.reviewedBy,
    authoredBy: row.authoredBy,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    reviewText: row.reviewText,
    autoAccepted: row.autoAccepted,
  };
}
