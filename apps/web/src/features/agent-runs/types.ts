/** Restated from apps/server cloud-agent-runs: server modules are not importable from the browser bundle. */

import type { ContextCondition } from '@/features/intent/types';

export type RunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_answer'
  | 'awaiting_scope_acceptance'
  | 'delivering'
  | 'done'
  | 'failed'
  | 'cancelled';

/** A phase id of the run's workflow, or `delivery`. */
export type TurnKind = string;

export interface WorkflowPhase {
  id: string;
  /** `acceptance`: the phase ends with a proposal a person accepts or sends back. */
  gate: 'acceptance' | 'none';
  model?: string;
  effort?: string;
}

/** The workflow a run started with. */
export interface RunWorkflow {
  id: string;
  title: string;
  repositories: 'write' | 'none';
  delivery: 'pull-request' | 'none';
  phases: WorkflowPhase[];
  /** The workflow's own words for its proposal and its result's document; absent ones keep the default wording. */
  labels?: { proposal?: string; candidates?: string; result?: string };
  /** What a run of the workflow starts from in place of a Jira issue; absent for one that starts from an issue. */
  input?: { fields: WorkflowInputField[] };
}

export interface WorkflowInputField {
  name: string;
  type: 'url' | 'text' | 'longtext' | 'select';
  label: string;
  required: boolean;
  /** Of a `select`. */
  options?: string[];
  /** The value names the run, so the start form asks for no separate title. */
  title?: true;
}

export type WorkflowAccess = { minRole: 'member' | 'admin' } | { members: string[] } | { roles: ['product'] };

/** An issue of one of these types in this Jira status starts a run of the workflow. */
export interface WorkflowTrigger {
  status: string;
  issueTypes: string[];
  /** A child issue of one of these types in this status starts a run on its parent, which moves to `parentStatus`. */
  children?: { status: string; issueTypes: string[]; parentStatus?: string };
}

/** A workflow the workspace's runners advertise; `startable` and `reason` are for the calling member. */
export interface AgentRunWorkflow extends RunWorkflow {
  access: WorkflowAccess;
  startable: boolean;
  reason: string | null;
}

/** A failed turn records its failure code instead. */
export type TurnOutcome =
  | 'no_outcome'
  | 'scope_proposed'
  | 'question_asked'
  | 'checkpoint'
  | 'result_submitted'
  | 'delivered'
  | 'repository_requested'
  | 'runner_lost'
  | 'model_unavailable';
type TurnState = 'queued' | 'claimed' | 'completed' | 'abandoned';

interface AgentRunTurn {
  id: string;
  kind: TurnKind;
  state: TurnState;
  ordinal: number;
  attempt: number;
  queuedAt: string;
  claimedAt: string | null;
}

export type QuestionsPolicy = 'pause' | 'assume';

export interface AgentRun {
  id: string;
  /** Null while a run started from its workflow's input has no issue attached yet. */
  issueKey: string | null;
  /** The values the run started with, by field name; null for a run started from an issue. */
  input: Record<string, string> | null;
  /** The name the run was given; null shows the issue key. */
  displayTitle: string | null;
  /** The issue's epic, or its own key for an epic; null without one and on runs from before it was kept. */
  epicKey?: string | null;
  workflow: RunWorkflow;
  status: RunStatus;
  phase: TurnKind;
  trigger: 'jira_label' | 'jira_status' | 'jira_child' | 'manual' | 'rerun';
  startedBy: string | null;
  previousRunId: string | null;
  /** Shared by the runs of one piece of work: those of one issue, and a re-run and its original. */
  changeId: string;
  runOwner: { userId: string; email: string | null };
  scopeQuestionsPolicy: QuestionsPolicy;
  implementQuestionsPolicy: QuestionsPolicy;
  scopeAcceptancePolicy: 'required' | 'automatic';
  model: string | null;
  branch: string;
  /** Repository keys named by labels or the start request. */
  seeds: string[];
  notes: string | null;
  failureCode: string | null;
  failureReason: string | null;
  continuations: number;
  spend: { usd: number; maxUsd: number; unknownTurns: number };
  /** The queued or claimed turn, if any. */
  currentTurn: AgentRunTurn | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

interface SpecRepository {
  key: string;
  reason: string;
  changes: string;
  mergeOrder: number;
  eligible: boolean;
  ineligibleReason: string | null;
  /** Absent for the default branch. */
  baseBranch?: string;
}

export interface AgentRunSpec {
  version: number;
  /** `draft` is a draft a question was asked about: read beside the question, never reviewed. */
  status: 'draft' | 'proposed' | 'accepted' | 'changes_requested' | 'superseded';
  title: string;
  summary: string;
  markdown: string;
  repositories: SpecRepository[];
  risks: string[];
  intentReferences: string[];
  assumptions: string[];
  droppedSeeds: Array<{ key: string; reason: string }>;
  /** Product questions the PRD leaves open, each with what it blocks. */
  candidates: Array<{ question: string; blocks: string }>;
  /** A proposal of a run on an epic: its stories, what each builds on and the repositories it touches. */
  stories?: Array<{ key: string; dependsOn: string[]; repositories: string[] }>;
  /** A proposal of a run on a story: where it departs from its epic's specification, and the stories that affects. */
  epicDeviations?: Array<{ stories: string[]; text: string }>;
  /** Review decisions on product intent that accepting this version makes, as the person who accepts it. */
  intentReview?: {
    authorizingSource: { kind: string; ref: string; localId: string; revision?: string };
    decisions: Array<{ itemId: string; action: string; replacementItemId?: string; reason: string }>;
    /** The rules the decisions name, as the server read them when the proposal was made; without their wording for a reader intent is not on for. */
    subjects: Array<{
      id: string;
      version: number;
      title?: string;
      statement?: string;
      body?: string[] | null;
      rationale?: string | null;
      payload?: unknown;
      appliesWhen?: ContextCondition[] | null;
    }>;
  } | null;
  /** What the acceptance did to each decision. */
  intentReviewResult?: {
    decisions: Array<{ decisionIndex: number; itemId: string; outcome: string; error?: { message: string } }>;
  } | null;
  /** Product rules whose delivery accepting this version records; a title only for a reader who may see the rule. */
  intentDelivery?: { items: Array<{ id: string; title?: string }> } | null;
  /** What the acceptance recorded; `refused` says why nothing was. */
  intentDeliveryResult?: { delivered: string[]; skipped: string[]; refused?: string } | null;
  proposedAt: string;
  /** The email of the person who wrote this version by editing the one before; null or absent when the agent wrote it. */
  authoredBy?: string | null;
  reviewedBy: string | null;
  /** Null for a member who left and for automatic acceptance. */
  reviewedByEmail?: string | null;
  reviewedAt: string | null;
  reviewText: string | null;
  autoAccepted: boolean;
}

/** One clarification in Claude Code's AskUserQuestion shape. */
export interface AskedQuestion {
  question: string;
  header: string;
  options: Array<{ label: string; description: string; preview?: string }>;
  multiSelect: boolean;
}

/** Per question, in order: the chosen option labels and an optional free-text "Other". */
export interface QuestionAnswer {
  labels: string[];
  other?: string;
}

/** A saved answer of one question, with who saved it and when (absent on answers saved before slots). */
export interface AgentRunAnswerSlot extends QuestionAnswer {
  answeredBy: { userId: string; email: string | null } | null;
  answeredAt: string | null;
}

export interface AgentRunQuestion {
  requestId: string;
  kind: 'clarification' | 'repository_request';
  phase: TurnKind;
  state: 'open' | 'answered' | 'auto_answered' | 'cancelled';
  /** A round of questions asked as one request; absent from servers that predate it. */
  batch?: boolean;
  /** The heading the agent gave a round of questions asked as one request; absent from servers that predate it. */
  label?: string | null;
  /** `audience` says who answers each question; absent from servers that predate it. */
  questions: Array<AskedQuestion & { audience?: 'consultant' | 'team'; returnNote?: string }>;
  answers: QuestionAnswer[] | null;
  /**
   * Saved answers one per question, null where none; null when nothing is saved. Absent on older servers.
   * An answered round with a null here was saved in part: handed to the run before that question had an answer.
   */
  slots?: (AgentRunAnswerSlot | null)[] | null;
  askedAt: string;
  answeredAt: string | null;
  /** Null when answered automatically. */
  answeredBy: string | null;
  /** The turn that asked; absent from servers that predate it. */
  askedInTurnId?: string | null;
  /** The draft the agent saved in the turn that asked, when the question is about one. */
  draftVersion?: number | null;
}

interface AgentRunAssumption {
  phase: TurnKind;
  text: string;
}

interface RunRepository {
  key: string;
  reason: string;
  mergeOrder: number;
  origin: string;
  eligible: boolean;
  /** True once the run pushed its branch here. */
  touched?: boolean;
  lastPushedHead?: string | null;
  /** The agent's reason when it could not build or test the repository in the runner. */
  notBuiltOrTested?: string | null;
  /** Paths the latest implement turn left out of the push. */
  withheldPaths?: string[];
}

export interface AgentRunResult {
  summary: string;
  repositories: Array<{ key: string; summary: string }>;
  notes: string;
}

/** A pull request the server read back from GitHub and confirmed is the run branch's. */
export interface AgentRunPullRequest {
  repository: string;
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  created: boolean;
  verifiedAt: string;
}

export interface AgentRunJiraComment {
  state: 'pending' | 'posted' | 'not_posted' | 'skipped';
  attempts: number;
  nextAttemptAt: string | null;
  commentId?: string | null;
  reason?: string | null;
}

export interface AgentRunJiraOutcome {
  done?: AgentRunJiraComment;
  failure?: AgentRunJiraComment;
  transition?: { outcome: string; reason?: string | null };
}

/** A document a result handed in. Its version is the run's, shared with proposals, so numbers can skip. */
export interface AgentRunResultDocument {
  version: number;
  phase: string;
  title: string;
  submittedAt: string;
  /** With the text only: the images the document shows, by the relative path it names each with. */
  images?: Array<{ path: string; sha256: string }>;
}

/** Another run of the same change, with what names it and its documents. */
export interface AgentRunChangeRun {
  id: string;
  issueKey: string | null;
  displayTitle: string | null;
  workflow: Pick<RunWorkflow, 'title' | 'labels'>;
  status: RunStatus;
  failureCode: string | null;
  createdAt: string;
}

/** A run of the epic, with its pull requests and the story whose branch each opens into. */
export interface AgentRunEpicRun extends AgentRunChangeRun {
  pullRequests: Array<
    Pick<AgentRunPullRequest, 'repository' | 'number' | 'url' | 'state'> & { stackedOn: string | null }
  >;
}

/** The epic of a run's issue: its stories as the accepted plan lists them, or those that have runs. */
export interface AgentRunEpic {
  key: string;
  /** The run whose accepted proposal lists the stories, and that proposal's version. */
  planRun: { id: string; version: number } | null;
  stories: Array<{
    key: string;
    title: string | null;
    dependsOn: string[];
    /** A story of the plan that never had a run and whose dependencies each have a run that is done. */
    ready: boolean;
    runs: AgentRunEpicRun[];
    /** Departures from the plan that other stories' runs recorded against this story. */
    deviations: Array<{ runId: string; text: string }>;
  }>;
  /** Runs of the epic on issues the plan does not list. */
  otherRuns: AgentRunEpicRun[];
}

/** An accepted proposal (`spec`) or a result document of another run of the change, without its text. */
export interface AgentRunChangeDocument {
  runId: string;
  version: number;
  kind: 'spec' | 'result';
  title: string;
  submittedAt: string;
}

export interface AgentRunDetail extends AgentRun {
  /** The issue on the Jira connector's site; null when the connector has no site URL. */
  issueUrl: string | null;
  latestSpec: AgentRunSpec | null;
  /** Oldest first, without their text: the result-documents route has it. */
  resultDocuments?: AgentRunResultDocument[];
  /** The other runs of the run's change, newest first. */
  changeRuns?: AgentRunChangeRun[];
  /** Those runs' documents, newest first; each opens on its own run's page. */
  changeDocuments?: AgentRunChangeDocument[];
  epic?: AgentRunEpic | null;
  /** Members whose role is consultant, assigned to this run; only they of the consultants see it. */
  consultants: RunConsultant[];
  repositories: RunRepository[];
  result?: AgentRunResult | null;
  pullRequests?: AgentRunPullRequest[];
  jiraOutcome?: AgentRunJiraOutcome;
  droppedSeeds: Array<{ key: string; reason: string }>;
  assumptions: AgentRunAssumption[];
  openQuestion: AgentRunQuestion | null;
  /** Every question of the run, oldest first. */
  questions: AgentRunQuestion[];
}

export interface RunConsultant {
  userId: string;
  email: string;
}

export interface AgentRunList {
  runs: AgentRun[];
  nextOffset: number | null;
}

export interface AgentRunEvent {
  seq: number;
  /** The turn whose runner reported it, or which it records; null for run-level events. */
  turnId?: string | null;
  type: string;
  payload: Record<string, unknown>;
  truncated: boolean;
  createdAt: string;
}

export interface AgentRunTurnActivity {
  id: string;
  ordinal: number;
  kind: TurnKind;
  state: 'queued' | 'claimed' | 'completed' | 'abandoned';
  outcome: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  spendUsd: number | null;
  toolCalls: number;
  failedToolCalls: number;
}

/** An intent item the agent read or proposed; the nulls are an item that no longer exists. */
export interface AgentRunIntentRef {
  id: string;
  title: string | null;
  kind: string | null;
  authority: 'candidate' | 'accepted' | 'rejected' | 'superseded' | null;
  /** The domain and feature titles, joined; null for a product-level item. */
  location: string | null;
}

export interface AgentRunActivity {
  turns: AgentRunTurnActivity[];
  skills: Array<{ name: string; count: number }>;
  /** `server` is set for MCP tools. */
  tools: Array<{ name: string; server: string | null; count: number }>;
  /** Absent from servers that predate it. */
  intent?: { read: AgentRunIntentRef[]; proposed: AgentRunIntentRef[] };
}

export interface AgentRunEventPage {
  events: AgentRunEvent[];
  lastSeq: number;
}

type RunnerRefusal = 'creator_not_admin' | 'runner_incompatible' | 'startup_check_failed';

interface UsageWindow {
  /** Percent of the window used. */
  utilization: number | null;
  resetsAt: string | null;
}

/** A development runner's Claude subscription key, by label. */
export interface SubscriptionKeyStatus {
  label: string;
  active: boolean;
  exhaustedUntil: string | null;
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  /** A model's own weekly window, e.g. `Fable`. */
  models?: (UsageWindow & { name: string })[];
  checkedAt: string | null;
}

/** `average`: the mean usage of a runner's keys; `every`: the usage each of its keys has reached. */
export type KeyAlertMode = 'average' | 'every';

export interface KeyAlertLimit {
  id: string;
  name: string;
  used: number;
  threshold: number;
  over: boolean;
  /** Slack was told and is told again until the limit is under the percentage or silenced. */
  alerting: boolean;
  silencedUntil: string | null;
  acceptedBy: string | null;
}

export interface KeyAlertRunner {
  tokenId: string;
  name: string;
  keys: SubscriptionKeyStatus[];
  limits: KeyAlertLimit[];
  sendError: string | null;
}

export interface KeyAlertsView {
  /** False while Slack or the recipients are not set up. */
  sending: boolean;
  mode: KeyAlertMode;
  runners: KeyAlertRunner[];
}

export interface RunnerTokenStatus {
  id: string;
  name: string;
  tokenPrefix: string | null;
  createdBy: string;
  createdByEmail: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  lastAction: 'claim' | 'heartbeat' | 'startup_check' | null;
  protocolVersion: number | null;
  versions: {
    runner?: string;
    sdk?: string;
    claudeCode?: string;
    plugin?: string;
    subscriptionKeys?: SubscriptionKeyStatus[];
    manifest?: {
      digest?: string;
      plugins: Array<{ name: string; version?: string }>;
      /** Absent from rows a runner reported before workflows. */
      workflows?: Array<Pick<AgentRunWorkflow, 'id' | 'title' | 'phases'>>;
    };
  } | null;
  refusal: RunnerRefusal | null;
  refusalDetail: string | null;
}

export interface AvailabilityReason {
  code: string;
  message: string;
}

export interface RepositoryEligibility {
  /** The durable repository key; null until pushed with a current CLI or desktop. */
  key: string | null;
  name: string;
  eligible: boolean;
  reason: string | null;
}

export interface AgentRunSettings {
  enabled: boolean;
  runOwner: { userId: string; email: string | null; valid: boolean } | null;
  triggerLabel: string;
  /** Jira status names the issue moves to on each run event; null leaves Jira unchanged. */
  startedStatus: string | null;
  doneStatus: string | null;
  failedStatus: string | null;
  cancelledStatus: string | null;
  scopeQuestionsPolicy: QuestionsPolicy;
  implementQuestionsPolicy: QuestionsPolicy;
  scopeAcceptancePolicy: 'required' | 'automatic';
  maxSpendUsd: number;
  maxTurnDurationSeconds: number;
  maxActiveSeconds: number;
  waitingLimitSeconds: number;
  maxStartedRuns: number;
  maxRepositories: number;
  /** Name patterns (`*` matches any text); empty turns the trigger off. */
  autoContinueChecks: string[];
  autoContinueOnReview: boolean;
  maxAutoContinuations: number;
  model: string | null;
  google: { configured: boolean; sharedDriveId: string | null };
  /** A workflow left out is open to every member. */
  workflowAccess: Record<string, WorkflowAccess>;
  /** Who may answer and approve; a workflow left out is open to everyone who can open its runs. */
  workflowResponders: Record<string, WorkflowAccess>;
  /** A workflow left out is not started by a status. */
  workflowTriggers: Record<string, WorkflowTrigger>;
  keyAlertMode: KeyAlertMode;
  keyAlertFiveHourPercent: number;
  /** Also for each model's own weekly window. */
  keyAlertSevenDayPercent: number;
  /** Emails and Slack channels; empty turns the alerts off. */
  keyAlertRecipients: string[];
  slack: { configured: boolean };
  /**
   * Start, re-run and promotion need this; `repositoryReasons` stop only the workflows that use
   * repositories, `issueReasons` only those whose runs need a Jira issue.
   */
  availability: {
    available: boolean;
    reasons: AvailabilityReason[];
    repositoryReasons: AvailabilityReason[];
    issueReasons: AvailabilityReason[];
  };
  /** The Jira trigger additionally needs a valid run owner and a project key. */
  trigger: { ready: boolean; projectKeys: string[]; reasons: AvailabilityReason[] };
  repositories: RepositoryEligibility[];
  runnerTokens: RunnerTokenStatus[];
}

export type AgentRunSettingsUpdate = Partial<
  Pick<
    AgentRunSettings,
    | 'triggerLabel'
    | 'startedStatus'
    | 'doneStatus'
    | 'failedStatus'
    | 'cancelledStatus'
    | 'scopeQuestionsPolicy'
    | 'implementQuestionsPolicy'
    | 'scopeAcceptancePolicy'
    | 'maxSpendUsd'
    | 'maxTurnDurationSeconds'
    | 'maxActiveSeconds'
    | 'waitingLimitSeconds'
    | 'maxStartedRuns'
    | 'maxRepositories'
    | 'autoContinueChecks'
    | 'autoContinueOnReview'
    | 'maxAutoContinuations'
    | 'model'
    | 'workflowAccess'
    | 'workflowResponders'
    | 'workflowTriggers'
    | 'keyAlertMode'
    | 'keyAlertFiveHourPercent'
    | 'keyAlertSevenDayPercent'
    | 'keyAlertRecipients'
  >
> & { takeOverOwnership?: true };

export interface JiraStatusChoices {
  statuses: string[];
}
