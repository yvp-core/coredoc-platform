/** A deployment's runner configuration, baked into its runner image; absent keys keep the platform defaults. */
import { z } from 'zod';
import {
  DEFAULT_WORKFLOW_SHAPE,
  DeliveryKind,
  MAX_WORKFLOW_INPUT_FIELDS,
  MAX_WORKFLOWS,
  PHASE_EFFORTS,
  type PhaseEffort,
  PHASE_ID_PATTERN,
  PhaseGate,
  ScopeAcceptancePolicy,
  ToolAccess,
  ToolAccessListSchema,
  type WorkflowTools,
  RepositoryMode,
  TurnKind,
  WORKFLOW_ID_PATTERN,
  WORKFLOW_INPUT_FIELD,
  WORKFLOW_LABEL_FIELDS,
  type WorkflowInput,
  type WorkflowLabels,
  type WorkflowShape,
  withoutEmptyLabels,
} from './protocol.js';

/** The plugin the default phase prompts run; a manifest may leave it out only when every phase names an entry skill. */
export const CORE_PLUGIN_NAME = 'coredoc-workflows';

const model = z.string().trim().min(1).max(100);

/**
 * `claude-opus-5-5` is of the family `opus`: a subscription counts a model's own usage limit by it.
 * Null for an alias (`opus`) and for any id of another form.
 */
export function modelFamily(id: string | null | undefined): string | null {
  return id?.match(/^claude-([a-z]+)-/)?.[1] ?? null;
}
const effort = z.enum(PHASE_EFFORTS);
/** `<plugin>:<skill>`; the run-control tools are refused until the session has invoked it. */
const entrySkill = z.string().regex(/^[^:\s]+:[^:\s]+$/);
const plugins = z
  .array(z.strictObject({ path: z.string().startsWith('/') }))
  .min(1)
  .max(10);
const tools = z
  .strictObject({ jira: ToolAccessListSchema, google: ToolAccessListSchema, intent: ToolAccessListSchema })
  .default({ jira: [], google: [], intent: [] });

/**
 * Built-in tools the runner refuses unless a workflow names them: they read the public web, so
 * what they return is text nobody in the deployment wrote.
 */
export const OPT_IN_TOOLS = ['WebFetch', 'WebSearch'] as const;
export type OptInTool = (typeof OPT_IN_TOOLS)[number];
const allowTools = z
  .array(z.enum(OPT_IN_TOOLS))
  .refine((names) => new Set(names).size === names.length, { error: 'a tool is named twice' })
  .default([]);

/** The runner's run-control server; `coredoc` anywhere in a name would make its tools count as Coredoc reads. */
const RESERVED_MCP_SERVERS = new Set(['agent_run']);
/** Set by the runner on every request to a workflow's server, so a manifest cannot forge the run's identity. */
export const RUN_CONTEXT_HEADER_PREFIX = 'x-coredoc-';
/** A header or environment value read from a runner variable at start-up. */
export const ENV_REFERENCE = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;
const oneLine = z
  .string()
  .min(1)
  .regex(/^[^\r\n]*$/);
const httpMcpServer = z.strictObject({
  url: z.url({ protocol: /^https?$/ }),
  headers: z
    .record(
      z
        .string()
        .regex(/^[A-Za-z0-9-]+$/)
        .refine((name) => !name.toLowerCase().startsWith(RUN_CONTEXT_HEADER_PREFIX), {
          error: `${RUN_CONTEXT_HEADER_PREFIX}* headers are set by the runner`,
        }),
      oneLine,
    )
    .default({}),
});
/**
 * A program of the runner image: Claude Code starts it for the session and speaks MCP over its stdio.
 * An absolute path, so nothing in the repository checkout or on `PATH` can stand in for it.
 */
const stdioMcpServer = z.strictObject({
  command: oneLine.startsWith('/'),
  args: z.array(oneLine).max(32).default([]),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), oneLine).default({}),
});
/**
 * MCP servers a deployment gives to this workflow's sessions, beyond the platform's own: one it runs
 * itself over HTTP, or a program in the runner image. A header or environment value is literal, or
 * `env:<VARIABLE>` for a runner variable.
 */
const mcpServers = z
  .record(
    z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,31}$/)
      .refine((name) => !RESERVED_MCP_SERVERS.has(name) && !name.includes('coredoc'), {
        error: 'the name is reserved for the runner',
      }),
    z.union([httpMcpServer, stdioMcpServer]),
  )
  .refine((servers) => Object.keys(servers).length <= 10, { error: 'at most 10 servers' })
  .default({});
export type WorkflowMcpServers = z.infer<typeof mcpServers>;

/**
 * The only tools of a workflow's own server a phase may call; a server not named is not limited.
 * An allow-list, so a tool the server adds later is refused until the manifest names it.
 */
const mcpTools = z.record(z.string(), z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)).max(200)).optional();

/** A file or directory of a repository, relative to its root; kept without a trailing slash. */
const writePath = z
  .string()
  .max(200)
  .transform((path) => path.replace(/\/$/, ''))
  .refine((path) => !/[\\\0]/.test(path) && path.split('/').every((part) => part && part !== '.' && part !== '..'), {
    error: 'must be a relative path inside the repository, with "/" between its parts and no "." or ".." part',
  });

const V1PhaseSchema = z.strictObject({
  model: model.optional(),
  effort: effort.optional(),
  entrySkill: entrySkill.optional(),
});

const ManifestV1Schema = z.strictObject({
  version: z.literal(1),
  plugins: plugins.optional(),
  tools,
  phases: z
    .strictObject({ scope: V1PhaseSchema.default({}), implement: V1PhaseSchema.default({}) })
    .default({ scope: {}, implement: {} }),
});

const WorkflowSchema = z.strictObject({
  title: z.string().trim().min(1).max(80),
  repositories: z.enum(RepositoryMode),
  delivery: z.enum(DeliveryKind),
  plugins,
  tools,
  allowTools,
  mcpServers,
  phases: z
    .array(
      z.strictObject({
        id: z.string().regex(PHASE_ID_PATTERN),
        gate: z.enum(PhaseGate),
        model: model.optional(),
        effort: effort.optional(),
        fallback: z.strictObject({ model, effort: effort.optional() }).optional(),
        entrySkill,
        mcpTools,
      }),
    )
    .min(1)
    .max(8),
  labels: z.strictObject(WORKFLOW_LABEL_FIELDS).transform(withoutEmptyLabels).optional(),
  input: z
    .strictObject({ fields: z.array(z.strictObject(WORKFLOW_INPUT_FIELD)).min(1).max(MAX_WORKFLOW_INPUT_FIELDS) })
    .optional(),
  prd: z.literal(false).optional(),
  issue: z.literal(false).optional(),
  browser: z.literal(true).optional(),
  acceptance: z.enum(ScopeAcceptancePolicy).optional(),
  writePaths: z.array(writePath).min(1).max(16).optional(),
  questionBatches: z.boolean().optional(),
});

const ManifestV2Schema = z.strictObject({
  version: z.literal(2),
  workflows: z.record(z.string().regex(WORKFLOW_ID_PATTERN), WorkflowSchema),
});

export const AgentRunManifestSchema = z.discriminatedUnion('version', [ManifestV1Schema, ManifestV2Schema]);

export interface WorkflowPhase {
  id: string;
  gate: PhaseGate;
  model?: string;
  effort?: PhaseEffort;
  /**
   * The model the phase's session runs on while no subscription key can run `model`, of another
   * family; without an effort of its own it keeps the phase's. Not advertised to the server.
   */
  fallback?: { model: string; effort?: PhaseEffort };
  /** Absent only in the default workflow, whose phases then run the built-in prompts. */
  entrySkill?: string;
  /** Per server of the workflow, the only tools this phase may call. */
  mcpTools?: Record<string, string[]>;
}

export interface ResolvedWorkflow {
  id: string;
  title: string;
  repositories: RepositoryMode;
  delivery: DeliveryKind;
  plugins: Array<{ path: string }>;
  tools: WorkflowTools;
  allowTools: OptInTool[];
  mcpServers: WorkflowMcpServers;
  phases: WorkflowPhase[];
  labels?: WorkflowLabels;
  /** What a run of the workflow takes at start in place of an issue. */
  input?: WorkflowInput;
  /** `false`: the input stays the only task source once the run has an issue. */
  prd?: false;
  /** `false`: a run needs no issue, neither to start nor to end. */
  issue?: false;
  /** `true`: the image this manifest ships in has a headless browser the agent may use. */
  browser?: true;
  /** Whether a run waits for a person at its proposals; absent follows the workspace's setting. */
  acceptance?: ScopeAcceptancePolicy;
  /** The only paths the runner pushes changes under, in every repository of a run; not advertised to the server. */
  writePaths?: string[];
  /** `true`: the sessions get `ask_questions`, which asks a whole round of questions from a file as one request. */
  questionBatches?: boolean;
}

export interface ResolvedManifest {
  workflows: ResolvedWorkflow[];
}

export class ManifestError extends Error {}

type V1Phases = z.infer<typeof ManifestV1Schema>['phases'];

function defaultWorkflow(
  pluginPaths: Array<{ path: string }>,
  granted: WorkflowTools,
  phases: V1Phases,
): ResolvedWorkflow {
  const [scope, implement] = DEFAULT_WORKFLOW_SHAPE.phases;
  return {
    ...DEFAULT_WORKFLOW_SHAPE,
    plugins: pluginPaths,
    tools: granted,
    allowTools: [],
    mcpServers: {},
    phases: [
      { ...scope!, ...phases.scope },
      { ...implement!, ...phases.implement },
    ],
  };
}

/** What a version 2 workflow must satisfy beyond its shape; each problem names the workflow. */
function workflowProblems(id: string, workflow: z.infer<typeof WorkflowSchema>): string[] {
  const problems: string[] = [];
  const ids = workflow.phases.map((phase) => phase.id);
  if (new Set(ids).size !== ids.length) problems.push(`${id}: phase ids must be unique`);
  if (ids.includes(TurnKind.Delivery)) {
    problems.push(`${id}: "${TurnKind.Delivery}" is reserved and cannot name a phase`);
  }
  workflow.phases.forEach((phase, index) => {
    const last = index === workflow.phases.length - 1;
    for (const server of Object.keys(phase.mcpTools ?? {})) {
      if (!Object.hasOwn(workflow.mcpServers, server)) {
        problems.push(`${id}: phase ${phase.id} limits the tools of "${server}", which is not in mcpServers`);
      }
    }
    if (phase.fallback) {
      const found = fallbackProblems(phase.id, phase.model, phase.fallback.model);
      problems.push(...found.map((problem) => `${id}: ${problem}`));
    }
    if (last && phase.gate !== PhaseGate.None && workflow.delivery !== DeliveryKind.None) {
      problems.push(`${id}: the last phase (${phase.id}) must have gate "none" unless delivery is "none"`);
    }
    if (!last && phase.gate !== PhaseGate.Acceptance) {
      problems.push(`${id}: phase ${phase.id} is not the last one, so it must have gate "acceptance"`);
    }
  });
  if (workflow.acceptance && !workflow.phases.some((phase) => phase.gate === PhaseGate.Acceptance)) {
    problems.push(`${id}: acceptance is set, and the workflow has no phase that proposes`);
  }
  const inputFields = workflow.input?.fields ?? [];
  const fields = inputFields.map((field) => field.name);
  if (new Set(fields).size !== fields.length) problems.push(`${id}: input field names must be unique`);
  for (const { name, type, options, title } of inputFields) {
    if (type === 'select' && !options) problems.push(`${id}: input field ${name} is a select, so it needs options`);
    if (type !== 'select' && options) {
      problems.push(`${id}: input field ${name} has options, which only a select takes`);
    }
    if (options && new Set(options).size !== options.length) {
      problems.push(`${id}: the options of input field ${name} must be different`);
    }
    if (title && type !== 'text') problems.push(`${id}: input field ${name} is the title, so it must be a text`);
  }
  if (inputFields.filter((field) => field.title).length > 1) {
    problems.push(`${id}: at most one input field can be the title`);
  }
  if (workflow.prd === false && !workflow.input) {
    problems.push(`${id}: a workflow that takes no PRD must take an input`);
  }
  if (workflow.issue === false && !workflow.input) {
    problems.push(`${id}: a workflow that needs no issue must take an input`);
  }
  // Intent is sourced at an issue: the server gives such a workflow's turns no permission to propose it.
  if (workflow.issue === false && workflow.tools.intent.includes(ToolAccess.Write)) {
    problems.push(`${id}: a workflow that needs no issue cannot grant intent "write"`);
  }
  for (const family of ['jira', 'google'] as const) {
    if (workflow.tools[family].length > 0 && family in workflow.mcpServers) {
      problems.push(`${id}: mcpServers.${family} cannot be named while tools.${family} is granted`);
    }
  }
  if (workflow.delivery === DeliveryKind.PullRequest && workflow.repositories !== RepositoryMode.Write) {
    problems.push(`${id}: delivery "pull-request" needs repositories "write"`);
  }
  if (workflow.writePaths && workflow.repositories !== RepositoryMode.Write) {
    problems.push(`${id}: writePaths needs repositories "write"`);
  }
  // A batch ends its turn without the push a turn on repositories ends with.
  if (workflow.questionBatches && workflow.repositories !== RepositoryMode.None) {
    problems.push(`${id}: questionBatches needs repositories "none"`);
  }
  return problems;
}

/** The runner tells a model's own usage limit from another's by the family in a full id, so a fallback needs both. */
function fallbackProblems(phase: string, model: string | undefined, backup: string): string[] {
  if (!model) return [`phase ${phase} names a fallback, so it must name its own model`];
  if (backup === model) return [`the fallback of phase ${phase} names the phase's own model`];
  const aliases = [model, backup].filter((id) => modelFamily(id) === null);
  if (aliases.length > 0) {
    return [
      `phase ${phase} names a fallback, so its model and the fallback's must be full model ids (claude-<family>-…), which ${aliases.join(' and ')} ${aliases.length > 1 ? 'are' : 'is'} not`,
    ];
  }
  if (modelFamily(backup) === modelFamily(model)) {
    return [
      `the fallback of phase ${phase} is of the phase's own model family (${modelFamily(model)}), which has one usage limit`,
    ];
  }
  return [];
}

export function resolveManifest(text: string | undefined, defaultPluginPath: string): ResolvedManifest {
  const defaultPlugins = [{ path: defaultPluginPath }];
  if (text === undefined) {
    return {
      workflows: [defaultWorkflow(defaultPlugins, { jira: [], google: [], intent: [] }, { scope: {}, implement: {} })],
    };
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ManifestError(`The runner manifest is not JSON: ${(error as Error).message}`);
  }
  const parsed = AgentRunManifestSchema.safeParse(json);
  if (!parsed.success) throw new ManifestError(`The runner manifest is invalid: ${z.prettifyError(parsed.error)}`);
  const manifest = parsed.data;
  if (manifest.version === 1) {
    return {
      workflows: [defaultWorkflow(manifest.plugins ?? defaultPlugins, manifest.tools, manifest.phases)],
    };
  }

  const entries = Object.entries(manifest.workflows);
  const problems = entries.flatMap(([id, workflow]) => workflowProblems(id, workflow));
  if (entries.length === 0) problems.push('workflows must name at least one workflow');
  if (entries.length > MAX_WORKFLOWS) problems.push(`workflows must name at most ${MAX_WORKFLOWS} workflows`);
  if (problems.length) throw new ManifestError(`The runner manifest is invalid: ${problems.join('; ')}`);
  return { workflows: entries.map(([id, workflow]) => ({ id, ...workflow })) };
}

/** Every plugin any workflow loads, once each. */
export function manifestPlugins(manifest: ResolvedManifest): Array<{ path: string }> {
  const paths = new Set(manifest.workflows.flatMap((workflow) => workflow.plugins.map((plugin) => plugin.path)));
  return [...paths].map((path) => ({ path }));
}

/** What a runner advertises of a workflow and a run keeps of it. */
export function workflowShape(workflow: ResolvedWorkflow): WorkflowShape {
  return {
    id: workflow.id,
    title: workflow.title,
    repositories: workflow.repositories,
    delivery: workflow.delivery,
    tools: workflow.tools,
    phases: workflow.phases.map(({ id, gate, model: phaseModel, effort: phaseEffort }) => ({
      id,
      gate,
      ...(phaseModel ? { model: phaseModel } : {}),
      ...(phaseEffort ? { effort: phaseEffort } : {}),
    })),
    ...(workflow.labels ? { labels: workflow.labels } : {}),
    ...(workflow.input ? { input: workflow.input } : {}),
    ...(workflow.prd === false ? { prd: false as const } : {}),
    ...(workflow.issue === false ? { issue: false as const } : {}),
    ...(workflow.browser ? { browser: true as const } : {}),
    ...(workflow.acceptance ? { acceptance: workflow.acceptance } : {}),
    ...(workflow.questionBatches ? { questionBatches: true as const } : {}),
  };
}
