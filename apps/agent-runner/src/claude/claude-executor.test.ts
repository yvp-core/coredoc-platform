import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  MAX_SPEC_MARKDOWN_CHARS,
  resolveManifest,
  type ProposeScopeRequest,
  QuestionsPolicy,
  RunFailureCode,
  type SubmitResultRequest,
  type TurnAssignment,
  workflowShape,
} from '@coredoc/core/agent-runner';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assignment, FakeCoredocApi, TOKEN, WORKSPACE } from '../fake-coredoc-api.test-support.js';
import { bareRemote, pushAsPerson } from '../implement.test-support.js';
import { RunnerApiClient } from '../runner-api.js';
import { Runner } from '../runner.js';
import { ClaudeExecutor, type QueryFn } from './claude-executor.js';
import { TURN_OVER_AFTER_QUESTIONS } from './run-control.js';
import { SubscriptionKeys } from './subscription-keys.js';

const PLUGIN = '/opt/coredoc-workflows';
const VERSIONS = { runner: '1.1.0-test' };

const proposal: ProposeScopeRequest = {
  title: 'Order exports',
  summary: 'CSV exports.',
  specMarkdown: '# Spec',
  repositories: [{ key: 'orders-api', reason: 'Owns orders', changes: 'Export endpoint' }],
};

const COLOUR_QUESTION = {
  question: 'Which colour should the export button use?',
  header: 'Colour',
  options: [
    { label: 'Red', description: 'Matches the alerts' },
    { label: 'Blue', description: 'Matches the brand', preview: '<button class="blue">' },
  ],
  multiSelect: false,
};

interface AskScript {
  toolUseId: string;
  agentId?: string;
  /** Model a hook that timed out or errored: Claude Code falls through to the permission callback. */
  skipHooks?: boolean;
}

interface AskRecord {
  decision: 'allow' | 'deny' | 'defer';
  reason?: string;
  answers?: Record<string, string>;
}

type ControlCalls = Array<{ name: string; arguments: Record<string, unknown> }>;

interface SessionScript {
  reportSessionId?: string;
  plugins?: Array<{ name: string; path: string }>;
  initSkills?: string[];
  /** Skills the agent invokes before proposing, through the PreToolUse hook as Claude Code does. */
  skills?: string[];
  /** `read_repo` calls (or `list_branches`, when `tool` says so) before proposing; each answer lands in the record's `reads`. */
  readRepo?: Array<{ key: string; branch?: string; contains?: string; tool?: 'list_branches' }>;
  pluginErrors?: Array<{ plugin: string; type: string; message: string }>;
  /** Run-control calls before the proposals; each answer lands in the record's `control`. */
  control?: ControlCalls | ((cwd: string) => ControlCalls);
  propose?: ProposeScopeRequest[];
  /** Lists the run-control tools the session is offered into the record's `tools`. */
  listTools?: boolean;
  submit?: SubmitResultRequest;
  /** What the agent writes to RESULT.md, before it submits when it does. */
  resultFile?: string;
  /** What the agent writes to spec.md before each proposal: the proposal's markdown by default, nothing when null. */
  specFile?: string | null;
  /** Run-control tool names a subagent calls before the proposals; each hook decision lands in `subagentDenials`. */
  subagentCalls?: string[];
  ask?: AskScript[];
  result?: Partial<Extract<SDKMessage, { type: 'result' }>> | 'throw';
  /** End on a model API failure, in the shape the pinned SDK reports one. */
  apiError?: ApiFailure;
  transcript?: (cwd: string) => SDKMessage[];
}

interface ApiFailure {
  error: string;
  status: number | null;
  text: string;
  costUsd?: number;
}

/** Calls run-control tools over a real MCP client against the in-process server the executor configured. */
function fakeQuery(
  script: SessionScript,
  seen: Array<{
    prompt: string;
    options: Options;
    prd?: string;
    input?: string;
    control: Array<{ isError: boolean; text: string }>;
    accepted?: string;
    npmrc?: string;
    workNpmrc?: boolean;
    toolErrors: string[];
    reads: Array<{ isError: boolean; text: string }>;
    epicFile?: string;
    cloneDepth?: string;
    readPaths: string[];
    readPathsAlive: boolean[];
    asks: AskRecord[];
    subagentDenials: Array<string | undefined>;
    tools: string[];
  }>,
): QueryFn {
  return ({ prompt, options }) =>
    (async function* () {
      const record = {
        prompt,
        options,
        toolErrors: [] as string[],
        reads: [] as Array<{ isError: boolean; text: string }>,
        epicFile: undefined as string | undefined,
        readPaths: [] as string[],
        readPathsAlive: [] as boolean[],
        cloneDepth: undefined as string | undefined,
        prd: undefined as string | undefined,
        input: undefined as string | undefined,
        control: [] as Array<{ isError: boolean; text: string }>,
        accepted: undefined as string | undefined,
        /** spec.md as the session finds it, before it writes anything. */
        spec: undefined as string | undefined,
        npmrc: undefined as string | undefined,
        workNpmrc: existsSync(join(options.cwd!, '.npmrc')),
        asks: [] as AskRecord[],
        subagentDenials: [] as Array<string | undefined>,
        tools: [] as string[],
      };
      // What a package manager in the session would read as the user-level registry configuration.
      const userNpmrc = join(options.env!.HOME!, '.npmrc');
      if (existsSync(userNpmrc)) record.npmrc = await readFile(userNpmrc, 'utf8');
      seen.push(record);
      const sessionId = options.sessionId ?? options.resume!;
      yield {
        type: 'system',
        subtype: 'init',
        session_id: script.reportSessionId ?? sessionId,
        model: 'default',
        plugins: script.plugins ?? [{ name: 'coredoc-workflows', path: PLUGIN }],
        ...(script.pluginErrors ? { plugin_errors: script.pluginErrors } : {}),
        skills: script.initSkills ?? ['coredoc-workflows:spec'],
        cwd: options.cwd,
      } as unknown as SDKMessage;
      if (options.abortController?.signal.aborted) return;
      yield* script.transcript?.(options.cwd!) ?? [];

      const prdPath = join(options.cwd!, 'PRD.md');
      if (existsSync(prdPath)) record.prd = await readFile(prdPath, 'utf8');
      const inputPath = join(options.cwd!, 'INPUT.md');
      if (existsSync(inputPath)) record.input = await readFile(inputPath, 'utf8');
      const acceptedPath = join(options.cwd!, 'ACCEPTED.md');
      if (existsSync(acceptedPath)) record.accepted = await readFile(acceptedPath, 'utf8');
      const earlierSpec = join(options.cwd!, 'spec.md');
      if (existsSync(earlierSpec)) record.spec = await readFile(earlierSpec, 'utf8');
      // Claude Code writes its transcript under its config directory.
      const configDir = options.env!.CLAUDE_CONFIG_DIR!;
      await mkdir(join(configDir, 'projects', 'work'), { recursive: true });
      await writeFile(
        join(configDir, 'projects', 'work', `${sessionId}.jsonl`),
        `{"prompt":${JSON.stringify(prompt)}}\n`,
        {
          flag: 'a',
        },
      );

      if (script.ask?.length && script.resultFile !== undefined) {
        await writeFile(join(options.cwd!, 'RESULT.md'), script.resultFile);
      }
      for (const ask of script.ask ?? []) {
        const outcome = await askUserQuestion(options, ask, sessionId);
        record.asks.push(outcome);
        if (outcome.decision === 'defer') {
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: '',
            total_cost_usd: 0.4,
            num_turns: 2,
            duration_ms: 500,
            session_id: sessionId,
            terminal_reason: 'tool_deferred',
            deferred_tool_use: { id: ask.toolUseId, name: 'AskUserQuestion', input: { questions: [COLOUR_QUESTION] } },
          } as unknown as SDKMessage;
          return;
        }
      }

      for (const skill of script.skills ?? []) await invokeSkill(options, skill, sessionId);

      if (script.readRepo?.length) {
        const server = options.mcpServers!.agent_run as { instance: { connect(transport: unknown): Promise<void> } };
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.instance.connect(serverTransport);
        const client = new Client({ name: 'fake-claude-code-reads', version: '0' });
        await client.connect(clientTransport);
        for (const { tool = 'read_repo', ...call } of script.readRepo) {
          const answer = await client.callTool({ name: tool, arguments: call });
          const content = answer.content as Array<{ text: string }>;
          const text = content.map((part) => part.text).join('\n');
          record.reads.push({ isError: Boolean(answer.isError), text });
          // The clone is gone once the turn ends: look at it while the session runs.
          const path = answer.isError ? undefined : /cloned at (\S+?)[.,]? /.exec(text)?.[1];
          if (path) {
            record.readPaths.push(path);
            const epic = join(path, 'src', 'epic.ts');
            if (existsSync(epic)) record.epicFile = await readFile(epic, 'utf8');
            record.cloneDepth = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
              cwd: path,
              encoding: 'utf8',
            }).trim();
          }
        }
        record.readPathsAlive = record.readPaths.map((path) => existsSync(join(path, 'README.md')));
        await client.close();
      }

      for (const tool of script.subagentCalls ?? []) {
        record.subagentDenials.push(await subagentToolCall(options, tool, sessionId));
      }

      const controlCalls = typeof script.control === 'function' ? script.control(options.cwd!) : script.control;
      if (controlCalls?.length) {
        const server = options.mcpServers!.agent_run as { instance: { connect(transport: unknown): Promise<void> } };
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.instance.connect(serverTransport);
        const client = new Client({ name: 'fake-claude-code-control', version: '0' });
        await client.connect(clientTransport);
        for (const call of controlCalls) {
          const answer = await client.callTool(call);
          const content = answer.content as Array<{ text: string }>;
          record.control.push({ isError: Boolean(answer.isError), text: content.map((part) => part.text).join('\n') });
        }
        await client.close();
      }

      if (script.propose?.length) {
        const server = options.mcpServers!.agent_run as { instance: { connect(transport: unknown): Promise<void> } };
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.instance.connect(serverTransport);
        const client = new Client({ name: 'fake-claude-code', version: '0' });
        await client.connect(clientTransport);
        for (const call of script.propose) {
          if (script.specFile !== null) {
            await writeFile(join(options.cwd!, 'spec.md'), script.specFile ?? call.specMarkdown);
          }
          const answer = await client.callTool({
            name: 'propose_scope',
            arguments: call as unknown as Record<string, unknown>,
          });
          if (answer.isError) record.toolErrors.push(JSON.stringify(answer.content));
        }
        await client.close();
      }

      if (script.resultFile !== undefined) await writeFile(join(options.cwd!, 'RESULT.md'), script.resultFile);
      if (script.listTools || script.submit) {
        const server = options.mcpServers!.agent_run as { instance: { connect(transport: unknown): Promise<void> } };
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.instance.connect(serverTransport);
        const client = new Client({ name: 'fake-claude-code', version: '0' });
        await client.connect(clientTransport);
        if (script.listTools) record.tools = (await client.listTools()).tools.map(({ name }) => name).sort();
        if (script.submit) {
          const answer = await client.callTool({ name: 'submit_result', arguments: { ...script.submit } });
          if (answer.isError) record.toolErrors.push(JSON.stringify(answer.content));
        }
        await client.close();
      }

      if (script.result === 'throw') throw new Error('Claude Code process exited with code 1');
      if (script.apiError) {
        yield* apiFailure(script.apiError, sessionId);
        return;
      }
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 1.2,
        num_turns: 7,
        duration_ms: 1000,
        session_id: sessionId,
        ...script.result,
      } as unknown as SDKMessage;
    })();
}

/**
 * How the pinned SDK ends a session on a model API failure: a synthetic
 * assistant message carrying the error kind, a `success` result flagged
 * `is_error` with `terminal_reason: 'api_error'`, then a throw.
 */
async function* apiFailure(failure: ApiFailure, sessionId: string): AsyncGenerator<SDKMessage> {
  yield {
    type: 'assistant',
    error: failure.error,
    message: { model: '<synthetic>', content: [{ type: 'text', text: failure.text }] },
    parent_tool_use_id: null,
    session_id: sessionId,
  } as unknown as SDKMessage;
  yield {
    type: 'result',
    subtype: 'success',
    is_error: true,
    terminal_reason: 'api_error',
    api_error_status: failure.status,
    result: failure.text,
    total_cost_usd: failure.costUsd ?? 0,
    num_turns: 1,
    duration_ms: 300,
    session_id: sessionId,
  } as unknown as SDKMessage;
  throw new Error(`Claude Code returned an error result: ${failure.text}`);
}

async function invokeSkill(options: Options, skill: string, sessionId: string): Promise<void> {
  for (const matcher of options.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks) {
      await hook(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          transcript_path: '/dev/null',
          cwd: options.cwd!,
          tool_name: 'Skill',
          tool_input: { skill },
          tool_use_id: crypto.randomUUID(),
        },
        undefined,
        { signal: new AbortController().signal },
      );
    }
  }
}

/** A tool call from inside a subagent: the hook input carries `agent_id`. Answers the deny reason, if any. */
async function subagentToolCall(options: Options, tool: string, sessionId: string): Promise<string | undefined> {
  for (const matcher of options.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks) {
      const output = await hook(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          transcript_path: '/dev/null',
          cwd: options.cwd!,
          tool_name: tool,
          tool_input: {},
          tool_use_id: crypto.randomUUID(),
          agent_id: 'scout-1',
          agent_type: 'coredoc-workflows:coredoc-scout',
        },
        undefined,
        { signal: new AbortController().signal },
      );
      if ('hookSpecificOutput' in output && output.hookSpecificOutput?.hookEventName === 'PreToolUse') {
        if (output.hookSpecificOutput.permissionDecision === 'deny')
          return output.hookSpecificOutput.permissionDecisionReason;
      }
    }
  }
  return undefined;
}

/** Claude Code's order: pre-tool hooks decide first (deny over defer over allow), then the permission callback. */
async function askUserQuestion(options: Options, ask: AskScript, sessionId: string): Promise<AskRecord> {
  const toolInput = { questions: [COLOUR_QUESTION] };
  const outputs = [];
  if (!ask.skipHooks) {
    for (const matcher of options.hooks?.PreToolUse ?? []) {
      if (matcher.matcher && !new RegExp(`^(?:${matcher.matcher})$`).test('AskUserQuestion')) continue;
      for (const hook of matcher.hooks) {
        const output = await hook(
          {
            hook_event_name: 'PreToolUse',
            session_id: sessionId,
            transcript_path: '/dev/null',
            cwd: options.cwd!,
            tool_name: 'AskUserQuestion',
            tool_input: toolInput,
            tool_use_id: ask.toolUseId,
            ...(ask.agentId ? { agent_id: ask.agentId, agent_type: 'general-purpose' } : {}),
          },
          ask.toolUseId,
          { signal: new AbortController().signal },
        );
        if ('hookSpecificOutput' in output && output.hookSpecificOutput?.hookEventName === 'PreToolUse') {
          outputs.push(output.hookSpecificOutput);
        }
      }
    }
  }
  const denied = outputs.find((output) => output.permissionDecision === 'deny');
  if (denied) return { decision: 'deny', reason: denied.permissionDecisionReason };
  if (outputs.some((output) => output.permissionDecision === 'defer')) return { decision: 'defer' };
  const allowed = outputs.find((output) => output.permissionDecision === 'allow');
  if (allowed) {
    const input = (allowed.updatedInput ?? toolInput) as { answers?: Record<string, string> };
    return { decision: 'allow', answers: input.answers };
  }
  const verdict = await options.canUseTool!('AskUserQuestion', toolInput, {
    signal: new AbortController().signal,
    toolUseID: ask.toolUseId,
    requestId: 'req-1',
    ...(ask.agentId ? { agentID: ask.agentId } : {}),
  });
  if (!verdict) throw new Error('the permission callback returned no verdict');
  if (verdict.behavior === 'deny') return { decision: 'deny', reason: verdict.message };
  return { decision: 'allow', answers: (verdict.updatedInput as { answers?: Record<string, string> }).answers };
}

describe('Claude executor in the runner loop', () => {
  let api: FakeCoredocApi;
  let scratch: string;

  beforeEach(async () => {
    api = new FakeCoredocApi();
    await api.listen();
    scratch = await mkdtemp(join(tmpdir(), 'runner-scratch-'));
  });

  afterEach(async () => {
    await api.close();
    await rm(scratch, { recursive: true, force: true });
  });

  function runTurn(
    turn: TurnAssignment,
    script: SessionScript,
    executorOptions: Partial<ConstructorParameters<typeof ClaudeExecutor>[0]> = {},
  ) {
    const seen: Parameters<typeof fakeQuery>[1] = [];
    api.queue.push(turn);
    const client = new RunnerApiClient({ baseUrl: api.baseUrl, workspaceId: WORKSPACE, token: TOKEN });
    const runner = new Runner({
      api: client,
      versions: VERSIONS,
      heartbeatIntervalMs: 60_000,
      executor: new ClaudeExecutor({
        query: fakeQuery(script, seen),
        api: client,
        scratchRoot: scratch,
        manifest: resolveManifest(undefined, PLUGIN),
        scannerPluginPath: PLUGIN,
        modelApiKey: 'sk-ant-test',
        hostEnv: { PATH: '/usr/bin' },
        ...executorOptions,
      }),
    });
    return { done: runner.runOnce(), seen };
  }

  it('a scope turn writes the PRD file, forwards a proposal, uploads the archive and completes', async () => {
    const turn = assignment({ run: { ...assignment().run, priorSessionSpendUsd: 0.5 } });
    const { done, seen } = runTurn(turn, {
      propose: [{ ...proposal, repositories: [] }, proposal],
    });
    api.proposalErrors = ['Propose at least one repository.'];

    await expect(done).resolves.toBe('completed');
    const [session] = seen;
    expect(session!.prd).toContain('Customers need order exports.');
    expect(session!.options.sessionId).toBe(turn.run.sessionId);
    expect(session!.options.resume).toBeUndefined();
    expect(session!.prompt).toContain('PRD');
    expect(session!.prompt).not.toContain('Notes from the person who started this run');
    expect(session!.toolErrors.join()).toContain('Propose at least one repository.');
    expect(api.proposals).toEqual([expect.objectContaining({ title: 'Order exports' })]);
    expect(api.uploads).toBe(1);
    // The turn's spend is the SDK's cumulative total minus what the session already reported.
    expect(api.completions).toEqual([
      {
        turnId: turn.turn.id,
        body: { outcome: { kind: 'ended' }, spend: { costUsd: 0.7, sdkTurns: 7 }, versions: VERSIONS },
      },
    ]);
    expect(await readdir(scratch)).toEqual([]);
  });

  it('proposes the content of spec.md, whatever the call carries, and refuses without the file', async () => {
    const full = '# Order exports\n\n## Acceptance\n\n| AC-1 | CSV download |\n';
    const { done, seen } = runTurn(assignment(), {
      propose: [{ ...proposal, specMarkdown: 'See spec.md. Key points: exports.' }],
      specFile: full,
    });
    await expect(done).resolves.toBe('completed');
    expect(api.proposals).toEqual([expect.objectContaining({ specMarkdown: full })]);
    expect(seen[0]!.prompt).toContain('the content of');

    api.proposals.length = 0;
    const missing = runTurn(assignment(), { propose: [proposal], specFile: null });
    await expect(missing.done).resolves.toBe('completed');
    expect(missing.seen[0]!.toolErrors.join()).toContain('Write the full specification to');
    expect(api.proposals).toEqual([]);
  });

  it('refuses run-control calls from a subagent without ending the turn', async () => {
    const { done, seen } = runTurn(assignment(), {
      subagentCalls: [
        'mcp__agent_run__propose_scope',
        'mcp__agent_run__read_repo',
        'Read',
        'mcp__agent_run__fetch_drive_file',
        'mcp__agent_run__store_drive_file',
        'mcp__agent_run__ask_questions',
      ],
      propose: [proposal],
    });
    await expect(done).resolves.toBe('completed');
    const [propose, read, ordinary, fetch, store, ask] = seen[0]!.subagentDenials;
    expect(propose).toMatch(/Only the main agent may call run-control tools/);
    expect(read).toMatch(/Only the main agent/);
    expect(ask).toMatch(/Only the main agent/);
    expect(ordinary).toBeUndefined();
    // File transfers neither end nor redirect the turn.
    expect([fetch, store]).toEqual([undefined, undefined]);
    // The main session's proposal still goes through after the refusals.
    expect(api.proposals).toHaveLength(1);
  });

  describe('the runner manifest', () => {
    const ACME_PLUGIN = '/opt/acme/plugins/acme-agent-run';
    const acmeManifest = resolveManifest(
      JSON.stringify({
        version: 1,
        plugins: [{ path: PLUGIN }, { path: ACME_PLUGIN }],
        tools: { jira: ['read'] },
        phases: { scope: { model: 'claude-opus-5-5', effort: 'high', entrySkill: 'acme-agent-run:scope' } },
      }),
      PLUGIN,
    );
    const acmeInit = {
      plugins: [
        { name: 'coredoc-workflows', path: PLUGIN },
        { name: 'acme-agent-run', path: ACME_PLUGIN },
      ],
      initSkills: ['coredoc-workflows:spec', 'acme-agent-run:scope'],
    };

    it('without a manifest, keeps the workspace model, the one plugin and no Jira server', async () => {
      const turn = assignment({ run: { ...assignment().run, model: 'claude-workspace' } });
      const { done, seen } = runTurn(turn, { propose: [proposal] });
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.options).toMatchObject({ model: 'claude-workspace', plugins: [{ type: 'local', path: PLUGIN }] });
      expect(seen[0]!.options).not.toHaveProperty('effort');
      expect(Object.keys(seen[0]!.options.mcpServers!).sort()).toEqual(['agent_run', 'coredoc']);
    });

    it('with a manifest, uses its phase model, effort and plugins and adds the Jira toolset over the turn token', async () => {
      const turn = assignment({ run: { ...assignment().run, model: 'claude-workspace' } });
      const { done, seen } = runTurn(
        turn,
        { ...acmeInit, skills: ['acme-agent-run:scope'], propose: [proposal] },
        { manifest: acmeManifest },
      );
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.options).toMatchObject({
        model: 'claude-opus-5-5',
        effort: 'high',
        plugins: [
          { type: 'local', path: PLUGIN },
          { type: 'local', path: ACME_PLUGIN },
        ],
      });
      expect(seen[0]!.options.mcpServers!.jira).toEqual({
        type: 'http',
        url: `${api.baseUrl}/api/v1/workspaces/${WORKSPACE}/mcp?toolset=agent-jira`,
        headers: { Authorization: 'Bearer cdt_turn_token' },
        timeout: 120_000,
      });
      expect(seen[0]!.options.systemPrompt).toMatchObject({ append: expect.stringContaining('acme-agent-run:scope') });
      expect(seen[0]!.prompt).toMatch(/^1\. Write the specification to \S+spec\.md\.$/m);
      expect(seen[0]!.prompt).not.toMatch(/coredoc-workflows|get_intent_context|interview/);
    });

    it('with a development Coredoc server, reads the graph and intent there and keeps Jira on the turn token', async () => {
      const { done, seen } = runTurn(
        assignment(),
        { ...acmeInit, skills: ['acme-agent-run:scope'], propose: [proposal] },
        { manifest: acmeManifest, coredocMcp: { url: 'https://coredoc.example.com/mcp', token: 'cdt_read_only' } },
      );
      await expect(done).resolves.toBe('completed');
      const servers = seen[0]!.options.mcpServers!;
      expect(servers.coredoc).toEqual({
        type: 'http',
        url: 'https://coredoc.example.com/mcp',
        headers: { Authorization: 'Bearer cdt_read_only' },
        timeout: 120_000,
      });
      expect(servers.jira).toMatchObject({
        url: `${api.baseUrl}/api/v1/workspaces/${WORKSPACE}/mcp?toolset=agent-jira`,
        headers: { Authorization: 'Bearer cdt_turn_token' },
      });
    });

    it.each([
      { grant: ['read', 'write'], google: true, transfers: ['fetch_drive_file', 'store_drive_file'] },
      { grant: ['read'], google: true, transfers: ['fetch_drive_file'] },
      { grant: [], google: false, transfers: [] },
    ])('google tools $grant gives the google server: $google, and the file transfers $transfers', async ({
      grant,
      google,
      transfers,
    }) => {
      const manifest = resolveManifest(
        JSON.stringify({
          version: 1,
          plugins: [{ path: PLUGIN }, { path: ACME_PLUGIN }],
          tools: { jira: ['read'], google: grant },
          phases: { scope: { entrySkill: 'acme-agent-run:scope' } },
        }),
        PLUGIN,
      );
      const { done, seen } = runTurn(
        assignment(),
        { ...acmeInit, skills: ['acme-agent-run:scope'], listTools: true, propose: [proposal] },
        { manifest },
      );
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.tools.filter((name) => name.endsWith('_drive_file'))).toEqual(transfers);
      const servers = seen[0]!.options.mcpServers!;
      if (google) {
        expect(servers.google).toMatchObject({
          url: `${api.baseUrl}/api/v1/workspaces/${WORKSPACE}/mcp?toolset=agent-google`,
          headers: { Authorization: 'Bearer cdt_turn_token' },
          timeout: 120_000,
        });
      } else {
        expect(servers).not.toHaveProperty('google');
      }
    });

    it('a workflow’s own MCP server gets its headers and the run it is called for', async () => {
      const manifest = resolveManifest(
        JSON.stringify({
          version: 2,
          workflows: {
            default: {
              title: 'Story to pull request',
              repositories: 'write',
              delivery: 'pull-request',
              plugins: [{ path: PLUGIN }, { path: ACME_PLUGIN }],
              allowTools: ['WebFetch'],
              mcpServers: {
                slack: { url: 'https://tools.acme.example/mcp', headers: { Authorization: 'Bearer tools' } },
              },
              phases: [
                { id: 'scope', gate: 'acceptance', entrySkill: 'acme-agent-run:scope' },
                { id: 'implement', gate: 'none', entrySkill: 'acme-agent-run:scope' },
              ],
            },
          },
        }),
        PLUGIN,
      );
      const turn = assignment();
      const { done, seen } = runTurn(
        turn,
        { ...acmeInit, skills: ['acme-agent-run:scope'], propose: [proposal] },
        { manifest },
      );
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.options.mcpServers!.slack).toEqual({
        type: 'http',
        url: 'https://tools.acme.example/mcp',
        headers: {
          Authorization: 'Bearer tools',
          'X-Coredoc-Run-Id': turn.run.id,
          'X-Coredoc-Workflow': 'default',
          'X-Coredoc-Phase': 'scope',
          'X-Coredoc-Issue': turn.run.issueKey,
        },
        timeout: 120_000,
      });
      // The workflow allows WebFetch: only that one leaves the refused tools.
      expect(seen[0]!.options.disallowedTools).not.toContain('WebFetch');
      expect(seen[0]!.options.disallowedTools).toEqual(expect.arrayContaining(['WebSearch', 'RemoteTrigger']));
    });

    it('a phase limited to some tools of a workflow’s server refuses the rest, in a subagent too', async () => {
      const manifest = resolveManifest(
        JSON.stringify({
          version: 2,
          workflows: {
            default: {
              title: 'Story to pull request',
              repositories: 'write',
              delivery: 'pull-request',
              plugins: [{ path: PLUGIN }, { path: ACME_PLUGIN }],
              mcpServers: { slack: { url: 'https://tools.acme.example/mcp' } },
              phases: [
                {
                  id: 'scope',
                  gate: 'acceptance',
                  entrySkill: 'acme-agent-run:scope',
                  mcpTools: { slack: ['read_channel'] },
                },
                { id: 'implement', gate: 'none', entrySkill: 'acme-agent-run:scope' },
              ],
            },
          },
        }),
        PLUGIN,
      );
      const { done, seen } = runTurn(
        assignment(),
        {
          ...acmeInit,
          skills: ['acme-agent-run:scope'],
          subagentCalls: ['mcp__slack__post_message', 'mcp__slack__read_channel'],
          propose: [proposal],
        },
        { manifest },
      );
      await expect(done).resolves.toBe('completed');
      const [post, read] = seen[0]!.subagentDenials;
      expect(post).toMatch(/not available in this phase/);
      expect(read).toBeUndefined();
    });

    it('a resumed session is not asked for the entry skill again', async () => {
      const first = assignment();
      await runTurn(
        first,
        { ...acmeInit, skills: ['acme-agent-run:scope'], propose: [proposal] },
        { manifest: acmeManifest },
      ).done;
      const second = assignment({
        turn: { ...first.turn, id: crypto.randomUUID(), ordinal: 2, inputText: 'Also cover billing exports.' },
        run: first.run,
        hasStateArchive: true,
      });
      const { done, seen } = runTurn(second, { ...acmeInit, propose: [proposal] }, { manifest: acmeManifest });
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.options.resume).toBe(first.run.sessionId);
      expect(seen[0]!.toolErrors).toEqual([]);
      expect(api.proposals).toHaveLength(2);
      // The skill still owns the method once it is no longer asked for.
      const { append } = seen[0]!.options.systemPrompt as { append: string };
      expect(append).not.toContain('Start by invoking');
      expect(append).not.toMatch(/developer-owned|Product questions/);
      expect(append).toContain('Ask questions only through AskUserQuestion, and only from the main session');
    });

    it('a session resumed after stopping short of the entry skill is still asked for it', async () => {
      const first = assignment();
      await runTurn(first, { ...acmeInit, propose: [proposal] }, { manifest: acmeManifest }).done;
      expect(api.proposals).toEqual([]);
      const second = assignment({
        turn: { ...first.turn, id: crypto.randomUUID(), ordinal: 2, inputText: 'Continue.' },
        run: first.run,
        hasStateArchive: true,
      });
      const { done, seen } = runTurn(second, { ...acmeInit, propose: [proposal] }, { manifest: acmeManifest });
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.options.resume).toBe(first.run.sessionId);
      expect(seen[0]!.toolErrors.join()).toContain('Invoke the skill acme-agent-run:scope');
      expect(api.proposals).toEqual([]);
    });

    it('refuses propose_scope until the entry skill was invoked', async () => {
      const { done, seen } = runTurn(
        assignment(),
        { ...acmeInit, skills: ['coredoc-workflows:spec'], propose: [proposal] },
        { manifest: acmeManifest },
      );
      await expect(done).resolves.toBe('completed');
      expect(api.proposals).toEqual([]);
      expect(seen[0]!.toolErrors.join()).toContain('Invoke the skill acme-agent-run:scope');
    });
  });

  describe('a deployment’s own workflows', () => {
    const ACME_PLUGIN = '/opt/acme/plugins/acme-agent-run';
    const phases = [
      { id: 'questions', gate: 'acceptance', entrySkill: 'acme-agent-run:questions' },
      { id: 'draft', gate: 'acceptance', entrySkill: 'acme-agent-run:draft' },
      { id: 'apply', gate: 'none', entrySkill: 'acme-agent-run:apply' },
    ];
    const manifest = resolveManifest(
      JSON.stringify({
        version: 2,
        workflows: {
          rollout: {
            title: 'Rollout',
            repositories: 'write',
            delivery: 'pull-request',
            plugins: [{ path: ACME_PLUGIN }],
            phases,
          },
          'contract-review': {
            title: 'Contract review',
            repositories: 'none',
            delivery: 'none',
            plugins: [{ path: ACME_PLUGIN }],
            phases: [phases[0], phases[2]],
          },
        },
      }),
      PLUGIN,
    );
    const [rollout, contractReview] = manifest.workflows.map(workflowShape);
    const acmeSession = {
      plugins: [{ name: 'acme-agent-run', path: ACME_PLUGIN }],
      initSkills: phases.map((phase) => phase.entrySkill),
      listTools: true,
    };
    const phaseTurn = (workflow: TurnAssignment['workflow'], kind: string, overrides: Partial<TurnAssignment> = {}) =>
      assignment({ turn: { ...assignment().turn, kind }, workflow, ...overrides });
    const bot = { token: 'ghp_bot-token-0123456789', name: 'Coredoc Bot', email: 'bot@users.noreply.example.com' };

    it.each([
      ['questions', 'propose_scope', 'submit_result'],
      ['draft', 'propose_scope', 'submit_result'],
      ['apply', 'submit_result', 'propose_scope'],
    ])('phase %s of a three-phase workflow asks for its own entry skill and closes with %s', async (kind, closing, other) => {
      const { done, seen } = runTurn(phaseTurn(rollout!, kind), acmeSession, { manifest, bot });
      await expect(done).resolves.toBe('completed');
      expect(api.completions[0]!.body.outcome).toEqual({ kind: 'ended' });
      const { append } = seen[0]!.options.systemPrompt as { append: string };
      for (const phase of phases) {
        if (phase.id === kind) expect(append).toContain(phase.entrySkill);
        else expect(append).not.toContain(phase.entrySkill);
      }
      expect(seen[0]!.tools).toContain(closing);
      expect(seen[0]!.tools).not.toContain(other);
    });

    it.each([
      ['the proposal accepted in the phase before it', '# Answers\n\nExports are CSV.\n'],
      ['no accepted proposal and no file promised', null],
    ])('the second gated phase is given %s', async (_case, markdown) => {
      const acceptedSpec = markdown && {
        version: 1,
        title: 'Answers',
        markdown,
        acceptedBy: 'member@example.com',
        acceptedAt: '2026-10-10T09:00:00.000Z',
        digest: 'a'.repeat(64),
      };
      const { done, seen } = runTurn(phaseTurn(rollout!, 'draft', { acceptedSpec }), acmeSession, { manifest, bot });
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.accepted).toBe(markdown ?? undefined);
      const promised = seen[0]!.prompt.includes(join(seen[0]!.options.cwd!, 'ACCEPTED.md'));
      expect(promised).toBe(markdown !== null);
    });

    describe('without repositories', () => {
      let root: string;
      let gitLog: string;

      beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), 'runner-no-repositories-'));
        gitLog = join(root, 'git.log');
        await writeFile(join(root, 'git'), `#!/bin/sh\necho "$@" >> ${gitLog}\n`, { mode: 0o755 });
      });

      afterEach(async () => {
        await rm(root, { recursive: true, force: true });
      });

      it.each([
        ['questions', { propose: [{ ...proposal, repositories: [] }] }, ['propose_scope']],
        ['apply', { submit: { summary: 'Reviewed the contract.' } }, ['submit_result']],
      ])('phase %s runs no git and offers no repository tool, with no bot configured', async (kind, close, tools) => {
        // A server that still sent a branch scan must not make the runner reach for a repository.
        const turn = phaseTurn(contractReview!, kind, {
          branchScan: {
            epicKey: 'PROJ-1',
            maxReads: 5,
            repositories: [{ key: 'orders-api', cloneUrl: `file://${join(root, 'orders-api.git')}` }],
          },
        });
        const { done, seen } = runTurn(
          turn,
          { ...acmeSession, skills: [`acme-agent-run:${kind}`], ...close },
          { manifest, hostEnv: { PATH: `${root}:/usr/bin` } },
        );
        await expect(done).resolves.toBe('completed');
        expect(api.completions[0]!.body.outcome).toEqual({ kind: 'ended' });
        expect(seen[0]!.toolErrors).toEqual([]);
        expect(seen[0]!.tools).toEqual(tools);
        expect(api.proposals.length + api.results.length).toBe(1);
        expect(existsSync(gitLog)).toBe(false);
      });

      it('hands in the content of RESULT.md as the result’s document, and only that', async () => {
        const submit = (script: SessionScript) =>
          runTurn(
            phaseTurn(contractReview!, 'apply'),
            { ...acmeSession, skills: ['acme-agent-run:apply'], ...script },
            { manifest, hostEnv: { PATH: `${root}:/usr/bin` } },
          );
        const report = '# Contract review\n\nTwo clauses need a second look.\n';
        await submit({ submit: { summary: 'Reviewed.', documentTitle: 'Contract review' }, resultFile: report }).done;
        expect(api.results).toEqual([
          expect.objectContaining({ summary: 'Reviewed.', documentTitle: 'Contract review', documentMarkdown: report }),
        ]);

        // A document pasted into the call is not one: without the file, and with an empty one, none is sent.
        api.results.length = 0;
        await submit({ submit: { summary: 'Reviewed.', documentMarkdown: 'Pasted into the call.' } }).done;
        await submit({ submit: { summary: 'Reviewed.' }, resultFile: ' \n' }).done;
        expect(api.results).toHaveLength(2);
        expect(api.results.filter((result) => 'documentMarkdown' in result)).toEqual([]);

        api.results.length = 0;
        const oversized = submit({ submit: { summary: 'Reviewed.' }, resultFile: 'é'.repeat(MAX_SPEC_MARKDOWN_CHARS) });
        await oversized.done;
        expect(oversized.seen[0]!.toolErrors.join()).toContain(`RESULT.md is ${2 * MAX_SPEC_MARKDOWN_CHARS} bytes`);
        expect(api.results).toEqual([]);
      });

      it('a question carries the content of RESULT.md, and is asked without it when there is no file or it is over the limit', async () => {
        api.questionState = 'open';
        const ask = (resultFile?: string) =>
          runTurn(
            phaseTurn(contractReview!, 'apply'),
            { ...acmeSession, ask: [{ toolUseId: 'toolu_ask_1' }], resultFile },
            { manifest, hostEnv: { PATH: `${root}:/usr/bin` } },
          ).done;
        const report = '# Contract review\n\nWhich of the two clauses goes first?\n';
        await ask(report);
        await ask();
        await ask('é'.repeat(MAX_SPEC_MARKDOWN_CHARS));

        const asked = { toolUseId: 'toolu_ask_1', questions: [COLOUR_QUESTION] };
        expect(api.questions).toEqual([{ ...asked, documentMarkdown: report }, asked, asked]);
      });

      it('a result file written before a pause is handed in by the resumed session, and by no submit after it', async () => {
        const first = phaseTurn(contractReview!, 'apply');
        const turn = (ordinal: number, script: SessionScript) =>
          runTurn(
            ordinal === 1
              ? first
              : { ...first, turn: { ...first.turn, id: crypto.randomUUID(), ordinal }, hasStateArchive: true },
            { ...acmeSession, skills: ['acme-agent-run:apply'], ...script },
            { manifest, hostEnv: { PATH: `${root}:/usr/bin` } },
          ).done;
        const report = '# Contract review\n\nTwo clauses need a second look.\n';
        // The session stops without a result, as it does on a question, a limit or a repository request.
        await turn(1, { resultFile: report });
        expect(api.results).toEqual([]);

        await turn(2, { submit: { summary: 'Reviewed.' } });
        expect(api.results).toEqual([expect.objectContaining({ summary: 'Reviewed.', documentMarkdown: report })]);

        // A continued run submits again in the same session: the accepted result's document is not handed in twice.
        await turn(3, { submit: { summary: 'Reviewed again.' } });
        expect(api.results).toHaveLength(2);
        expect(api.results[1]).not.toHaveProperty('documentMarkdown');
      });

      it('a result file too large to submit is still there after a pause, so the submit is refused rather than emptied', async () => {
        const first = phaseTurn(contractReview!, 'apply');
        const session = { ...acmeSession, skills: ['acme-agent-run:apply'] };
        const options = { manifest, hostEnv: { PATH: `${root}:/usr/bin` } };
        await runTurn(first, { ...session, resultFile: 'x'.repeat(MAX_SPEC_MARKDOWN_CHARS + 1) }, options).done;
        const resumed = {
          ...first,
          turn: { ...first.turn, id: crypto.randomUUID(), ordinal: 2 },
          hasStateArchive: true,
        };
        await runTurn(resumed, { ...session, submit: { summary: 'Reviewed.' } }, options).done;
        expect(api.results).toEqual([]);
      });

      it('a gated first phase that ends on a question is told its files are kept, and finds them in the next turn', async () => {
        api.questionState = 'open';
        const first = phaseTurn(contractReview!, 'questions');
        const options = { manifest, hostEnv: { PATH: `${root}:/usr/bin` } };
        const asked = runTurn(
          first,
          {
            ...acmeSession,
            ask: [{ toolUseId: 'toolu_ask_1' }],
            transcript: (cwd) => {
              mkdirSync(join(cwd, 'sources'));
              writeFileSync(join(cwd, 'sources', 'contract.txt'), 'downloaded by a subagent');
              return [];
            },
          },
          options,
        );
        await asked.done;
        const preamble = (asked.seen[0]!.options.systemPrompt as { append: string }).append;
        expect(preamble).toContain(
          '- Files you write in the working directory are kept between the turns of this run, up to 16 MiB a file and 64 MiB in 2,000 files in all;',
        );
        expect(preamble).toContain('$TMPDIR is emptied when the turn ends, and a question ends the turn.');

        let found: string | undefined;
        const resumed = {
          ...first,
          turn: { ...first.turn, id: crypto.randomUUID(), ordinal: 2, inputText: 'Blue.' },
          hasStateArchive: true,
        };
        const answered = runTurn(
          resumed,
          {
            ...acmeSession,
            transcript: (cwd) => {
              found = readFileSync(join(cwd, 'sources', 'contract.txt'), 'utf8');
              return [];
            },
          },
          options,
        );
        await answered.done;
        expect(found).toBe('downloaded by a subagent');
        expect(answered.seen[0]!.prompt).toContain('The 1 file(s) the previous turn left in the working directory');
      });
    });

    it.each([
      ['a workflow the manifest lacks', { ...rollout!, id: 'translations' }, 'questions'],
      ['a phase the workflow lacks', rollout!, 'summary'],
    ])('an assignment for %s fails with workflow_mismatch before any session', async (_case, workflow, kind) => {
      const { done, seen } = runTurn(phaseTurn(workflow, kind), acmeSession, { manifest, bot });
      await expect(done).resolves.toBe('completed');
      expect(seen).toEqual([]);
      const outcome = api.completions[0]!.body.outcome as { kind: string; code: string; reason: string };
      expect(outcome).toMatchObject({ kind: 'failed', code: RunFailureCode.WorkflowMismatch });
      expect(outcome.reason).toContain(workflow.id);
      expect(outcome.reason).toContain(kind);
    });
  });

  describe('a run started from an input', () => {
    const manifest = resolveManifest(
      JSON.stringify({
        version: 2,
        workflows: {
          'from-link': {
            title: 'From a link',
            repositories: 'none',
            delivery: 'none',
            plugins: [{ path: '/opt/acme/plugins/intake' }],
            mcpServers: { notes: { url: 'https://tools.acme.example/mcp' } },
            input: { fields: [{ name: 'link', type: 'url', label: 'Source link' }] },
            phases: [
              { id: 'draft', gate: 'acceptance', entrySkill: 'intake:draft' },
              { id: 'record', gate: 'none', entrySkill: 'intake:record' },
            ],
          },
        },
      }),
      PLUGIN,
    );
    const workflow = workflowShape(manifest.workflows[0]!);
    const session = (kind: string) => ({
      plugins: [{ name: 'intake', path: '/opt/acme/plugins/intake' }],
      initSkills: ['intake:draft', 'intake:record'],
      skills: [`intake:${kind}`],
    });
    const inputTurn = (overrides: Partial<TurnAssignment> = {}) =>
      assignment({
        turn: { ...assignment().turn, kind: 'draft' },
        run: { ...assignment().run, issueKey: null, input: { link: 'https://example.com/a' } },
        workflow,
        prd: null,
        ...overrides,
      });

    it('works from INPUT.md in place of a PRD, and its first phase attaches the issue and titles the run', async () => {
      const turn = inputTurn();
      api.attachErrors = ['PROJ-7 already has an active agent run'];
      const { done, seen } = runTurn(
        turn,
        {
          ...session('draft'),
          listTools: true,
          control: [
            { name: 'attach_issue', arguments: { issueKey: 'PROJ-7' } },
            { name: 'attach_issue', arguments: { issueKey: 'proj-8' } },
            { name: 'set_run_title', arguments: { title: 'Order exports' } },
          ],
          propose: [{ ...proposal, repositories: [] }],
        },
        { manifest },
      );
      await expect(done).resolves.toBe('completed');
      const [first] = seen;
      expect(first!.prd).toBeUndefined();
      expect(first!.input).toContain('- Source link (link): https://example.com/a');
      expect(first!.prompt).toContain(join(first!.options.cwd!, 'INPUT.md'));
      expect(first!.tools).toEqual(['attach_issue', 'propose_scope', 'set_run_title']);
      expect(first!.control.map(({ isError }) => isError)).toEqual([true, false, false]);
      expect(first!.control[0]!.text).toContain('PROJ-7 already has an active agent run');
      expect(api.attached).toEqual(['PROJ-8']);
      expect(api.titles).toEqual(['Order exports']);
      // A deployment's own server is told no issue rather than a made-up one.
      expect((first!.options.mcpServers!.notes as { headers: object }).headers).toEqual({
        'X-Coredoc-Run-Id': turn.run.id,
        'X-Coredoc-Workflow': 'from-link',
        'X-Coredoc-Phase': 'draft',
      });
    });

    it('tells the agent when a person’s title was kept', async () => {
      api.keptTitle = 'Named by a person';
      const { done, seen } = runTurn(
        inputTurn(),
        { ...session('draft'), control: [{ name: 'set_run_title', arguments: { title: 'Order exports' } }] },
        { manifest },
      );
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.control).toEqual([
        { isError: false, text: 'The run already has the title “Named by a person”, which is kept.' },
      ]);
    });

    it('offers neither tool after its first phase', async () => {
      const turn = inputTurn({
        turn: { ...assignment().turn, kind: 'record' },
        run: { ...assignment().run, input: { link: 'https://example.com/a' } },
        prd: assignment().prd,
      });
      const { done, seen } = runTurn(
        turn,
        { ...session('record'), listTools: true, submit: { summary: 'Recorded.' } },
        { manifest },
      );
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.tools).toEqual(['submit_result']);
      expect(seen[0]!.prd).toContain('Customers need order exports.');
      expect(seen[0]!.input).toBeUndefined();
    });

    it('offers both tools to the one phase of a workflow with repositories, and works from INPUT.md', async () => {
      const patch = resolveManifest(
        JSON.stringify({
          version: 2,
          workflows: {
            'link-to-patch': {
              title: 'Link to patch',
              repositories: 'write',
              delivery: 'pull-request',
              plugins: [{ path: '/opt/acme/plugins/intake' }],
              input: { fields: [{ name: 'link', type: 'url', label: 'Source link' }] },
              phases: [{ id: 'patch', gate: 'none', entrySkill: 'intake:patch' }],
            },
          },
        }),
        PLUGIN,
      );
      const turn = inputTurn({
        turn: { ...assignment().turn, kind: 'patch' },
        workflow: workflowShape(patch.workflows[0]!),
        repositories: [],
      });
      const { done, seen } = runTurn(
        turn,
        {
          plugins: [{ name: 'intake', path: '/opt/acme/plugins/intake' }],
          initSkills: ['intake:patch'],
          skills: ['intake:patch'],
          listTools: true,
          control: [
            { name: 'attach_issue', arguments: { issueKey: 'PROJ-8' } },
            { name: 'set_run_title', arguments: { title: 'Order exports' } },
          ],
          submit: { summary: 'Patched.' },
        },
        { manifest: patch, bot: { token: 'ghp_bot', name: 'Coredoc Bot', email: 'bot@users.noreply.example.com' } },
      );
      await expect(done).resolves.toBe('completed');
      const [first] = seen;
      expect(first!.tools).toEqual(
        expect.arrayContaining(['attach_issue', 'request_repo', 'set_run_title', 'submit_result']),
      );
      expect(first!.control.map(({ isError }) => isError)).toEqual([false, false]);
      expect(api.attached).toEqual(['PROJ-8']);
      expect(api.titles).toEqual(['Order exports']);
      expect(first!.prd).toBeUndefined();
      expect(first!.prompt).toContain(join(first!.options.cwd!, 'INPUT.md'));
      expect(first!.prompt).toContain('- Source link (link): https://example.com/a');
    });

    it('keeps INPUT.md beside the PRD for a longtext value, where the prompt says it is', async () => {
      const details = { name: 'details', type: 'longtext' as const, label: 'Details', required: true };
      const turn = inputTurn({
        turn: { ...assignment().turn, kind: 'record' },
        run: {
          ...assignment().run,
          input: { link: 'https://example.com/a', details: 'Exports first.\n# Then invoices' },
        },
        workflow: { ...workflow, input: { fields: [...workflow.input!.fields, details] } },
        prd: assignment().prd,
      });
      const { done, seen } = runTurn(turn, { ...session('record'), submit: { summary: 'Recorded.' } }, { manifest });
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.prd).toContain('Customers need order exports.');
      expect(seen[0]!.input).toContain('## Details (details)\n\n> Exports first.\n> # Then invoices\n');
      expect(seen[0]!.prompt).toContain(`read it in ${join(seen[0]!.options.cwd!, 'INPUT.md')} under the heading`);
      expect(seen[0]!.prompt).not.toContain('Then invoices');
    });

    describe('of a workflow that takes no PRD', () => {
      const noPrd = { ...workflow, prd: false as const };
      const noPrdManifest = { workflows: [{ ...manifest.workflows[0]!, prd: false as const }] };

      it('writes only INPUT.md and names it as the task source after the issue is attached', async () => {
        const turn = inputTurn({
          turn: { ...assignment().turn, kind: 'record' },
          run: { ...assignment().run, input: { link: 'https://example.com/a' } },
          workflow: noPrd,
          // Even a PRD the server sent is not written.
          prd: assignment().prd,
        });
        const { done, seen } = runTurn(
          turn,
          { ...session('record'), submit: { summary: 'Recorded.' } },
          { manifest: noPrdManifest },
        );
        await expect(done).resolves.toBe('completed');
        expect(seen[0]!.prd).toBeUndefined();
        expect(seen[0]!.input).toContain('- Source link (link): https://example.com/a');
        expect(seen[0]!.prompt).toContain(
          `The input this run was started with is the task source: ${join(seen[0]!.options.cwd!, 'INPUT.md')}.`,
        );
        expect(seen[0]!.prompt).not.toContain('PRD');
      });

      it('a run without an input, started before the workflow gave up the PRD, still works from the PRD', async () => {
        const turn = inputTurn({
          run: { ...assignment().run, input: null },
          workflow: noPrd,
          prd: assignment().prd,
        });
        const { done, seen } = runTurn(
          turn,
          { ...session('draft'), propose: [{ ...proposal, repositories: [] }] },
          { manifest: noPrdManifest },
        );
        await expect(done).resolves.toBe('completed');
        expect(seen[0]!.prd).toBe(assignment().prd!.markdown);
        expect(seen[0]!.input).toBeUndefined();
        expect(seen[0]!.prompt).toContain(`The PRD is the task source: ${join(seen[0]!.options.cwd!, 'PRD.md')}.`);
      });
    });
  });

  it('a scope turn’s first prompt carries the run’s notes under their heading', async () => {
    const turn = assignment({ run: { ...assignment().run, notes: 'Build on feat/PROJ-1-exports.' } });
    const { done, seen } = runTurn(turn, { propose: [proposal] });
    await expect(done).resolves.toBe('completed');
    expect(seen[0]!.prompt).toMatch(
      /Notes from the person who started this run[^\n]*\n+Build on feat\/PROJ-1-exports\./,
    );
  });

  it('writes the documents of the change’s earlier runs beside the task source, and no directory without any', async () => {
    const earlier = {
      workflowTitle: 'PRD writer',
      runName: 'PROJ-7',
      kind: 'result' as const,
      version: 2,
      title: 'Orders export PRD',
      submittedAt: '2026-10-09T08:00:00.000Z',
    };
    const found: Array<Record<string, string> | null> = [];
    const transcript = (cwd: string) => {
      const dir = join(cwd, '.change-documents');
      found.push(
        existsSync(dir)
          ? Object.fromEntries(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')]))
          : null,
      );
      return [];
    };
    const withDocuments = assignment({
      changeDocuments: { documents: [{ ...earlier, markdown: '# Orders export\n' }], omitted: [] },
    });

    const first = runTurn(withDocuments, { propose: [proposal], transcript });
    await expect(first.done).resolves.toBe('completed');
    const second = runTurn(assignment(), { propose: [proposal], transcript });
    await expect(second.done).resolves.toBe('completed');

    expect(found[0]).toMatchObject({ '01-result-v2-orders-export-prd.md': '# Orders export\n' });
    expect(found[0]!['INDEX.md']).toContain('01-result-v2-orders-export-prd.md: result document "Orders export PRD"');
    expect(first.seen[0]!.prompt).toContain(join(first.seen[0]!.options.cwd!, '.change-documents'));
    expect(found[1]).toBeNull();
    expect(second.seen[0]!.prompt).not.toContain('.change-documents');
  });

  describe('base branches in the scope phase', () => {
    let root: string;
    let orders: string;
    let billing: string;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'runner-branch-scan-'));
      orders = await bareRemote(root, 'orders-api', { 'src/orders.ts': 'export {};\n' });
      await pushAsPerson(orders, 'feat/PROJ-1-exports', 'src/epic.ts', 'export const epic = 1;\n');
      await pushAsPerson(orders, 'fix/unrelated', 'src/fix.ts', 'export {};\n');
      await pushAsPerson(orders, 'feat/PROJ-12-other-epic', 'src/other.ts', 'export {};\n');
      await pushAsPerson(orders, 'feat/SUBPROJ-1-x', 'src/sub.ts', 'export {};\n');
      billing = await bareRemote(root, 'billing-api', { 'src/billing.ts': 'export {};\n' });
      await pushAsPerson(billing, 'feature/other', 'src/other.ts', 'export {};\n');
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const scanTurn = (maxReads = 5, siblings: Array<{ issueKey: string; branch: string }> = []) =>
      assignment({
        branchScan: {
          epicKey: 'PROJ-1',
          maxReads,
          siblings,
          repositories: [
            { key: 'orders-api', cloneUrl: `file://${orders}` },
            { key: 'billing-api', cloneUrl: `file://${billing}` },
            { key: 'broken-api', cloneUrl: `file://${join(root, 'missing.git')}` },
          ],
        },
      });

    it('lists the branches containing the epic key with each repository’s default branch, and names an unchecked one', async () => {
      const { done, seen } = runTurn(scanTurn(), { propose: [proposal] });
      await expect(done).resolves.toBe('completed');
      const prompt = seen[0]!.prompt;
      expect(prompt).toContain('Base-branch candidates');
      expect(prompt).toMatch(/orders-api: feat\/PROJ-1-exports \(default branch: main\)/);
      expect(prompt).not.toMatch(/billing-api:/);
      expect(prompt).not.toContain('fix/unrelated');
      expect(prompt).not.toContain('feat/PROJ-12-other-epic');
      expect(prompt).not.toContain('feat/SUBPROJ-1-x');
      expect(prompt).toMatch(/could not be checked: broken-api/);
    });

    it('offers the run branch of another story of the epic in the repositories that have it', async () => {
      await pushAsPerson(orders, 'coredoc/PROJ-2', 'src/story.ts', 'export {};\n');
      const turn = scanTurn(5, [
        { issueKey: 'PROJ-2', branch: 'coredoc/PROJ-2' },
        { issueKey: 'PROJ-3', branch: 'coredoc/PROJ-3' },
      ]);
      const { done, seen } = runTurn(turn, { propose: [proposal] });
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.prompt).toContain('- PROJ-2: coredoc/PROJ-2 (orders-api)');
      expect(seen[0]!.prompt).not.toContain('coredoc/PROJ-3');
    });

    it('refuses a proposal that leaves out a candidate repository, and accepts one that drops it with a reason', async () => {
      const left = { ...proposal, repositories: [{ key: 'billing-api', reason: 'Bills', changes: 'Export' }] };
      const { done, seen } = runTurn(scanTurn(), {
        propose: [
          left,
          { ...left, droppedSeeds: [{ key: 'orders-api', reason: 'Its epic branch holds no export work' }] },
        ],
      });
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.prompt).toContain('every base-branch candidate repository');
      expect(seen[0]!.toolErrors.join()).toContain(
        'Base-branch candidate repository \\"orders-api\\" must be included',
      );
      expect(api.proposals).toEqual([
        expect.objectContaining({ droppedSeeds: [expect.objectContaining({ key: 'orders-api' })] }),
      ]);
    });

    it('read_repo keeps a separate clone for keys that share a directory-safe name', async () => {
      const turn = assignment({
        branchScan: {
          epicKey: null,
          maxReads: 5,
          repositories: [
            { key: 'team/api', cloneUrl: `file://${orders}` },
            { key: 'team_api', cloneUrl: `file://${billing}` },
          ],
        },
      });
      const { done, seen } = runTurn(turn, {
        readRepo: [{ key: 'team/api' }, { key: 'team_api' }],
        propose: [proposal],
      });
      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.reads.map((read) => read.isError)).toEqual([false, false]);
      expect(new Set(seen[0]!.readPaths).size).toBe(2);
      expect(seen[0]!.readPathsAlive).toEqual([true, true]);
    });

    it('read_repo clones the named branch shallowly; unknown repositories, missing or unsafe branches and clones over the cap are refused', async () => {
      const { done, seen } = runTurn(scanTurn(1), {
        readRepo: [
          { key: 'orders-api', branch: 'feat/PROJ-1-exports' },
          { key: 'nope-api' },
          { key: 'orders-api', branch: 'missing' },
          { key: 'orders-api', branch: '--upload-pack=touch /tmp/x' },
          { key: 'orders-api', branch: 'a..b' },
          { key: 'billing-api' },
        ],
        propose: [proposal],
      });
      await expect(done).resolves.toBe('completed');
      const [cloned, unknown, missing, option, invalid, overCap] = seen[0]!.reads;
      expect(cloned!.isError).toBe(false);
      const path = /cloned at (\S+?)[.,]? /.exec(cloned!.text)?.[1];
      expect(path).toBeTruthy();
      expect(seen[0]!.epicFile).toBe('export const epic = 1;\n');
      expect(seen[0]!.cloneDepth).toBe('1');
      expect([unknown, missing, option, invalid, overCap].map((read) => read!.isError)).toEqual([
        true,
        true,
        true,
        true,
        true,
      ]);
      expect(unknown!.text).toContain('nope-api');
      expect(missing!.text).toContain('missing');
      expect(cloned!.text).toContain('may read 0 more repositories');
      expect(missing!.text).toContain('list_branches');
      expect(overCap!.text).toMatch(/at most 1 repositories and has read orders-api/);
    });

    it("list_branches names a repository's branches without cloning it or using up a read", async () => {
      const { done, seen } = runTurn(scanTurn(1), {
        readRepo: [
          { tool: 'list_branches', key: 'orders-api', contains: 'proj-1' },
          { tool: 'list_branches', key: 'billing-api' },
          { tool: 'list_branches', key: 'nope-api' },
          { key: 'orders-api' },
        ],
        propose: [proposal],
      });
      await expect(done).resolves.toBe('completed');
      const [filtered, all, unknown, read] = seen[0]!.reads;
      expect(filtered!.text.split('\n').slice(1)).toEqual([
        '- feat/PROJ-1-exports',
        '- feat/PROJ-12-other-epic',
        '- feat/SUBPROJ-1-x',
      ]);
      expect(all!.text).toMatch(/^billing-api: default branch \S+; 2 branches\.\n/);
      expect(all!.text).toContain('- feature/other');
      expect(unknown).toMatchObject({ isError: true, text: expect.stringContaining('nope-api') });
      expect(read!.isError).toBe(false);
    });
  });

  it('a later turn restores the archive and resumes the same session with its input text', async () => {
    const first = assignment();
    await runTurn(first, { propose: [proposal] }).done;

    const second = assignment({
      turn: { ...first.turn, id: crypto.randomUUID(), ordinal: 2, inputText: 'Also cover billing exports.' },
      run: first.run,
      hasStateArchive: true,
    });
    const { done, seen } = runTurn(second, { propose: [proposal] });
    await expect(done).resolves.toBe('completed');
    expect(seen[0]!.options.resume).toBe(first.run.sessionId);
    expect(seen[0]!.options.sessionId).toBeUndefined();
    expect(seen[0]!.prompt).toBe('Also cover billing exports.');
    // The proposal file of the first turn is back, though the scratch volume was wiped in between.
    expect(seen[0]!.spec).toBe(proposal.specMarkdown);
  });

  describe('files the session wrote in its working directory', () => {
    const later = (first: TurnAssignment) =>
      assignment({
        turn: { ...first.turn, id: crypto.randomUUID(), ordinal: 2, inputText: 'Go on.' },
        run: first.run,
        hasStateArchive: true,
      });

    it.each([
      ['ended on a question', { ask: [{ toolUseId: 'toolu_ask_1' }] }],
      ['failed', { result: 'throw' as const }],
    ])('are there again in the turn after one that %s, and the prompt says so', async (_case, ending) => {
      const first = assignment();
      await runTurn(first, {
        ...ending,
        transcript: (cwd) => {
          mkdirSync(join(cwd, 'notes', 'sources'), { recursive: true });
          writeFileSync(join(cwd, 'notes', 'sources', 'findings.md'), '# Findings\n');
          return [];
        },
      }).done;

      let found: string | undefined;
      const { done, seen } = runTurn(later(first), {
        propose: [proposal],
        transcript: (cwd) => {
          found = readFileSync(join(cwd, 'notes', 'sources', 'findings.md'), 'utf8');
          return [];
        },
      });
      await expect(done).resolves.toBe('completed');
      expect(found).toBe('# Findings\n');
      expect(seen[0]!.prompt).toBe(
        'Go on.\n\nThe 1 file(s) the previous turn left in the working directory, outside any git checkout, are there again.',
      );
    });

    it('give way before the archive limit fails the turn, and the next turn is told which are gone', async () => {
      const first = assignment();
      const options = { maxArchiveBytes: 100_000 };
      await runTurn(
        first,
        {
          propose: [proposal],
          transcript: (cwd) => {
            // Random, so it does not compress under the limit.
            writeFileSync(join(cwd, 'download.bin'), randomBytes(200_000));
            return [];
          },
        },
        options,
      ).done;
      expect(api.completions[0]!.body.outcome).toEqual({ kind: 'ended' });
      expect(api.uploads).toBe(1);

      let found = true;
      const { done, seen } = runTurn(
        later(first),
        {
          propose: [proposal],
          transcript: (cwd) => {
            found = existsSync(join(cwd, 'download.bin'));
            return [];
          },
        },
        options,
      );
      await expect(done).resolves.toBe('completed');
      expect(found).toBe(false);
      expect(seen[0]!.prompt).toContain('are gone; fetch or produce them again');
      expect(seen[0]!.prompt).toContain('- download.bin (200000 bytes)');
    });
  });

  it('writes the package registry setting into the turn home before the session, never into the work tree', async () => {
    const { done, seen } = runTurn(
      assignment(),
      { propose: [proposal] },
      {
        packageRegistries: [
          { scope: '@acme', url: 'https://npm.pkg.github.com/', token: 'ghp_bot-token-0123456789' },
          { scope: null, url: 'https://npm-mirror.internal.example/npm/', token: null },
        ],
      },
    );

    await expect(done).resolves.toBe('completed');
    expect(seen[0]!.npmrc).toBe(
      [
        '@acme:registry=https://npm.pkg.github.com/',
        '//npm.pkg.github.com/:_authToken=ghp_bot-token-0123456789',
        'registry=https://npm-mirror.internal.example/npm/',
        '',
      ].join('\n'),
    );
    expect(seen[0]!.workNpmrc).toBe(false);
    expect(await readdir(scratch)).toEqual([]);
  });

  it.each([
    [RunFailureCode.SessionMismatch, { reportSessionId: '00000000-0000-4000-8000-000000000000' }],
    [RunFailureCode.PluginMissing, { plugins: [] }],
    [
      RunFailureCode.PluginMissing,
      { pluginErrors: [{ plugin: 'coredoc-workflows', type: 'hook-load-failed', message: 'bad hook' }] },
    ],
    [RunFailureCode.AgentError, { result: 'throw' as const }],
    [
      RunFailureCode.AgentError,
      { result: { subtype: 'error_during_execution', is_error: true, errors: ['authentication_failed'] } },
    ],
  ])('fails the run with %s', async (code, script) => {
    const { done } = runTurn(assignment(), script as SessionScript);
    await expect(done).resolves.toBe('completed');
    expect(api.completions[0]!.body.outcome).toMatchObject({ kind: 'failed', code });
  });

  describe('model failures', () => {
    it.each([
      [
        'a rejected credential',
        { error: 'authentication_failed', status: 401, text: 'Invalid API key · Fix external API key' },
        /^The model credential was rejected/,
      ],
      [
        'a credential without permission',
        {
          error: 'authentication_failed',
          status: 403,
          text: 'Failed to authenticate. API Error: 403 Your API key does not have permission to use the specified resource.',
        },
        /^The model credential was rejected/,
      ],
      [
        'exhausted credit',
        { error: 'billing_error', status: 400, text: 'Credit balance is too low' },
        /^The model provider's credit or limit is exhausted/,
      ],
      [
        'a reached usage limit',
        {
          error: 'unknown',
          status: 400,
          text: 'API Error: 400 You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.',
        },
        /^The model provider's credit or limit is exhausted/,
      ],
      [
        'an unknown model',
        { error: 'model_not_found', status: 404, text: "There's an issue with the selected model (claude-x)." },
        /^The configured model does not exist or the model credential cannot use it/,
      ],
      [
        'a refused request',
        { error: 'unknown', status: 400, text: 'API Error: 400 messages: field required' },
        /^The model provider refused the request/,
      ],
    ])('%s fails the run with agent_error and a plain reason', async (_name, failure, reason) => {
      const { done } = runTurn(assignment(), { apiError: failure });

      await expect(done).resolves.toBe('completed');
      const { outcome } = api.completions[0]!.body;
      expect(outcome).toMatchObject({
        kind: 'failed',
        code: RunFailureCode.AgentError,
        reason: expect.stringMatching(reason),
      });
      expect((outcome as { reason: string }).reason).toContain(failure.text);
    });

    it.each([
      [
        'an overloaded model',
        { error: 'server_error', status: 529, text: 'API Error: 529 Overloaded. This is a server-side issue.' },
      ],
      ['a rate limit', { error: 'rate_limit', status: 429, text: 'API Error: Request rejected (429) · rate limit' }],
      [
        'a lost connection',
        { error: 'server_error', status: null, text: 'API Error: Connection dropped (ECONNRESET)' },
      ],
      [
        'a provider server error',
        { error: 'server_error', status: 500, text: 'API Error: 500 Internal server error.' },
      ],
    ])('%s sends the turn back to the queue with the spend so far, uploading nothing', async (_name, failure) => {
      const turn = assignment({ run: { ...assignment().run, priorSessionSpendUsd: 0.5 } });
      const { done } = runTurn(turn, { apiError: { ...failure, costUsd: 0.8 } });

      await expect(done).resolves.toBe('completed');
      expect(api.uploads).toBe(0);
      expect(api.completions[0]!.body).toMatchObject({
        outcome: { kind: 'transient', reason: expect.stringContaining(failure.text) },
        spend: { costUsd: 0.3 },
      });
    });

    describe('subscription keys on a development runner', () => {
      const resetsAt = Math.floor(Date.now() / 1000) + 3600;
      /** A key at a limit, its plan's by default: the session starts its transcript, the stream reports the rejected window, then the request fails. */
      const atLimit = (
        { prompt, options }: Parameters<QueryFn>[0],
        limit = { window: 'five_hour', text: "You've hit your session limit · resets 3pm", resetsAt },
      ) =>
        (async function* () {
          const sessionId = options.sessionId ?? options.resume!;
          const project = join(options.env!.CLAUDE_CONFIG_DIR!, 'projects', 'work');
          await mkdir(project, { recursive: true });
          await writeFile(join(project, `${sessionId}.jsonl`), `{"prompt":${JSON.stringify(prompt)}}\n`);
          yield {
            type: 'rate_limit_event',
            rate_limit_info: {
              status: 'rejected',
              rateLimitType: limit.window,
              utilization: 1,
              resetsAt: limit.resetsAt,
            },
            session_id: sessionId,
          } as unknown as SDKMessage;
          yield* apiFailure({ error: 'rate_limit', status: 429, text: limit.text }, sessionId);
        })();
      const runWithKeys = (keys: SubscriptionKeys) => {
        const sessions: Array<{ token: string; prompt: string; sessionId?: string; resume?: string }> = [];
        const scripted = fakeQuery({ propose: [proposal] }, []);
        const { done } = runTurn(
          assignment(),
          {},
          {
            modelCredentialKind: 'subscription',
            subscriptionKeys: keys,
            query: (params) => {
              const token = params.options.env!.CLAUDE_CODE_OAUTH_TOKEN!;
              const { sessionId, resume } = params.options;
              sessions.push({ token, prompt: params.prompt, sessionId, resume });
              return token === 'tok-a' ? atLimit(params) : scripted(params);
            },
          },
        );
        return { done, sessions };
      };

      it('a key at its limit is set aside and the session continues under the next key', async () => {
        const keys = new SubscriptionKeys([
          { label: 'a', token: 'tok-a' },
          { label: 'b', token: 'tok-b' },
        ]);
        const { done, sessions } = runWithKeys(keys);

        await expect(done).resolves.toBe('completed');
        expect(sessions).toMatchObject([
          { token: 'tok-a', resume: undefined },
          { token: 'tok-b', prompt: 'Continue where you stopped.', resume: sessions[0]!.sessionId },
        ]);
        expect(sessions[0]!.sessionId).toBeTruthy();
        expect(api.proposals).toEqual([expect.objectContaining({ title: 'Order exports' })]);
        expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' } });
        expect(keys.report()).toMatchObject([
          {
            label: 'a',
            active: false,
            exhaustedUntil: new Date(resetsAt * 1000).toISOString(),
            fiveHour: { utilization: 100 },
          },
          { label: 'b', active: true, exhaustedUntil: null },
        ]);
      });

      describe('with a server that assigns keys', () => {
        const pool = () =>
          new SubscriptionKeys([
            { label: 'a', token: 'tok-a' },
            { label: 'b', token: 'tok-b' },
            { label: 'c', token: 'tok-c' },
          ]);

        it('runs the session on the key the server names', async () => {
          api.assignKey = ({ keys }) => ({ label: 'c', keys });
          const { done, sessions } = runWithKeys(pool());

          await expect(done).resolves.toBe('completed');
          expect(sessions.map(({ token }) => token)).toEqual(['tok-c']);
          expect(api.keyRequests).toMatchObject([{ keys: [{ label: 'a' }, { label: 'b' }, { label: 'c' }] }]);
        });

        it('reports the refused key and continues the session on the one named next', async () => {
          api.assignKey = ({ keys }) => ({ label: keys[0]!.exhaustedUntil ? 'c' : 'a', keys });
          const { done, sessions } = runWithKeys(pool());

          await expect(done).resolves.toBe('completed');
          expect(sessions).toMatchObject([
            { token: 'tok-a', resume: undefined },
            { token: 'tok-c', prompt: 'Continue where you stopped.', resume: sessions[0]!.sessionId },
          ]);
          expect(api.keyRequests[1]!.keys[0]).toMatchObject({
            label: 'a',
            exhaustedUntil: new Date(resetsAt * 1000).toISOString(),
            exhaustedSince: expect.any(String),
          });
        });

        it('asks again after a refusal, also when every other key was at a limit as the session started', async () => {
          const until = new Date(resetsAt * 1000).toISOString();
          api.assignKey = ({ keys }) =>
            keys[0]!.exhaustedUntil
              ? { label: 'c', keys }
              : { label: 'a', keys: keys.map((key, index) => (index > 0 ? { ...key, exhaustedUntil: until } : key)) };
          const { done, sessions } = runWithKeys(pool());

          await expect(done).resolves.toBe('completed');
          expect(sessions.map(({ token }) => token)).toEqual(['tok-a', 'tok-c']);
          expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' } });
        });

        it('reports the refusal of the last key before the turn fails, and that the session is over', async () => {
          api.assignKey = ({ keys }) => ({ label: keys[0]!.exhaustedUntil ? null : 'a', keys });
          const { done, sessions } = runWithKeys(new SubscriptionKeys([{ label: 'a', token: 'tok-a' }]));

          await expect(done).resolves.toBe('completed');
          expect(sessions).toHaveLength(1);
          expect(api.keyRequests.map(({ keys }) => keys[0]!.exhaustedUntil)).toEqual([
            null,
            new Date(resetsAt * 1000).toISOString(),
          ]);
          expect(api.events.filter((event) => event.type === 'done')).toMatchObject([{ ok: false }]);
          expect(api.completions[0]!.body).toMatchObject({
            outcome: {
              kind: 'failed',
              reason: expect.stringContaining('Every subscription key is at its usage limit'),
            },
          });
        });

        it('fails with the reset the other runners learned when the server has no key left', async () => {
          const until = new Date(resetsAt * 1000).toISOString();
          api.assignKey = ({ keys }) => ({
            label: null,
            keys: keys.map((key) => ({ ...key, exhaustedUntil: until })),
          });
          const { done, sessions } = runWithKeys(pool());

          await expect(done).resolves.toBe('completed');
          expect(sessions).toEqual([]);
          expect(api.completions[0]!.body).toMatchObject({
            outcome: { kind: 'failed', reason: expect.stringContaining(`the first resets at ${until}`) },
          });
        });

        it('chooses by itself when the server refuses the request', async () => {
          api.assignKey = ({ keys }) => ({ label: 'c', keys });
          api.faults.push({ action: 'subscription-key', status: 400 });
          const keys = pool();
          keys.recordUsage('a', { fiveHour: { utilization: 50, resetsAt: new Date(resetsAt * 1000).toISOString() } });
          const { done, sessions } = runWithKeys(keys);

          await expect(done).resolves.toBe('completed');
          expect(sessions.map(({ token }) => token)).toEqual(['tok-b']);
        });

        it('stops the turn when the lease is lost, without a session', async () => {
          api.faults.push({ action: 'subscription-key', status: 409, code: 'LEASE_LOST' });
          const { done, sessions } = runWithKeys(pool());

          await expect(done).resolves.toBe('lease_lost');
          expect(sessions).toEqual([]);
        });
      });

      it('with every key at its limit the run fails and says when the first key resets', async () => {
        const { done, sessions } = runWithKeys(new SubscriptionKeys([{ label: 'a', token: 'tok-a' }]));

        await expect(done).resolves.toBe('completed');
        expect(sessions.map(({ token }) => token)).toEqual(['tok-a']);
        expect(api.completions[0]!.body).toMatchObject({
          outcome: {
            kind: 'failed',
            code: RunFailureCode.AgentError,
            reason: `Every subscription key is at its usage limit; the first resets at ${new Date(resetsAt * 1000).toISOString()}.`,
          },
        });
      });

      it('a limit after a recorded proposal ends the turn with it: the session is not continued under the next key', async () => {
        const keys = new SubscriptionKeys([
          { label: 'a', token: 'tok-a' },
          { label: 'b', token: 'tok-b' },
        ]);
        const refusedAtTheEnd = fakeQuery(
          {
            propose: [proposal],
            apiError: { error: 'rate_limit', status: 429, text: "You've hit your session limit · resets 3pm" },
          },
          [],
        );
        const again = fakeQuery({ propose: [{ ...proposal, title: 'Proposed again' }] }, []);
        const tokens: string[] = [];
        const { done } = runTurn(
          assignment(),
          {},
          {
            modelCredentialKind: 'subscription',
            subscriptionKeys: keys,
            query: (params) => {
              tokens.push(params.options.env!.CLAUDE_CODE_OAUTH_TOKEN!);
              return tokens.length === 1 ? refusedAtTheEnd(params) : again(params);
            },
          },
        );

        await expect(done).resolves.toBe('completed');
        expect(tokens).toEqual(['tok-a']);
        expect(api.proposals).toEqual([expect.objectContaining({ title: 'Order exports' })]);
        expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' } });
        // The key is still set aside for the next turn.
        expect(keys.report()).toMatchObject([
          { label: 'a', active: false, exhaustedUntil: expect.any(String) },
          { label: 'b', active: true, exhaustedUntil: null },
        ]);
      });

      describe('a phase with a fallback model', () => {
        const OWN = 'claude-opus-5-5';
        const BACKUP = 'claude-sonnet-5-5';
        const at = (seconds: number) => new Date(seconds * 1000).toISOString();
        const resetAt = at(resetsAt);
        const later = at(resetsAt + 3600);
        const sooner = at(resetsAt - 1800);
        const manifest = (fallback?: { model: string; effort?: string }, gated = false) =>
          resolveManifest(
            JSON.stringify({
              version: 2,
              workflows: {
                review: {
                  title: 'Document review',
                  repositories: 'none',
                  delivery: 'none',
                  plugins: [{ path: '/opt/acme/plugins/review' }],
                  input: { fields: [{ name: 'link', type: 'url', label: 'Source link' }] },
                  phases: [
                    {
                      id: 'review',
                      gate: gated ? 'acceptance' : 'none',
                      entrySkill: 'review:run',
                      model: OWN,
                      effort: 'high',
                      fallback,
                    },
                    ...(gated ? [{ id: 'record', gate: 'none', entrySkill: 'review:record' }] : []),
                  ],
                },
              },
            }),
            PLUGIN,
          );
        type Limit = NonNullable<Parameters<typeof atLimit>[1]>;
        const ownAtLimit: Limit = {
          window: 'seven_day_opus',
          text: "You've hit your Opus limit · resets Monday",
          resetsAt,
        };
        const full = (name: string, resetsAt: string) => ({ models: [{ name, utilization: 100, resetsAt }] });
        const twoKeys = (now?: () => number) =>
          new SubscriptionKeys(
            [
              { label: 'a', token: 'tok-a' },
              { label: 'b', token: 'tok-b' },
            ],
            now,
          );
        const base: SessionScript = {
          plugins: [{ name: 'review', path: '/opt/acme/plugins/review' }],
          initSkills: ['review:run'],
          skills: ['review:run'],
        };
        const handIn: SessionScript = { submit: { summary: 'Reviewed.' } };

        type Call = { token: string; model?: string; effort?: string; prompt: string; resume?: string };
        /**
         * One turn of the phase. `answer` picks, for each call, the limit it ends at or what its session
         * does; by default the phase's model is at its limit and any other session hands in a result.
         */
        const runReview = (
          keys: SubscriptionKeys | undefined,
          resolved: ReturnType<typeof manifest>,
          answer: (call: Call, index: number) => Limit | SessionScript = ({ model }) =>
            model === OWN ? ownAtLimit : handIn,
          turnOverrides: Partial<TurnAssignment> = {},
        ) => {
          const calls: Call[] = [];
          const turn = assignment({
            turn: { ...assignment().turn, kind: 'review' },
            run: { ...assignment().run, issueKey: null, input: { link: 'https://example.com/a' } },
            workflow: workflowShape(resolved.workflows[0]!),
            prd: null,
            ...turnOverrides,
          });
          const { done } = runTurn(
            turn,
            {},
            {
              manifest: resolved,
              ...(keys ? { modelCredentialKind: 'subscription', subscriptionKeys: keys } : {}),
              query: (params) => {
                const { env, model, effort, resume } = params.options;
                const call = {
                  token: env!.CLAUDE_CODE_OAUTH_TOKEN ?? '',
                  model,
                  effort,
                  prompt: params.prompt,
                  resume,
                };
                calls.push(call);
                const answered = answer(call, calls.length - 1);
                if ('window' in answered) return atLimit(params, answered);
                return (async function* () {
                  // A warning of the window Claude Code does not name: it is the session's model's own.
                  yield {
                    type: 'rate_limit_event',
                    rate_limit_info: {
                      status: 'allowed_warning',
                      rateLimitType: 'seven_day_overage_included',
                      utilization: 0.4,
                      resetsAt: resetsAt + 3600,
                    },
                    session_id: params.options.sessionId ?? params.options.resume!,
                  } as unknown as SDKMessage;
                  yield* fakeQuery({ ...base, ...answered }, [])(params);
                })();
              },
            },
          );
          return { done, calls, turn };
        };
        const notices = () =>
          api.events.flatMap((event) =>
            event.type === 'raw' && event.text.startsWith('[fallback] ') ? [event.text] : [],
          );
        const notice = `[fallback] Ran on the backup model ${BACKUP}: ${OWN} was at its usage limit until ${resetAt}.`;

        it('starts the session on the fallback, with the phase’s effort, when no key can run the phase’s model', async () => {
          const keys = new SubscriptionKeys([{ label: 'a', token: 'tok-a' }]);
          keys.recordUsage('a', full('Opus', resetAt));
          const { done, calls } = runReview(keys, manifest({ model: BACKUP }));

          await expect(done).resolves.toBe('completed');
          expect(calls).toMatchObject([{ token: 'tok-a', model: BACKUP, effort: 'high', resume: undefined }]);
          expect(calls[0]!.prompt).not.toBe('Continue where you stopped.');
          expect(api.results).toEqual([expect.objectContaining({ summary: 'Reviewed.' })]);
          expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' } });
          expect(notices()).toEqual([notice]);
          // What the stream reported on the fallback is the fallback's window, not the phase's model's.
          expect(keys.report()[0]!.models).toEqual([
            { name: 'Opus', utilization: 100, resetsAt: resetAt },
            { name: 'Sonnet', utilization: 40, resetsAt: later },
          ]);
        });

        it('continues a session whose model reached its limit on the fallback, with the fallback’s own effort', async () => {
          const keys = new SubscriptionKeys([{ label: 'a', token: 'tok-a' }]);
          const { done, calls, turn } = runReview(keys, manifest({ model: BACKUP, effort: 'medium' }));

          await expect(done).resolves.toBe('completed');
          expect(calls).toMatchObject([
            { token: 'tok-a', model: OWN, effort: 'high', resume: undefined },
            {
              token: 'tok-a',
              model: BACKUP,
              effort: 'medium',
              prompt: 'Continue where you stopped.',
              resume: turn.run.sessionId,
            },
          ]);
          expect(api.results).toEqual([expect.objectContaining({ summary: 'Reviewed.' })]);
          expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' }, spend: { costUsd: 1.2 } });
          expect(notices()).toEqual([notice]);
          // One session to the people reading the run: it is done once, at its end.
          expect(api.events.filter((event) => event.type === 'done')).toMatchObject([{ ok: true }]);
          expect(keys.report()).toMatchObject([
            {
              label: 'a',
              active: true,
              exhaustedUntil: null,
              models: [
                { name: 'Opus', utilization: 100 },
                { name: 'Sonnet', utilization: 40 },
              ],
            },
          ]);
        });

        it('prefers the phase’s model under another key to the fallback', async () => {
          const { done, calls } = runReview(twoKeys(), manifest({ model: BACKUP }), ({ token }) =>
            token === 'tok-a' ? ownAtLimit : handIn,
          );

          await expect(done).resolves.toBe('completed');
          expect(calls.map(({ token, model }) => [token, model])).toEqual([
            ['tok-a', OWN],
            ['tok-b', OWN],
          ]);
          expect(notices()).toEqual([]);
        });

        it('stays on the fallback until the session ends, also once a key can run the phase’s model again', async () => {
          let ahead = 0;
          const keys = twoKeys(() => Date.now() + ahead);
          keys.recordUsage('b', full('Opus', resetAt));
          const planAtLimit = {
            window: 'five_hour',
            text: "You've hit your session limit · resets 3pm",
            resetsAt: resetsAt + 5 * 3600,
          };
          const { done, calls } = runReview(keys, manifest({ model: BACKUP }), ({ model }, index) => {
            if (model === OWN) return ownAtLimit;
            if (index > 1) return handIn;
            // The model's window resets while the session is on the fallback, then the key reaches its plan's limit.
            ahead = 2 * 3_600_000;
            return planAtLimit;
          });

          await expect(done).resolves.toBe('completed');
          expect(keys.current(OWN)?.label).toBe('b');
          expect(calls.map(({ token, model }) => [token, model])).toEqual([
            ['tok-a', OWN],
            ['tok-a', BACKUP],
            ['tok-b', BACKUP],
          ]);
          expect(notices()).toHaveLength(1);
          expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' } });
        });

        it('sets a key aside for the fallback only when the fallback reaches its own limit, and continues on it under the next key', async () => {
          const keys = twoKeys();
          keys.recordUsage('a', full('Opus', resetAt));
          keys.recordUsage('b', full('Opus', resetAt));
          const { done, calls } = runReview(keys, manifest({ model: BACKUP }), ({ token }) =>
            token === 'tok-a'
              ? { window: 'seven_day_sonnet', text: "You've hit your Sonnet limit · resets Monday", resetsAt }
              : handIn,
          );

          await expect(done).resolves.toBe('completed');
          expect(calls.map(({ token, model }) => [token, model])).toEqual([
            ['tok-a', BACKUP],
            ['tok-b', BACKUP],
          ]);
          expect(keys.report()[0]).toMatchObject({
            label: 'a',
            exhaustedUntil: null,
            models: [
              { name: 'Opus', utilization: 100 },
              { name: 'Sonnet', utilization: 100, resetsAt: resetAt },
            ],
          });
          expect(notices()).toHaveLength(1);
          expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' } });
        });

        it('fails the turn and leaves the keys alone when a helper that names the phase’s model is refused on the fallback', async () => {
          const keys = twoKeys();
          keys.recordUsage('a', full('Opus', later));
          keys.recordUsage('b', full('Opus', later));
          // The window of a model with its own limit comes with no model named.
          const { done, calls } = runReview(keys, manifest({ model: BACKUP }), () => ({
            window: 'seven_day_overage_included',
            text: "You've hit your Opus limit · resets Monday",
            resetsAt: resetsAt + 3600,
          }));

          await expect(done).resolves.toBe('completed');
          expect(calls.map(({ token, model }) => [token, model])).toEqual([['tok-a', BACKUP]]);
          expect(api.completions[0]!.body).toMatchObject({
            outcome: {
              kind: 'failed',
              code: RunFailureCode.AgentError,
              reason: `The session ran on the fallback model ${BACKUP}, and a request for ${OWN} was refused there: that model is at its usage limit until ${later}. A helper agent that names ${OWN} cannot run while the session is on the fallback.`,
            },
          });
          expect(keys.report()).toMatchObject([
            { label: 'a', exhaustedUntil: null, models: [{ name: 'Opus', utilization: 100 }] },
            { label: 'b', exhaustedUntil: null, models: [{ name: 'Opus', utilization: 100 }] },
          ]);
          expect(keys.current(BACKUP)?.label).toBe('a');
        });

        it.each([
          ['with a fallback', { model: BACKUP }, () => new SubscriptionKeys([{ label: 'a', token: 'tok-a' }])],
          ['without one, with another key free', undefined, () => twoKeys()],
        ])('a limit after the result was handed in ends the turn with it, %s: no second session', async (_case, fallback, pool) => {
          const keys = pool();
          const { done, calls } = runReview(keys, manifest(fallback), (_call, index) =>
            index === 0
              ? {
                  submit: { summary: 'Reviewed by the phase’s model.' },
                  apiError: { error: 'rate_limit', status: 429, text: "You've hit your Opus limit · resets Monday" },
                }
              : { submit: { summary: 'Reviewed again.' } },
          );

          await expect(done).resolves.toBe('completed');
          expect(calls.map(({ token, model }) => [token, model])).toEqual([['tok-a', OWN]]);
          expect(api.results.map(({ summary }) => summary)).toEqual(['Reviewed by the phase’s model.']);
          expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' } });
          expect(notices()).toEqual([]);
          // The limit is still recorded for the next turn.
          expect(keys.report()[0]!.models).toMatchObject([{ name: 'Opus', utilization: 100 }]);
        });

        it('runs a phase a person accepts on the fallback, and a later turn of its session too', async () => {
          const keys = new SubscriptionKeys([{ label: 'a', token: 'tok-a' }]);
          keys.recordUsage('a', full('Opus', resetAt));
          const resolved = manifest({ model: BACKUP }, true);
          const propose = () => ({ propose: [{ ...proposal, repositories: [] }] });
          const first = runReview(keys, resolved, propose);
          await expect(first.done).resolves.toBe('completed');
          expect(api.proposals).toHaveLength(1);

          const second = runReview(keys, resolved, propose, {
            turn: { ...first.turn.turn, id: crypto.randomUUID(), ordinal: 2, inputText: 'Also cover the annex.' },
            run: first.turn.run,
            hasStateArchive: true,
          });
          await expect(second.done).resolves.toBe('completed');

          expect(first.calls).toMatchObject([{ model: BACKUP, resume: undefined }]);
          expect(second.calls).toMatchObject([
            { model: BACKUP, resume: first.turn.run.sessionId, prompt: 'Also cover the annex.' },
          ]);
          expect(api.proposals).toHaveLength(2);
          // One line for each turn that ran on the fallback.
          expect(notices()).toEqual([notice, notice]);
        });

        it('tries the phase’s model first again in the next turn', async () => {
          let ahead = 0;
          const keys = new SubscriptionKeys([{ label: 'a', token: 'tok-a' }], () => Date.now() + ahead);
          keys.recordUsage('a', full('Opus', resetAt));
          const resolved = manifest({ model: BACKUP });
          const first = runReview(keys, resolved, () => handIn);
          await expect(first.done).resolves.toBe('completed');
          ahead = 2 * 3_600_000;
          const second = runReview(keys, resolved, () => handIn);
          await expect(second.done).resolves.toBe('completed');

          expect([...first.calls, ...second.calls].map(({ model }) => model)).toEqual([BACKUP, OWN]);
          expect(notices()).toHaveLength(1);
        });

        it('runs the session on the fallback also when the line about it cannot be recorded', async () => {
          const keys = new SubscriptionKeys([{ label: 'a', token: 'tok-a' }]);
          keys.recordUsage('a', full('Opus', resetAt));
          api.faults.push({ action: 'events', status: 400 });
          const { done, calls } = runReview(keys, manifest({ model: BACKUP }));

          await expect(done).resolves.toBe('completed');
          expect(calls.map(({ model }) => model)).toEqual([BACKUP]);
          expect(notices()).toEqual([]);
          expect(api.results).toEqual([expect.objectContaining({ summary: 'Reviewed.' })]);
          expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' } });
        });

        it('fails as before when no key can run the fallback either, naming both models and the earliest reset', async () => {
          const keys = new SubscriptionKeys([{ label: 'a', token: 'tok-a' }]);
          keys.recordUsage('a', full('Sonnet', sooner));
          const { done, calls } = runReview(keys, manifest({ model: BACKUP }));
          await expect(done).resolves.toBe('completed');

          // The fallback's window resets first.
          const reason = `Every subscription key is at its usage limit for ${OWN} and for the fallback model ${BACKUP}; the first resets at ${sooner}.`;
          expect(calls.map(({ model }) => model)).toEqual([OWN]);
          expect(api.completions[0]!.body).toMatchObject({
            outcome: { kind: 'failed', code: RunFailureCode.AgentError, reason },
          });
          expect(api.events.filter((event) => event.type === 'done')).toMatchObject([{ ok: false }]);

          // The same at the start of the next session: none is started.
          const next = runReview(keys, manifest({ model: BACKUP }));
          await expect(next.done).resolves.toBe('completed');
          expect(next.calls).toEqual([]);
          expect(api.completions[1]!.body).toMatchObject({ outcome: { kind: 'failed', reason } });
          expect(notices()).toEqual([]);
        });

        it('without a fallback fails the run when no key can run the phase’s model, as before', async () => {
          const keys = new SubscriptionKeys([{ label: 'a', token: 'tok-a' }]);
          const { done, calls } = runReview(keys, manifest());

          await expect(done).resolves.toBe('completed');
          expect(calls.map(({ model }) => model)).toEqual([OWN]);
          expect(api.completions[0]!.body).toMatchObject({
            outcome: {
              kind: 'failed',
              code: RunFailureCode.AgentError,
              reason: `Every subscription key is at its usage limit; the first resets at ${resetAt}.`,
            },
          });
          expect(notices()).toEqual([]);
        });

        it('has no effect with an API key: a rate limit there sends the turn back to the queue, as before', async () => {
          const { done, calls } = runReview(undefined, manifest({ model: BACKUP }));

          await expect(done).resolves.toBe('completed');
          expect(calls.map(({ model }) => model)).toEqual([OWN]);
          expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'transient' } });
          expect(notices()).toEqual([]);
        });
      });
    });

    it('a model failure after a recorded proposal still ends the turn with the proposal', async () => {
      const { done } = runTurn(assignment(), {
        propose: [proposal],
        apiError: { error: 'rate_limit', status: 429, text: 'API Error: Request rejected (429)' },
      });

      await expect(done).resolves.toBe('completed');
      expect(api.completions[0]!.body.outcome).toEqual({ kind: 'ended' });
    });
  });

  it.each([
    0, -3,
  ])('with a remaining budget of %s, starts no session and fails the run with budget_exhausted', async (remainingSpendUsd) => {
    const turn = assignment({ run: { ...assignment().run, remainingSpendUsd } });
    const { done, seen } = runTurn(turn, { propose: [proposal] });

    await expect(done).resolves.toBe('completed');
    expect(seen).toEqual([]);
    expect(api.uploads).toBe(0);
    expect(api.completions[0]!.body).toMatchObject({
      outcome: { kind: 'failed', code: RunFailureCode.BudgetExhausted },
      spend: null,
    });
  });

  it.each([
    ['a missing remaining budget', { remainingSpendUsd: undefined }, RunFailureCode.BudgetExhausted],
    ['a non-finite remaining budget', { remainingSpendUsd: Number.POSITIVE_INFINITY }, RunFailureCode.BudgetExhausted],
    ['a missing turn duration limit', { maxTurnDurationSeconds: undefined }, RunFailureCode.AgentError],
    ['a zero turn duration limit', { maxTurnDurationSeconds: 0 }, RunFailureCode.AgentError],
  ])('fails closed on %s, without starting a session', async (_name, overrides, code) => {
    const seen: Parameters<typeof fakeQuery>[1] = [];
    const executor = new ClaudeExecutor({
      query: fakeQuery({ propose: [proposal] }, seen),
      api: new RunnerApiClient({ baseUrl: api.baseUrl, workspaceId: WORKSPACE, token: TOKEN }),
      scratchRoot: scratch,
      manifest: resolveManifest(undefined, PLUGIN),
      scannerPluginPath: PLUGIN,
      modelApiKey: 'sk-ant-test',
      hostEnv: {},
    });
    const turn = assignment();
    // The contract refuses these shapes; the executor must not rely on that alone.
    const hostile = { ...turn, run: { ...turn.run, ...overrides } } as unknown as TurnAssignment;
    const io = {
      signal: new AbortController().signal,
      checkpoint: new AbortController().signal,
      emit: async () => undefined,
      proposeScope: async () => {
        throw new Error('no session may run');
      },
      downloadArchive: async () => Buffer.alloc(0),
      uploadArchive: async () => {
        throw new Error('nothing may be uploaded');
      },
      submitResult: async () => {
        throw new Error('no session may run');
      },
      reserveBranch: async () => {
        throw new Error('nothing may be pushed');
      },
      reportQuestion: async () => {
        throw new Error('no session may run');
      },
      requestRepo: async () => {
        throw new Error('no session may run');
      },
      attachIssue: async () => {
        throw new Error('no session may run');
      },
      setRunTitle: async () => {
        throw new Error('no session may run');
      },
    };

    const result = await executor.run(hostile, io);
    expect(seen).toEqual([]);
    expect(result).toMatchObject({ spend: null, outcome: { kind: 'failed', code } });
  });

  describe('a round of questions as one request', () => {
    const manifest = (questionBatches: boolean) =>
      resolveManifest(
        JSON.stringify({
          version: 2,
          workflows: {
            review: {
              title: 'Document review',
              repositories: 'none',
              delivery: 'none',
              plugins: [{ path: '/opt/acme/plugins/review' }],
              input: { fields: [{ name: 'link', type: 'url', label: 'Source link' }] },
              questionBatches,
              phases: [{ id: 'review', gate: 'none', entrySkill: 'review:run' }],
            },
          },
        }),
        PLUGIN,
      );
    const session = {
      plugins: [{ name: 'review', path: '/opt/acme/plugins/review' }],
      initSkills: ['review:run'],
      skills: ['review:run'],
      listTools: true,
    };
    const reviewTurn = (workflow: TurnAssignment['workflow']) =>
      assignment({
        turn: { ...assignment().turn, kind: 'review' },
        run: { ...assignment().run, issueKey: null, input: { link: 'https://example.com/a' } },
        workflow,
        prd: null,
      });
    const round = [COLOUR_QUESTION, { ...COLOUR_QUESTION, question: 'Which colour for the footer?' }];

    it('ask_questions reports the file as one request and ends the turn with the questions parked', async () => {
      api.questionState = 'open';
      const { done, seen } = runTurn(
        reviewTurn(workflowShape(manifest(true).workflows[0]!)),
        {
          ...session,
          transcript: (cwd) => {
            writeFileSync(join(cwd, 'questions.json'), JSON.stringify(round));
            return [];
          },
          control: (cwd) => [
            { name: 'ask_questions', arguments: { path: join(cwd, 'questions.json'), label: 'Round 1' } },
          ],
        },
        { manifest: manifest(true) },
      );

      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.tools).toContain('ask_questions');
      expect(seen[0]!.options.systemPrompt).toMatchObject({
        append: expect.stringContaining('mcp__agent_run__ask_questions'),
      });
      expect(seen[0]!.control).toEqual([{ isError: false, text: TURN_OVER_AFTER_QUESTIONS }]);
      expect(api.questions).toEqual([{ toolUseId: 'ask_questions', questions: round, batch: { label: 'Round 1' } }]);
      expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' } });
    });

    it.each([
      ['a refused request', { error: 'invalid_request', status: 400, text: 'API Error: 400 The request was refused.' }],
      [
        'a provider server error',
        { error: 'server_error', status: 500, text: 'API Error: 500 Internal server error.' },
      ],
      ['a rate limit', { error: 'rate_limit', status: 429, text: 'API Error: Request rejected (429)' }],
    ])('%s on the call that ends the turn after ask_questions still ends the turn with the questions parked', async (_name, apiError) => {
      api.questionState = 'open';
      const { done, seen } = runTurn(
        reviewTurn(workflowShape(manifest(true).workflows[0]!)),
        {
          ...session,
          listTools: false,
          transcript: (cwd) => {
            writeFileSync(join(cwd, 'questions.json'), JSON.stringify(round));
            return [];
          },
          control: (cwd) => [{ name: 'ask_questions', arguments: { path: join(cwd, 'questions.json') } }],
          apiError,
        },
        { manifest: manifest(true) },
      );

      await expect(done).resolves.toBe('completed');
      // Neither failed nor sent back to the queue, and the session was not started again.
      expect(api.completions[0]!.body.outcome).toEqual({ kind: 'ended' });
      expect(seen).toHaveLength(1);
      expect(api.questions).toHaveLength(1);
      expect(api.uploads).toBe(1);
    });

    it('does not read the questions from the turn’s tmp directory, which is gone when the answers arrive', async () => {
      const { done, seen } = runTurn(
        reviewTurn(workflowShape(manifest(true).workflows[0]!)),
        {
          ...session,
          listTools: false,
          transcript: () => [],
          control: () => {
            const path = join(seen[0]!.options.env!.TMPDIR!, 'questions.json');
            writeFileSync(path, JSON.stringify(round));
            return [{ name: 'ask_questions', arguments: { path } }];
          },
        },
        { manifest: manifest(true) },
      );

      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.control).toEqual([
        { isError: true, text: expect.stringContaining("is outside the run's directories") },
      ]);
      expect(api.questions).toEqual([]);
    });

    it('is not offered when the workflow, or the run’s copy of it, has no question batches', async () => {
      const off = runTurn(reviewTurn(workflowShape(manifest(false).workflows[0]!)), session, {
        manifest: manifest(false),
      });
      await expect(off.done).resolves.toBe('completed');
      expect(off.seen[0]!.tools).not.toContain('ask_questions');
      expect(off.seen[0]!.options.systemPrompt).toMatchObject({ append: expect.not.stringContaining('ask_questions') });

      const startedBefore = runTurn(reviewTurn(workflowShape(manifest(false).workflows[0]!)), session, {
        manifest: manifest(true),
      });
      await expect(startedBefore.done).resolves.toBe('completed');
      expect(startedBefore.seen[0]!.tools).not.toContain('ask_questions');
    });
  });

  describe('questions', () => {
    it('under pause, reports the question, defers the call and completes the turn with the question parked', async () => {
      api.questionState = 'open';
      const turn = assignment();
      const { done, seen } = runTurn(turn, { ask: [{ toolUseId: 'toolu_ask_1' }] });

      await expect(done).resolves.toBe('completed');
      expect(api.questions).toEqual([{ toolUseId: 'toolu_ask_1', questions: [COLOUR_QUESTION] }]);
      expect(seen[0]!.asks).toEqual([{ decision: 'defer' }]);
      expect(api.uploads).toBe(1);
      expect(api.completions[0]!.body).toMatchObject({ outcome: { kind: 'ended' }, spend: { costUsd: 0.4 } });
    });

    it('the resume turn re-runs the deferred call with the person’s answers and reports no new question', async () => {
      const answers = { [COLOUR_QUESTION.question]: 'Blue' };
      const turn = assignment({
        turn: { ...assignment().turn, ordinal: 2, inputText: 'A person answered your question.' },
        answer: { requestId: crypto.randomUUID(), toolUseId: 'toolu_ask_1', answers },
      });
      const { done, seen } = runTurn(turn, { ask: [{ toolUseId: 'toolu_ask_1' }], propose: [proposal] });

      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.asks).toEqual([{ decision: 'allow', answers }]);
      expect(api.questions).toEqual([]);
      expect(api.proposals).toHaveLength(1);
    });

    it('under assume, answers at once with the server’s answer and the session continues', async () => {
      api.questionState = 'auto_answered';
      const turn = assignment({ run: { ...assignment().run, questionsPolicy: QuestionsPolicy.Assume } });
      const { done, seen } = runTurn(turn, { ask: [{ toolUseId: 'toolu_ask_1' }], propose: [proposal] });

      await expect(done).resolves.toBe('completed');
      expect(api.questions).toHaveLength(1);
      expect(seen[0]!.asks).toEqual([
        { decision: 'allow', answers: { [COLOUR_QUESTION.question]: expect.stringMatching(/No one is available/) } },
      ]);
      expect(api.proposals).toHaveLength(1);
      expect(api.completions[0]!.body.outcome).toEqual({ kind: 'ended' });
    });

    it('a subagent’s question is returned to the main session and never reported', async () => {
      const { done, seen } = runTurn(assignment(), {
        ask: [{ toolUseId: 'toolu_sub', agentId: 'agent-7' }],
        propose: [proposal],
      });

      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.asks).toEqual([
        { decision: 'deny', reason: expect.stringContaining('return this question to the main session') },
      ]);
      expect(api.questions).toEqual([]);
    });

    it('a question the server refuses is denied, not let through unanswered', async () => {
      api.questionState = 'refused';
      const { done, seen } = runTurn(assignment(), { ask: [{ toolUseId: 'toolu_ask_1' }], propose: [proposal] });

      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.asks).toEqual([{ decision: 'deny', reason: expect.any(String) }]);
    });

    it('when no hook decided, the permission callback never lets a question through unanswered', async () => {
      const { done, seen } = runTurn(assignment(), {
        ask: [{ toolUseId: 'toolu_ask_1', skipHooks: true }],
        propose: [proposal],
      });

      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.asks).toEqual([{ decision: 'deny', reason: expect.any(String) }]);
    });

    it('reports the agent’s final message with the completion', async () => {
      const { done } = runTurn(assignment(), { result: { result: 'I could not tell which service owns exports.' } });

      await expect(done).resolves.toBe('completed');
      expect(api.completions[0]!.body.lastMessage).toBe('I could not tell which service owns exports.');
    });

    it('a subagent’s question that reaches the permission callback is returned to the main session', async () => {
      const { done, seen } = runTurn(assignment(), {
        ask: [{ toolUseId: 'toolu_sub', agentId: 'agent-7', skipHooks: true }],
        propose: [proposal],
      });

      await expect(done).resolves.toBe('completed');
      expect(seen[0]!.asks).toEqual([
        { decision: 'deny', reason: expect.stringContaining('return this question to the main session') },
      ]);
    });
  });

  it('reports what the agent did as structured events: tool calls paired with their results, skills, messages and the result', async () => {
    const assistant = (...content: unknown[]) =>
      ({ type: 'assistant', message: { content }, parent_tool_use_id: null }) as unknown as SDKMessage;
    const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'tool_use', id, name, input });
    const answered = (id: string, content: unknown, isError = false) =>
      ({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
        parent_tool_use_id: null,
      }) as unknown as SDKMessage;
    const { done } = runTurn(assignment(), {
      transcript: (cwd) => [
        assistant(
          { type: 'text', text: 'I will read the PRD first.' },
          use('t1', 'Skill', { skill: 'coredoc-workflows:coredoc-spec' }),
        ),
        answered('t1', 'Launching skill: coredoc-workflows:coredoc-spec'),
        assistant(use('t2', 'Read', { file_path: `${cwd}/PRD.md` })),
        assistant(use('t3', 'Bash', { command: 'pnpm --filter orders test\n  --reporter dot' })),
        // Results can arrive out of order; each pairs with its own call.
        answered('t3', 'FAIL orders.test.ts\nExpected 1, received 2\nusing cdt_turn_token', true),
        answered('t2', [{ type: 'text', text: '     1\t# PROJ-1\n     2\t\n     3\tCustomers need order exports.' }]),
        assistant(use('t4', 'mcp__coredoc__search_symbols', { query: 'order export', limit: 5 })),
        answered('t4', [{ type: 'text', text: '6 symbols\nOrderExporter …' }]),
        assistant(
          use('t5', 'mcp__agent_run__submit_result', {
            summary: 'Added CSV exports.',
            repositories: [{ key: 'orders-api', summary: 'New export endpoint' }],
            notBuiltOrTested: [{ key: 'billing', reason: 'Needs Docker' }],
          }),
        ),
        answered('t5', 'Your result is recorded and your turn is over.'),
        // The session stopped before this call returned.
        assistant(use('t6', 'Edit', { file_path: `${cwd}/src/export.ts`, old_string: 'a', new_string: 'b' })),
        assistant(use('t7', 'Agent', { subagent_type: 'reviewer', description: 'Review the diff', prompt: '…' })),
      ],
    });

    await expect(done).resolves.toBe('completed');
    const activity = api.events.filter((event) => ['message', 'skill', 'tool', 'result'].includes(event.type));
    expect(activity).toEqual([
      { type: 'message', text: 'I will read the PRD first.' },
      { type: 'skill', name: 'coredoc-workflows:coredoc-spec' },
      {
        type: 'tool',
        name: 'Bash',
        target: 'pnpm --filter orders test',
        summary: 'FAIL orders.test.ts',
        isError: true,
        // The turn's MCP token is one of the credentials the runner masks.
        errorOutput: 'FAIL orders.test.ts\nExpected 1, received 2\nusing [REDACTED]',
      },
      { type: 'tool', name: 'Read', target: 'PRD.md', summary: '3 lines', isError: false },
      {
        type: 'tool',
        name: 'search_symbols',
        server: 'coredoc',
        target: 'order export 5',
        summary: '6 symbols',
        isError: false,
      },
      {
        type: 'tool',
        name: 'submit_result',
        server: 'agent_run',
        target: 'Added CSV exports.',
        summary: 'Your result is recorded and your turn is over.',
        isError: false,
      },
      {
        type: 'result',
        summary: 'Added CSV exports.',
        points: ['orders-api: New export endpoint', 'billing: not built or tested here (Needs Docker)'],
      },
      { type: 'tool', name: 'Edit', target: 'src/export.ts', summary: 'no result', isError: false },
      // A subagent call names which subagent it went to.
      { type: 'tool', name: 'Agent', target: 'reviewer: Review the diff', summary: 'no result', isError: false },
    ]);
    // Agent text is reported as `message` events, not raw lines.
    expect(api.events.filter((event) => event.type === 'raw')).toEqual([{ type: 'raw', text: '[init] model=default' }]);
  });

  it('reports the intent items an intent read returned and an intent proposal created', async () => {
    const assistant = (...content: unknown[]) =>
      ({ type: 'assistant', message: { content }, parent_tool_use_id: null }) as unknown as SDKMessage;
    const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'tool_use', id, name, input });
    const answered = (id: string, answer: unknown, isError = false) =>
      ({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: id,
              content: [{ type: 'text', text: typeof answer === 'string' ? answer : JSON.stringify(answer) }],
              is_error: isError,
            },
          ],
        },
        parent_tool_use_id: null,
      }) as unknown as SDKMessage;
    const { done } = runTurn(assignment(), {
      transcript: () => [
        assistant(use('t1', 'mcp__coredoc__get_intent_context', { task: 'exports' })),
        answered('t1', { matches: [{ id: 'export-format' }, { id: 'export-limit' }, { id: 'export-format' }] }),
        assistant(use('t2', 'mcp__coredoc__get_intent_context', { mode: 'list' })),
        answered('t2', { entries: [{ id: 'csv-default' }] }),
        assistant(use('t3', 'mcp__coredoc__intent_propose', { idempotencyKey: 'k1' })),
        answered('t3', { items: [{ itemId: 'csv-opt-in', outcome: 'created' }], hints: [] }),
        // A state answer, a text answer and a failed call carry no ids.
        assistant(use('t4', 'mcp__coredoc__get_intent_context', { task: 'other' })),
        answered('t4', { status: 'not_configured' }),
        assistant(use('t5', 'mcp__coredoc__get_intent_context', { task: 'text' })),
        answered('t5', '# Intent\nexport-format'),
        assistant(use('t6', 'mcp__coredoc__intent_propose', { idempotencyKey: 'k2' })),
        answered('t6', { items: [{ itemId: 'refused' }] }, true),
      ],
    });

    await expect(done).resolves.toBe('completed');
    const tools = api.events.filter((event) => event.type === 'tool') as Array<Record<string, unknown>>;
    expect(tools.map((event) => event.intentIds)).toEqual([
      ['export-format', 'export-limit'],
      ['csv-default'],
      ['csv-opt-in'],
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('a scope turn that reaches the SDK turn cap without a proposal reports a checkpoint, not an outcome-less end', async () => {
    const { done } = runTurn(assignment(), { result: { subtype: 'error_max_turns', is_error: true } as never });
    await expect(done).resolves.toBe('completed');
    expect(api.uploads).toBe(1);
    expect(api.completions[0]!.body.outcome).toEqual({ kind: 'checkpoint' });
  });

  it('a scope turn that proposed before the SDK turn cap ends with its proposal', async () => {
    const { done } = runTurn(assignment(), {
      propose: [proposal],
      result: { subtype: 'error_max_turns', is_error: true } as never,
    });
    await expect(done).resolves.toBe('completed');
    expect(api.completions[0]!.body.outcome).toEqual({ kind: 'ended' });
  });

  it('an archive over the cap fails the run with archive_too_large instead of uploading', async () => {
    const turn = assignment();
    api.queue.push(turn);
    const client = new RunnerApiClient({ baseUrl: api.baseUrl, workspaceId: WORKSPACE, token: TOKEN });
    const runner = new Runner({
      api: client,
      versions: VERSIONS,
      heartbeatIntervalMs: 60_000,
      executor: new ClaudeExecutor({
        query: fakeQuery({ propose: [proposal] }, []),
        api: client,
        scratchRoot: scratch,
        manifest: resolveManifest(undefined, PLUGIN),
        scannerPluginPath: PLUGIN,
        modelApiKey: 'sk-ant-test',
        hostEnv: {},
        maxArchiveBytes: 10,
      }),
    });
    await expect(runner.runOnce()).resolves.toBe('completed');
    expect(api.uploads).toBe(0);
    expect(api.completions[0]!.body.outcome).toMatchObject({ kind: 'failed', code: RunFailureCode.ArchiveTooLarge });
  });

  // The cleanup reads /proc and does nothing where there is none.
  it.skipIf(process.platform !== 'linux')(
    'a process the session detached is ended with the turn, also when the session failed',
    async () => {
      let pid = 0;
      const { done } = runTurn(
        assignment(),
        {},
        {
          query: ({ options }) =>
            // biome-ignore lint/correctness/useYield: the session fails before its first message
            (async function* () {
              pid = Number(
                execFileSync('/bin/sh', ['-c', 'sleep 300 >/dev/null 2>&1 & echo $!'], {
                  env: options.env,
                  encoding: 'utf8',
                }),
              );
              throw new Error('the session crashed');
            })() as ReturnType<QueryFn>,
        },
      );
      await expect(done).resolves.toBe('completed');
      expect(api.completions[0]!.body.outcome).toMatchObject({ kind: 'failed', code: RunFailureCode.AgentError });
      expect(pid).toBeGreaterThan(1);
      // A killed process stays listed, as `Z`, until its parent collects it.
      const stat = `/proc/${pid}/stat`;
      expect(existsSync(stat) && !readFileSync(stat, 'utf8').includes(') Z ')).toBe(false);
    },
  );

  it('refuses a restored archive that escapes the state directory, without starting a session', async () => {
    const { gzipSync } = await import('node:zlib');
    const header = Buffer.alloc(512, 0);
    header.write('../../escape.txt', 0);
    header.write('0000644\0', 100);
    header.write('00000000001\0', 124);
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    api.archive = gzipSync(Buffer.concat([header, Buffer.from('x'), Buffer.alloc(511), Buffer.alloc(1024)]));

    const { done, seen } = runTurn(assignment({ hasStateArchive: true }), {});
    await expect(done).rejects.toThrow(/outside the state directory/);
    expect(seen).toEqual([]);
    expect(api.completions).toEqual([]);
    expect(await readdir(scratch)).toEqual([]);
  });
});
