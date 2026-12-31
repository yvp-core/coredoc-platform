/** The server-runner contract. Imports zod only, so the runner's dependency graph stays small. */
import { z } from 'zod';

/** Bumped on any incompatible change to the schemas below. */
export const RUNNER_PROTOCOL_VERSION = 2;

/** Every request about a turn carries the claim's lease token in this header (reads included). */
export const RUNNER_LEASE_HEADER = 'x-coredoc-lease-token';

export enum RunnerErrorCode {
  /** Expired, re-claimed or unknown lease: stop the turn. */
  LeaseLost = 'LEASE_LOST',
  RunnerIncompatible = 'RUNNER_INCOMPATIBLE',
  /** The server has already failed the run with `archive_too_large`. */
  ArchiveTooLarge = 'ARCHIVE_TOO_LARGE',
}

/**
 * A turn's kind is the id of the workflow phase it runs, or `delivery`: the turn that opens the
 * run's pull requests without an agent. `scope` and `implement` are the default workflow's phases.
 */
export enum TurnKind {
  Scope = 'scope',
  Implement = 'implement',
  Delivery = 'delivery',
}

/** The workflow a version 1 manifest, or no manifest, resolves to: scope, acceptance, implement, pull requests. */
export const DEFAULT_WORKFLOW_ID = 'default';

export enum RepositoryMode {
  Write = 'write',
  None = 'none',
}

export enum DeliveryKind {
  PullRequest = 'pull-request',
  None = 'none',
}

/** `acceptance`: the phase ends with a proposal a person accepts or sends back. `none`: it ends with a result. */
export enum PhaseGate {
  Acceptance = 'acceptance',
  None = 'none',
}

/** Whether a proposal waits for a person (`required`) or is accepted as soon as it is made (`automatic`). */
export enum ScopeAcceptancePolicy {
  Required = 'required',
  Automatic = 'automatic',
}

export const MAX_WORKFLOWS = 20;

/** What a workflow's sessions may do with one tool family; `write` is granted only together with `read`. */
export enum ToolAccess {
  Read = 'read',
  Write = 'write',
}

export const ToolAccessListSchema = z
  .array(z.enum(ToolAccess))
  .max(2)
  .refine((granted) => !granted.includes(ToolAccess.Write) || granted.includes(ToolAccess.Read), {
    error: '"write" is granted only together with "read"',
  })
  .default([]);

/**
 * The tool families a workflow grants beyond the Coredoc graph; an absent one grants nothing.
 * Every run reads product intent and may propose candidates in its final phase, unless its
 * workflow declares `issue: false`. `intent: write`
 * adds candidates in every phase, and a proposal that lists review decisions on them: the person
 * who accepts the proposal makes those decisions, in their own session. No run ever makes one.
 */
export const WorkflowToolsSchema = z.object({
  jira: ToolAccessListSchema,
  google: ToolAccessListSchema,
  intent: ToolAccessListSchema,
});
export type WorkflowTools = z.infer<typeof WorkflowToolsSchema>;

/** How much reasoning a phase's session spends; absent means Claude Code's default for the model. */
export const PHASE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type PhaseEffort = (typeof PHASE_EFFORTS)[number];
/** The width of `cloud_agent_run_turns.kind` and `cloud_agent_runs.phase`. */
export const PHASE_ID_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;
export const WORKFLOW_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

const workflowLabel = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .regex(/^\P{Cc}*$/u, { error: 'a label is plain text on one line' })
    .optional();

/** Words the run page uses for a workflow's proposal and result; an absent or empty one keeps the default wording. */
export const WORKFLOW_LABEL_FIELDS = {
  /** The noun for what the gated phase proposes, as in "Spec v1". */
  proposal: workflowLabel(40),
  /** The heading of the proposal's open items. */
  candidates: workflowLabel(80),
  /** The noun for the document a result hands in, as in "Result v2". */
  result: workflowLabel(40),
};

/**
 * Drops empty labels, and the object once none is left, so a workflow without labels has the same
 * shape (and JSON) as one advertised by a runner that predates them.
 */
export function withoutEmptyLabels(labels: {
  proposal?: string | undefined;
  candidates?: string | undefined;
  result?: string | undefined;
}): { proposal?: string; candidates?: string; result?: string } | undefined {
  const kept = Object.fromEntries(Object.entries(labels).filter(([, value]) => value));
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** Not strict: a label a newer runner adds is dropped instead of failing the whole shape. */
const WorkflowLabelsSchema = z.object(WORKFLOW_LABEL_FIELDS).transform(withoutEmptyLabels);
export type WorkflowLabels = NonNullable<z.infer<typeof WorkflowLabelsSchema>>;

export const WORKFLOW_INPUT_FIELD_TYPES = ['url', 'text', 'longtext', 'select'] as const;
export type WorkflowInputFieldType = (typeof WORKFLOW_INPUT_FIELD_TYPES)[number];

const oneLine = (what: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^\P{Cc}*$/u, { error: `${what} is plain text on one line` });

export const WORKFLOW_INPUT_FIELD = {
  /** The key the value is stored and handed to the agent under. */
  name: z.string().regex(/^[a-z][a-zA-Z0-9]{0,31}$/),
  type: z.enum(WORKFLOW_INPUT_FIELD_TYPES),
  /** What the start form calls the field. */
  label: oneLine('a label'),
  required: z.boolean().default(true),
  // `options` and `title` have no default: a field without them keeps the JSON it advertised before
  // they existed, so runners of different versions agree on a manifest that uses neither.
  /** What a `select` is chosen from; a manifest refuses it on any other type. */
  options: z.array(oneLine('an option')).min(2).max(50).optional(),
  /** The value names the run at its start; a manifest allows it on one `text` field. */
  title: z.literal(true).optional(),
};
export const MAX_WORKFLOW_INPUT_FIELDS = 8;

/**
 * What a workflow takes when a run of it starts, in place of an issue: the run keeps the values,
 * and its first phase finds or creates the issue.
 */
export const WorkflowInputSchema = z.object({
  fields: z.array(z.object(WORKFLOW_INPUT_FIELD)).min(1).max(MAX_WORKFLOW_INPUT_FIELDS),
});
export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;

/**
 * What the server needs to know of a workflow: a runner advertises it with every claim, and a run
 * keeps the one it started with. Plugins, tools and entry skills stay in the runner's manifest.
 */
export const WorkflowShapeSchema = z.object({
  id: z.string().regex(WORKFLOW_ID_PATTERN),
  title: z.string().trim().min(1).max(80),
  repositories: z.enum(RepositoryMode),
  delivery: z.enum(DeliveryKind),
  /** The server gives a turn's token the matching permissions; absent from runners before tool grants. */
  tools: WorkflowToolsSchema.default({ jira: [], google: [], intent: [] }),
  phases: z
    .array(
      z.object({
        id: z.string().regex(PHASE_ID_PATTERN),
        gate: z.enum(PhaseGate),
        model: z.string().max(100).optional(),
        effort: z.enum(PHASE_EFFORTS).optional(),
      }),
    )
    .min(1)
    .max(8),
  /** Absent from runners before labels and from workflows that keep the default wording. */
  labels: WorkflowLabelsSchema.optional(),
  /** Absent from runners before inputs and from workflows that start from an issue. */
  input: WorkflowInputSchema.optional(),
  /**
   * `false`: the run's input is its only task source, also once it has an issue; the agent gets no PRD.
   * Absent from runners before it and from workflows that take the PRD.
   */
  prd: z.literal(false).optional(),
  /**
   * `false`: a run of the workflow needs no issue; without one it ends with its result and writes
   * nothing to Jira. Absent from runners before it and from workflows whose runs need their issue.
   */
  issue: z.literal(false).optional(),
  /**
   * `true`: the runner's image has a headless browser, and the agent is told it may use it.
   * Absent from runners before it and from workflows whose image has none.
   */
  browser: z.literal(true).optional(),
  /**
   * `true`: the workflow's sessions may ask a whole round of questions as one request (`ask_questions`).
   * Absent from runners before it and from workflows that ask through AskUserQuestion only.
   */
  questionBatches: z.literal(true).optional(),
  /**
   * Whether a run of the workflow waits for a person at its proposals, in place of the workspace's
   * setting. Absent from runners before it and from workflows that follow the setting.
   */
  acceptance: z.enum(ScopeAcceptancePolicy).optional(),
});
export type WorkflowShape = z.infer<typeof WorkflowShapeSchema>;

/** The default workflow as a runner without models in its manifest advertises it. */
export const DEFAULT_WORKFLOW_SHAPE: WorkflowShape = {
  id: DEFAULT_WORKFLOW_ID,
  title: 'Story to pull request',
  repositories: RepositoryMode.Write,
  delivery: DeliveryKind.PullRequest,
  tools: { jira: [], google: [], intent: [] },
  phases: [
    { id: TurnKind.Scope, gate: PhaseGate.Acceptance },
    { id: TurnKind.Implement, gate: PhaseGate.None },
  ],
};

export enum QuestionsPolicy {
  Pause = 'pause',
  Assume = 'assume',
}

const versionString = z.string().trim().min(1).max(64);

/**
 * Cap on the state archive (Claude Code's config and session directory plus the plugin's state
 * home). The server's body-size tier for the archive route derives from it.
 */
export const MAX_STATE_ARCHIVE_BYTES = 128 * 1024 * 1024;

/**
 * Budget for the working directory's files that travel in the state archive. What does not fit is
 * left out, largest first; it never fails a turn.
 */
export const MAX_WORK_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_WORK_FILES_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_WORK_FILES = 2_000;

export enum RunFailureCode {
  InvalidRepositoryLabel = 'invalid_repository_label',
  TooManyRepositories = 'too_many_repositories',
  IssueNotReadable = 'issue_not_readable',
  RunOwnerRemoved = 'run_owner_removed',
  ConnectorInactive = 'connector_inactive',
  PluginMissing = 'plugin_missing',
  AgentError = 'agent_error',
  SessionMismatch = 'session_mismatch',
  RepositoryNotEligible = 'repository_not_eligible',
  BranchExists = 'branch_exists',
  PushRejected = 'push_rejected',
  SecretScanBlocked = 'secret_scan_blocked',
  NoOutcome = 'no_outcome',
  BudgetExhausted = 'budget_exhausted',
  WallClockExceeded = 'wall_clock_exceeded',
  WaitingExpired = 'waiting_expired',
  NoChanges = 'no_changes',
  GithubError = 'github_error',
  JiraError = 'jira_error',
  ArchiveTooLarge = 'archive_too_large',
  ReportLimitExceeded = 'report_limit_exceeded',
  DeliveryFailed = 'delivery_failed',
  RunnerLost = 'runner_lost',
  /** The agent submitted a partial or blocked result; its pull requests are still delivered. */
  IncompleteResult = 'incomplete_result',
  /** The runner's manifest no longer has the run's workflow or the turn's phase. */
  WorkflowMismatch = 'workflow_mismatch',
}

/** The failure codes a runner may report; its reason stays on the run page, never in Jira. */
export const RUNNER_FAILURE_CODES = [
  RunFailureCode.PluginMissing,
  RunFailureCode.SessionMismatch,
  RunFailureCode.AgentError,
  RunFailureCode.ArchiveTooLarge,
  RunFailureCode.BudgetExhausted,
  RunFailureCode.RepositoryNotEligible,
  RunFailureCode.BranchExists,
  RunFailureCode.PushRejected,
  RunFailureCode.SecretScanBlocked,
  RunFailureCode.GithubError,
  RunFailureCode.DeliveryFailed,
  RunFailureCode.WorkflowMismatch,
] as const;
export type RunnerFailureCode = (typeof RUNNER_FAILURE_CODES)[number];

/** Implement turns: the run's repositories. Scope turns: its eligible seeds, read only, for the bot permission check. */
export const AssignedRepositorySchema = z.object({
  key: z.string(),
  reason: z.string(),
  mergeOrder: z.number().int().nonnegative(),
  /** Never carries a credential. */
  cloneUrl: z.string().min(1),
  github: z.object({ apiBaseUrl: z.string().min(1), owner: z.string().min(1), name: z.string().min(1) }),
  /** True once this run reserved the run branch here: a run branch found on the remote is then its own. */
  branchCreated: z.boolean(),
  /** The branch the run branch starts from and its pull request targets; null means the default branch. */
  baseBranch: z.string().nullable().default(null),
  withheldPaths: z.array(z.string()),
});
export type AssignedRepository = z.infer<typeof AssignedRepositorySchema>;

const usageWindow = z.object({
  utilization: z.number().min(0).max(100).nullable(),
  resetsAt: z.iso.datetime().nullable(),
});
const UsageWindowSchema = usageWindow.nullable();
export const MAX_MODEL_WINDOWS = 10;

/** A development runner's Claude subscription keys by label, never the tokens. */
export const SubscriptionKeyStatusSchema = z.object({
  label: z.string().min(1).max(40),
  active: z.boolean(),
  /** Set while the key is at a limit: the runner uses another key until then. */
  exhaustedUntil: z.iso.datetime().nullable(),
  /**
   * When this process learned of that limit. Several processes report under one token, and the
   * server orders a limit against their readings by it. Absent from runners before it.
   */
  exhaustedSince: z.iso.datetime().nullable().optional(),
  fiveHour: UsageWindowSchema,
  sevenDay: UsageWindowSchema,
  /** A model's own weekly window, by the name Claude gives it (`Fable`). Absent from runners before it. */
  models: z
    .array(usageWindow.extend({ name: z.string().min(1).max(40) }))
    .max(MAX_MODEL_WINDOWS)
    .optional(),
  checkedAt: z.iso.datetime().nullable(),
});
export type SubscriptionKeyStatus = z.infer<typeof SubscriptionKeyStatusSchema>;
export const MAX_SUBSCRIPTION_KEYS = 20;

export const RunnerVersionsSchema = z.object({
  runner: versionString,
  sdk: versionString.optional(),
  claudeCode: versionString.optional(),
  plugin: versionString.optional(),
  /** Carried here because the server already keeps and shows this object per runner token. */
  subscriptionKeys: z.array(SubscriptionKeyStatusSchema).max(MAX_SUBSCRIPTION_KEYS).optional(),
  /** The effective runner manifest: what actually ran, for the run page. */
  manifest: z
    .object({
      /** Absent when no manifest file is baked in and the platform defaults apply. */
      digest: z.string().max(100).optional(),
      plugins: z.array(z.object({ name: z.string().max(100), version: versionString.optional() })).max(50),
      /** The workflows this runner can run; it is handed turns of these only. */
      workflows: z.array(WorkflowShapeSchema).max(MAX_WORKFLOWS).default([]),
    })
    .optional(),
});
export type RunnerVersions = z.infer<typeof RunnerVersionsSchema>;

export const ClaimRequestSchema = z.object({
  protocolVersion: z.number().int().positive(),
  versions: RunnerVersionsSchema,
});
export type ClaimRequest = z.infer<typeof ClaimRequestSchema>;

/** A closed list: the server words each code, so settings never show runner-chosen text beyond the masked detail. */
export enum RunnerStartupProblemCode {
  SdkUnusable = 'sdk_unusable',
  PluginMissing = 'plugin_missing',
  PluginErrors = 'plugin_errors',
  PluginSkillsMissing = 'plugin_skills_missing',
  BotAdmin = 'bot_admin',
  BotUnreadable = 'bot_unreadable',
  RegistryConfigInvalid = 'registry_config_invalid',
  ManifestInvalid = 'manifest_invalid',
}

/**
 * Sent instead of claiming while the start-up check fails; the next claim clears it. Added within
 * protocol version 1: a server without the route answers 404, which the runner ignores.
 *
 * Without a `code` the check passed: a runner started only to announce itself sends that, so the
 * server learns a new image's versions and workflows before any turn. A server from before this
 * refuses such a report (400).
 */
export const RunnerStartupProblemSchema = z.strictObject({
  protocolVersion: z.number().int().positive(),
  versions: RunnerVersionsSchema,
  code: z.enum(RunnerStartupProblemCode).optional(),
  /** Masked by the runner for the credentials it holds; the server redacts and caps it too. */
  detail: z.string().trim().min(1).max(500).optional(),
});
export type RunnerStartupProblem = z.infer<typeof RunnerStartupProblemSchema>;

export const RunnerStartupProblemResponseSchema = z.object({ recorded: z.literal(true) });
export type RunnerStartupProblemResponse = z.infer<typeof RunnerStartupProblemResponseSchema>;

const ChangeDocumentSchema = z.object({
  /** The earlier run it comes from: its workflow's title and the name people see the run under. */
  workflowTitle: z.string(),
  runName: z.string().nullable(),
  kind: z.enum(['spec', 'result']),
  version: z.number().int().positive(),
  title: z.string(),
  submittedAt: z.iso.datetime(),
  /** `epic`: the specification of the run's epic. `sibling`: a run of another story of that epic. */
  relation: z.enum(['change', 'epic', 'sibling']).default('change'),
});

/** `partial` covers only the listed stories of the run's issue; `final` covers the whole issue. */
export const ReleaseScopeSchema = z.object({
  mode: z.enum(['partial', 'final']),
  issueKeys: z.array(z.string()),
});
export type ReleaseScope = z.infer<typeof ReleaseScopeSchema>;

export const TurnAssignmentSchema = z.object({
  turn: z.object({
    id: z.uuid(),
    kind: z.string().min(1).max(16),
    ordinal: z.number().int().positive(),
    /** 1 on the first claim; raised each time an expired lease re-queues the turn. */
    attempt: z.number().int().positive(),
    inputText: z.string().nullable(),
  }),
  lease: z.object({
    token: z.uuid(),
    expiresAt: z.iso.datetime(),
  }),
  run: z.object({
    id: z.uuid(),
    /** Null until the first phase of a run started from an input attaches its issue. */
    issueKey: z.string().nullable(),
    /** The values the run started with, by field name; null for a run started from an issue. */
    input: z.record(z.string(), z.string()).nullable().default(null),
    questionsPolicy: z.enum(QuestionsPolicy),
    scopeAcceptancePolicy: z.enum(ScopeAcceptancePolicy),
    /** Null means Claude Code's default model. */
    model: z.string().nullable(),
    /** What the person who started the run wrote for the agent; absent from older servers. */
    notes: z.string().nullable().default(null),
    /** What a release review covers, fixed when the run was created; null for every other run and from older servers. */
    releaseScope: ReleaseScopeSchema.nullable().default(null),
    sessionId: z.uuid(),
    remainingSpendUsd: z.number(),
    /** The SDK reports a resumed session's cost cumulatively, so a turn's spend is the result's total minus this. */
    priorSessionSpendUsd: z.number().nonnegative(),
    maxTurnDurationSeconds: z.number().int().positive(),
    seeds: z.array(z.string()),
    branch: z.string().min(1),
  }),
  /** The workflow the run started with; the turn's kind is one of its phases, or `delivery`. */
  workflow: WorkflowShapeSchema,
  prd: z.object({ markdown: z.string() }).nullable(),
  acceptedSpec: z
    .object({
      version: z.number().int().positive(),
      /** The accepted scope's title; absent from older servers. */
      title: z.string().nullable().default(null),
      markdown: z.string(),
      /** Null when the system accepted it under automatic acceptance. */
      acceptedBy: z.string().nullable(),
      acceptedAt: z.iso.datetime(),
      /** sha256 of the markdown, hex. */
      digest: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .nullable(),
  /**
   * The accepted proposals and result documents of the earlier runs of the run's change, newest
   * first; `omitted` names the ones the server left out to keep the assignment small. Null when
   * there are none, and from older servers.
   */
  changeDocuments: z
    .object({
      documents: z.array(ChangeDocumentSchema.extend({ markdown: z.string() })),
      omitted: z.array(ChangeDocumentSchema),
    })
    .nullable()
    .default(null),
  repositories: z.array(AssignedRepositorySchema),
  /**
   * Scope and implement turns: the workspace's eligible repositories `read_repo` may clone, and in
   * scope turns the ones the runner lists base-branch candidates from (branches containing the parent
   * epic's key).
   */
  branchScan: z
    .object({
      epicKey: z.string().nullable(),
      repositories: z.array(z.object({ key: z.string(), cloneUrl: z.string().min(1) })),
      /** `read_repo` clones at most this many distinct repositories per turn. */
      maxReads: z.number().int().positive(),
      /** Scope turns: the run branches of the epic's other stories, offered as bases where they exist. */
      siblings: z.array(z.object({ issueKey: z.string(), branch: z.string() })).default([]),
    })
    .nullable()
    .default(null),
  /** Delivery turns only; pull requests in merge order. */
  delivery: z
    .object({
      pullRequests: z.array(z.object({ key: z.string(), title: z.string().min(1), body: z.string() })),
    })
    .nullable()
    .default(null),
  /** Minted at claim and deleted when the turn ends; `path` resolves against the runner's API base. */
  mcp: z.object({ token: z.string().min(1), path: z.string().startsWith('/') }).nullable(),
  hasStateArchive: z.boolean(),
  /**
   * Keyed by question text. The resumed session re-runs the deferred AskUserQuestion call and the
   * runner's pre-tool hook supplies these answers.
   */
  answer: z
    .object({
      requestId: z.uuid(),
      toolUseId: z.string(),
      answers: z.record(z.string(), z.string()),
    })
    .nullable(),
  /** An added repository is also among `repositories`. */
  repositoryDecision: z.object({ key: z.string(), added: z.boolean() }).nullable(),
});
export type TurnAssignment = z.infer<typeof TurnAssignmentSchema>;

export const HeartbeatRequestSchema = z.object({
  versions: RunnerVersionsSchema,
});
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>;

export const HeartbeatResponseSchema = z.object({
  /** True when the run became terminal: end the session, skip pushes, do not complete. */
  stop: z.boolean(),
  leaseExpiresAt: z.iso.datetime(),
});
export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>;

/**
 * Which subscription key the turn's session should run on. Asked before each session and after each
 * limit, so the runners of one token spread over their keys. Added within protocol version 2: a
 * server without the route answers 404 and the runner chooses by what it knows itself.
 */
export const AssignSubscriptionKeyRequestSchema = z.object({
  /** The model the session will run; null means Claude Code's default model. */
  model: z.string().max(128).nullable(),
  /** The keys as this runner knows them, in configured order. */
  keys: z.array(SubscriptionKeyStatusSchema).min(1).max(MAX_SUBSCRIPTION_KEYS),
});
export type AssignSubscriptionKeyRequest = z.infer<typeof AssignSubscriptionKeyRequestSchema>;

export const AssignSubscriptionKeyResponseSchema = z.object({
  /** Null when no key can run the model now. */
  label: z.string().nullable(),
  /** The same keys as all runners of the token know them together. */
  keys: z.array(SubscriptionKeyStatusSchema),
});
export type AssignSubscriptionKeyResponse = z.infer<typeof AssignSubscriptionKeyResponseSchema>;

export const AGENT_TODO_STATUSES = ['pending', 'in_progress', 'completed'] as const;

const boundedText = z.string().max(16_384);

/** Caps on the structured activity events; each event stays well under the server's stored-payload cap. */
export const MAX_TOOL_TARGET_CHARS = 500;
export const MAX_TOOL_SUMMARY_CHARS = 200;
export const MAX_TOOL_ERROR_OUTPUT_CHARS = 4_000;
export const MAX_TOOL_INTENT_IDS = 50;
export const MAX_AGENT_MESSAGE_CHARS = 4_000;

/**
 * Status, turn and run events are server-owned and deliberately absent, so a runner cannot forge a
 * status change. `message`, `tool`, `skill` and `result` were added within protocol version 1 and
 * replace `raw`; a server must still accept `raw` from older runners. Upgrade the server first.
 */
export const RunnerEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('phase'), phase: z.string().min(1).max(64) }),
  z.object({
    type: z.literal('todos'),
    items: z.array(z.object({ text: z.string().max(2_000), status: z.enum(AGENT_TODO_STATUSES) })).max(200),
  }),
  z.object({ type: z.literal('raw'), text: boundedText }),
  z.object({ type: z.literal('message'), text: z.string().max(MAX_AGENT_MESSAGE_CHARS) }),
  /** One tool call, reported when its result arrives (or when the session ended without one). */
  z.object({
    type: z.literal('tool'),
    /** The tool's name; for an MCP tool, the name within its server. */
    name: z.string().min(1).max(200),
    server: z.string().min(1).max(200).optional(),
    target: z.string().max(MAX_TOOL_TARGET_CHARS).optional(),
    summary: z.string().max(MAX_TOOL_SUMMARY_CHARS).optional(),
    isError: z.boolean(),
    errorOutput: z.string().max(MAX_TOOL_ERROR_OUTPUT_CHARS).optional(),
    /** Items a `get_intent_context` returned, or an `intent_propose` created or updated. */
    intentIds: z.array(z.string().min(1).max(200)).max(MAX_TOOL_INTENT_IDS).optional(),
  }),
  /** A skill the agent loaded, by its full name (`plugin:skill`). */
  z.object({ type: z.literal('skill'), name: z.string().min(1).max(200) }),
  z.object({
    type: z.literal('result'),
    summary: z.string().max(4_000),
    points: z.array(z.string().max(2_000)).max(100),
  }),
  z.object({
    type: z.literal('done'),
    ok: z.boolean(),
    error: boundedText.optional(),
    costUsd: z.number().nonnegative().optional(),
    numTurns: z.number().int().nonnegative().optional(),
    durationMs: z.number().int().nonnegative().optional(),
  }),
]);
export type RunnerEvent = z.infer<typeof RunnerEventSchema>;

export const MAX_EVENTS_PER_BATCH = 100;

export const EventBatchSchema = z.object({
  events: z.array(RunnerEventSchema).min(1).max(MAX_EVENTS_PER_BATCH),
});
export type EventBatch = z.infer<typeof EventBatchSchema>;

export const EventBatchResponseSchema = z.object({
  seqs: z.array(z.number().int().positive()),
  stop: z.boolean(),
});
export type EventBatchResponse = z.infer<typeof EventBatchResponseSchema>;

/** Null when no SDK result arrived (spend unknown). */
export const TurnSpendSchema = z
  .object({
    costUsd: z.number().nonnegative(),
    sdkTurns: z.number().int().nonnegative().optional(),
  })
  .nullable();

export const TurnOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ended') }),
  z.object({ kind: z.literal('failed'), code: z.enum(RUNNER_FAILURE_CODES), reason: z.string().max(2_000) }),
  /** Duration limit or SDK turn cap reached without a run-control outcome: the work is pushed and the run continues. */
  z.object({ kind: z.literal('checkpoint') }),
  /**
   * The model stayed unavailable through Claude Code's own retries. The server re-queues the turn,
   * consuming an attempt; the last attempt fails the run with `agent_error` and this reason.
   */
  z.object({ kind: z.literal('transient'), reason: z.string().max(2_000) }),
]);
export type TurnOutcome = z.infer<typeof TurnOutcomeSchema>;

/** Above this a withheld workflow diff is reported by its paths only. */
export const MAX_WORKFLOW_DIFF_BYTES = 64 * 1024;

const repositoryPath = z.string().min(1).max(1_024);
const commitSha = z.string().regex(/^[0-9a-f]{40,64}$/);

export const RepositoryReportSchema = z.object({
  key: z.string().trim().min(1).max(255),
  /** Null when the run branch is not on the remote. */
  pushedHead: commitSha.nullable(),
  /** Reported by path only. */
  withheldPaths: z.array(repositoryPath).max(500),
  /** `diff` only when it passed the secret scan and fits the cap. */
  workflowDiff: z
    .object({
      paths: z.array(repositoryPath).min(1).max(100),
      diff: z.string().max(MAX_WORKFLOW_DIFF_BYTES).nullable(),
      note: z.string().max(500).nullable(),
    })
    .nullable(),
  /** Binary files the secret scan could not review; listed for a person instead of blocking the push. */
  binaryPaths: z.array(repositoryPath).max(500),
});
export type RepositoryReport = z.infer<typeof RepositoryReportSchema>;

/** Untrusted: the server reads every reported pull request back from GitHub and re-checks an unchanged repository. */
export const DeliveryReportSchema = z.object({
  key: z.string().trim().min(1).max(255),
  /** Null when GitHub refused a pull request for having no commits. */
  pullRequest: z.object({ number: z.number().int().positive() }).nullable(),
});
export type DeliveryReport = z.infer<typeof DeliveryReportSchema>;

export const CompleteTurnRequestSchema = z.object({
  outcome: TurnOutcomeSchema,
  spend: TurnSpendSchema,
  versions: RunnerVersionsSchema,
  repositories: z.array(RepositoryReportSchema).max(50).default([]),
  /** Reported even after a stop. */
  deliveries: z.array(DeliveryReportSchema).max(50).default([]),
  /** The failure reason when a second outcome-less turn in a row fails the run. */
  lastMessage: z.string().max(2_000).nullable().optional(),
});
export type CompleteTurnRequest = z.input<typeof CompleteTurnRequestSchema>;
export type CompleteTurn = z.output<typeof CompleteTurnRequestSchema>;

export const CompleteTurnResponseSchema = z.object({
  completed: z.literal(true),
});
export type CompleteTurnResponse = z.infer<typeof CompleteTurnResponseSchema>;

const shortText = z.string().trim().min(1).max(2_000);

/** Size cap on a proposal's spec markdown; the server also checks it in bytes. */
export const MAX_SPEC_MARKDOWN_CHARS = 256 * 1024;

/** Caps on the images a result's document shows; the server's body-size tier for the image route derives from the first. */
export const MAX_DOCUMENT_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_DOCUMENT_IMAGES = 20;
export const DOCUMENT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type DocumentImageType = (typeof DOCUMENT_IMAGE_TYPES)[number];

/** By the leading bytes, never by a name: null for anything that is not a PNG, a JPEG or a WebP. */
export function documentImageType(bytes: Uint8Array): DocumentImageType | null {
  const starts = (signature: number[], at = 0) => signature.every((byte, index) => bytes[at + index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

/** An image the document refers to by `path`, uploaded before the result under its content hash. */
export const DocumentImageSchema = z.object({
  path: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  contentType: z.enum(DOCUMENT_IMAGE_TYPES),
  bytes: z.number().int().positive().max(MAX_DOCUMENT_IMAGE_BYTES),
});
export type DocumentImage = z.infer<typeof DocumentImageSchema>;

const issueKeyText = z.string().trim().min(1).max(64);

/** Bounds shapes only; the server checks the scope rules and returns broken ones to the agent as a tool error. */
export const ProposeScopeRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(4_000),
  specMarkdown: z.string().min(1).max(MAX_SPEC_MARKDOWN_CHARS),
  repositories: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(255),
        reason: shortText,
        changes: shortText,
        /** Omitted for the default branch; the server checks it exists. */
        baseBranch: z.string().trim().min(1).max(255).optional(),
      }),
    )
    .max(50),
  /**
   * True when the finding is that no repository needs a change: the proposal then lists none, and
   * accepting it ends the run with the proposal as its outcome.
   */
  noCodeChange: z.boolean().default(false),
  /** Repository keys in the order their pull requests should merge; defaults to the listed order. */
  mergeOrder: z.array(z.string().trim().min(1).max(255)).max(50).default([]),
  risks: z.array(shortText).max(50).default([]),
  intentReferences: z.array(z.string().trim().min(1).max(500)).max(100).default([]),
  assumptions: z.array(shortText).max(50).default([]),
  droppedSeeds: z
    .array(z.object({ key: z.string().trim().min(1).max(255), reason: shortText }))
    .max(50)
    .default([]),
  /** Product questions the PRD leaves open; never decided by the agent. */
  candidates: z
    .array(z.object({ question: shortText, blocks: shortText }))
    .max(50)
    .default([]),
  /**
   * Review decisions on product intent that accepting this proposal makes, as the person who accepts
   * it: the `authorizingSource` and `decisions` of an intent review. The server checks their shape;
   * only a workflow that grants `intent: write` may send them.
   */
  intentReview: z
    .object({
      authorizingSource: z.record(z.string(), z.unknown()),
      decisions: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
    })
    .optional(),
  /**
   * Product rules this release puts into production. Accepting the proposal records their delivery, as
   * the person who accepts it; only a workflow that grants `intent: write` may send them.
   */
  intentDelivery: z.object({ itemIds: z.array(z.string().trim().min(1).max(255)).min(1).max(200) }).optional(),
  /** A run on an epic only: its stories, what each builds on and the proposed repositories it touches. */
  stories: z
    .array(
      z.object({
        key: issueKeyText,
        dependsOn: z.array(issueKeyText).max(50).default([]),
        repositories: z.array(z.string().trim().min(1).max(255)).max(50).default([]),
      }),
    )
    .max(50)
    .default([]),
  /** A run on a story only: where it departs from its epic's specification, and the stories that affects. */
  epicDeviations: z
    .array(z.object({ stories: z.array(issueKeyText).max(50).default([]), text: shortText }))
    .max(20)
    .default([]),
});
export type ProposeScopeRequest = z.input<typeof ProposeScopeRequestSchema>;
export type ProposeScope = z.output<typeof ProposeScopeRequestSchema>;

export const ProposeScopeResponseSchema = z.discriminatedUnion('accepted', [
  /** Stored as this turn's draft version; published when the turn completes. */
  z.object({ accepted: z.literal(true), version: z.number().int().positive(), stop: z.boolean() }),
  z.object({ accepted: z.literal(false), errors: z.array(z.string()).min(1), stop: z.boolean() }),
]);
export type ProposeScopeResponse = z.infer<typeof ProposeScopeResponseSchema>;

/** Claude Code's AskUserQuestion shape; the host adds the free-text "Other" answer. */
export const AskedQuestionSchema = z.object({
  question: z.string().trim().min(1).max(2_000),
  header: z.string().trim().min(1).max(64),
  options: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(200),
        description: z.string().max(2_000),
        preview: z.string().max(16_384).optional(),
      }),
    )
    .min(2)
    .max(4),
  multiSelect: z.boolean().default(false),
});
export type AskedQuestion = z.output<typeof AskedQuestionSchema>;

/** What one AskUserQuestion call holds. */
export const MAX_QUESTIONS_PER_CALL = 4;
/** What one `ask_questions` request holds. */
export const MAX_QUESTIONS_PER_BATCH = 500;
/** The questions of a batch as JSON; with the last phase's document the report stays under the server's body limit. */
export const MAX_QUESTION_BATCH_BYTES = 512 * 1024;
/** The name the runner reports a batch under in place of an AskUserQuestion call's id. */
export const ASK_QUESTIONS_TOOL = 'ask_questions';

/** One line a person can read: no control, line-separator or invisible formatting (bidi, zero-width) character. */
export const QuestionBatchLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u, { error: 'a label is plain text on one line' })
  .regex(/[\p{L}\p{N}\p{P}\p{S}]/u, { error: 'a label has at least one visible character' });

/**
 * One line per question of a batch, numbered from 1 in the order asked, so line n is always
 * question n: every line break of an answer, the Unicode ones included, becomes a space, and a question
 * without an answer keeps its number.
 */
export function numberedAnswers(answers: readonly string[]): string[] {
  return answers.map((answer, index) =>
    `${index + 1}. ${answer.replace(/\s*[\r\n\v\f\u0085\u2028\u2029]+\s*/g, ' ').trim()}`.trimEnd(),
  );
}

export const ReportQuestionRequestSchema = z.object({
  /** The AskUserQuestion call's tool use id; the resume turn re-runs that call. */
  toolUseId: z.string().min(1).max(255),
  /** More than `MAX_QUESTIONS_PER_CALL` only in a batch. */
  questions: z.array(AskedQuestionSchema).min(1).max(MAX_QUESTIONS_PER_BATCH),
  /**
   * Present for a request made through `ask_questions`: no call is re-run, the answers arrive as the
   * resume turn's text. `label` is the request's heading on the pages.
   */
  batch: z.object({ label: QuestionBatchLabelSchema.optional() }).optional(),
  /** The last phase's document as it stands when the question is asked; kept as a draft the person reads beside it. */
  documentMarkdown: z.string().min(1).max(MAX_SPEC_MARKDOWN_CHARS).optional(),
});
export type ReportQuestionRequest = z.input<typeof ReportQuestionRequestSchema>;
export type ReportQuestion = z.output<typeof ReportQuestionRequestSchema>;

export const ReportQuestionResponseSchema = z.discriminatedUnion('state', [
  /** Pause policy: the question waits for a person; defer the call so the session ends without losing it. */
  z.object({ state: z.literal('open'), requestId: z.uuid(), stop: z.boolean() }),
  /** Assume policy: answer the call at once with these answers, keyed by question text. */
  z.object({
    state: z.literal('auto_answered'),
    requestId: z.uuid(),
    answers: z.record(z.string(), z.string()),
    stop: z.boolean(),
  }),
  /** Not recorded (the run ended, or a question is already open); do not let the call through. */
  z.object({
    state: z.literal('refused'),
    reason: z.string(),
    /** A question of the run already waits for a person: the turn ends as it does after a recorded one. */
    waiting: z.literal(true).optional(),
    stop: z.boolean(),
  }),
]);
export type ReportQuestionResponse = z.infer<typeof ReportQuestionResponseSchema>;

export const RunnerErrorBodySchema = z.object({
  code: z.string().optional(),
  message: z.union([z.string(), z.array(z.string())]).optional(),
});

export enum ResultStatus {
  Complete = 'complete',
  Partial = 'partial',
  Blocked = 'blocked',
}

/** Ends the turn; the run moves to delivery only when the end-of-turn push touched a repository. */
export const SubmitResultRequestSchema = z.object({
  summary: z.string().trim().min(1).max(4_000),
  repositories: z
    .array(z.object({ key: z.string().trim().min(1).max(255), summary: shortText }))
    .max(50)
    .default([]),
  assumptions: z.array(shortText).max(50).default([]),
  notBuiltOrTested: z
    .array(z.object({ key: z.string().trim().min(1).max(255), reason: shortText }))
    .max(50)
    .default([]),
  notes: z.string().trim().max(4_000).default(''),
  /** `partial` and `blocked` need `unmetCriteria`; the run then ends `incomplete_result` after delivery. */
  status: z.enum(ResultStatus).default(ResultStatus.Complete),
  unmetCriteria: z.array(shortText).max(50).default([]),
  /** The document the run produced, kept as a version of the run; the server also checks its size in bytes. */
  documentMarkdown: z.string().min(1).max(MAX_SPEC_MARKDOWN_CHARS).optional(),
  /** The run's title when left out. */
  documentTitle: z.string().trim().min(1).max(200).optional(),
  /** The server keeps a result only when it holds each of them for this run with that hash, type and size. */
  documentImages: z.array(DocumentImageSchema).max(MAX_DOCUMENT_IMAGES).optional(),
});
export type SubmitResultRequest = z.input<typeof SubmitResultRequestSchema>;
export type SubmitResult = z.output<typeof SubmitResultRequestSchema>;

export const SubmitResultResponseSchema = z.discriminatedUnion('accepted', [
  /** Stored as this turn's result; the completion transaction applies it. */
  z.object({ accepted: z.literal(true), stop: z.boolean() }),
  z.object({ accepted: z.literal(false), errors: z.array(z.string()).min(1), stop: z.boolean() }),
]);
export type SubmitResultResponse = z.infer<typeof SubmitResultResponseSchema>;

/** Runner-local, scope and implement: a shallow read-only clone of a workspace repository at a branch. */
export const ReadRepoRequestSchema = z.object({
  key: z.string().trim().min(1).max(255),
  /** The default branch when omitted. */
  branch: z.string().trim().min(1).max(255).optional(),
});

/** Runner-local, scope and implement: the branches of a workspace repository, without cloning it. */
export const ListBranchesRequestSchema = z.object({
  key: z.string().trim().min(1).max(255),
  /** Only branches whose name contains this text, whatever its case: an issue key, for example. */
  contains: z.string().trim().min(1).max(255).optional(),
});

/** Validated like proposal repositories and against the repository cap. */
export const RequestRepoRequestSchema = z.object({
  key: z.string().trim().min(1).max(255),
  reason: shortText,
});
export type RequestRepoRequest = z.input<typeof RequestRepoRequestSchema>;
export type RequestRepo = z.output<typeof RequestRepoRequestSchema>;

export const RequestRepoResponseSchema = z.discriminatedUnion('state', [
  /** Appended under automatic acceptance, or already there: clone it unless this turn has, and continue. */
  z.object({ state: z.literal('added'), repository: AssignedRepositorySchema, stop: z.boolean() }),
  /** Required acceptance: a person decides when the turn ends, so end it. */
  z.object({ state: z.literal('requested'), stop: z.boolean() }),
  /** Nothing was recorded. */
  z.object({ state: z.literal('rejected'), errors: z.array(z.string()).min(1), stop: z.boolean() }),
]);
export type RequestRepoResponse = z.infer<typeof RequestRepoResponseSchema>;

/** The first phase of a run started from an input: the issue the agent found or created for it. */
export const AttachIssueRequestSchema = z.object({
  issueKey: z
    .string()
    .trim()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}-[1-9][0-9]{0,17}$/, { error: 'an issue key such as PROJ-12' })
    .transform((key) => key.toUpperCase()),
});
export type AttachIssueRequest = z.input<typeof AttachIssueRequestSchema>;
export type AttachIssue = z.output<typeof AttachIssueRequestSchema>;

export const AttachIssueResponseSchema = z.discriminatedUnion('accepted', [
  /** The run's issue from now on; attaching the same issue again answers the same. */
  z.object({ accepted: z.literal(true), issueKey: z.string(), stop: z.boolean() }),
  z.object({ accepted: z.literal(false), errors: z.array(z.string()).min(1), stop: z.boolean() }),
]);
export type AttachIssueResponse = z.infer<typeof AttachIssueResponseSchema>;

/** The first phase of a run started from an input: the name people see the run under. */
export const SetRunTitleRequestSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^\P{Cc}*$/u, { error: 'a title is plain text on one line' }),
});
export type SetRunTitleRequest = z.input<typeof SetRunTitleRequestSchema>;
export type SetRunTitle = z.output<typeof SetRunTitleRequestSchema>;

export const SetRunTitleResponseSchema = z.discriminatedUnion('accepted', [
  /** `title` is the run's title now: the one sent, or the one the run already had, which is kept. */
  z.object({ accepted: z.literal(true), title: z.string(), stop: z.boolean() }),
  z.object({ accepted: z.literal(false), errors: z.array(z.string()).min(1), stop: z.boolean() }),
]);
export type SetRunTitleResponse = z.infer<typeof SetRunTitleResponseSchema>;

/** Sent before the runner's first push of the run branch to a repository. */
export const ReserveBranchRequestSchema = z.object({
  repository: z.string().trim().min(1).max(255),
});
export type ReserveBranchRequest = z.infer<typeof ReserveBranchRequestSchema>;

export const ReserveBranchResponseSchema = z.object({
  reserved: z.literal(true),
  branch: z.string(),
});
export type ReserveBranchResponse = z.infer<typeof ReserveBranchResponseSchema>;

/**
 * A scope title without the run's own issue key in front. Agents tend to write
 * `KEY: outcome`, and pull request titles and commit subjects prefix the key
 * themselves.
 */
export function withoutIssueKey(issueKey: string | null, title: string): string {
  if (issueKey === null) return title.trim();
  const key = issueKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return title.trim().replace(new RegExp(`^${key}(?![A-Za-z0-9])\\s*[:\\-–—]?\\s*`, 'i'), '');
}
