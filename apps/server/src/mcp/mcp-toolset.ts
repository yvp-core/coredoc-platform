/**
 * `?toolset=intent` on an MCP connection URL limits that connection to the
 * intent tools, so an agent that only works with product intent does not carry
 * every graph tool description in its context.
 *
 * MCP-Nest's only per-request tool filter is the per-tool `@ToolGuards`, and a
 * failing guard answers `tools/call` with a generic "access denied". The filter
 * therefore wraps the two tool handlers on the MCP server MCP-Nest creates per
 * connection (its `serverMutator` hook): `tools/list` drops tools outside the
 * toolset after MCP-Nest's guards ran, and `tools/call` refuses them, naming
 * the toolset, before MCP-Nest's guards run. The tool guards (is intent on for
 * this actor) apply exactly as without a toolset.
 *
 * McpRewriteMiddleware parses the parameter and runs the rest of the request
 * inside {@link mcpToolsetContext}; the hook reads it when the server is
 * created: once per POST for stateless Streamable HTTP, and once per stream for
 * SSE, so every message of an SSE session keeps the toolset of its stream URL.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { McpOptions } from '@rekog/mcp-nest';

export enum McpToolset {
  Intent = 'intent',
  AgentJira = 'agent-jira',
  AgentGoogle = 'agent-google',
  AgentRuns = 'agent-runs',
}

export const TOOLSET_QUERY_PARAM = 'toolset';

export const TOOLSET_TOOLS: Readonly<Record<McpToolset, ReadonlySet<string>>> = {
  [McpToolset.Intent]: new Set([
    'get_intent_context',
    'intent_read',
    'intent_propose',
    'intent_review',
    'intent_tree',
    'intent_anchor',
    'intent_handoff',
    'intent_release',
    'intent_source_update',
    'submit_session_feedback',
  ]),
  [McpToolset.AgentJira]: new Set([
    'jira_get_issue',
    'jira_search',
    'jira_update_issue',
    'jira_create_child_issue',
    'jira_create_issue',
  ]),
  [McpToolset.AgentGoogle]: new Set([
    'read_doc',
    'update_doc',
    'search_files',
    'get_file_metadata',
    'read_file_content',
    'create_file',
    'store_file',
    'trash_file',
    'get_spreadsheet',
    'get_values',
    'append_values',
    'update_values',
  ]),
  [McpToolset.AgentRuns]: new Set([
    'agent_run_list',
    'agent_run_get',
    'agent_run_events',
    'agent_run_transcript',
    'agent_run_answer',
    'agent_run_answer_one',
    'agent_run_request_changes',
    'agent_run_accept',
    'agent_run_revise',
    'agent_run_continue',
    'agent_run_cancel',
    'agent_run_workflows',
    'agent_run_start',
  ]),
};

/** Toolsets whose tools are served only with the toolset selected, never in the every-tool default. */
const EXCLUSIVE_TOOLSETS: readonly McpToolset[] = [McpToolset.AgentJira, McpToolset.AgentGoogle, McpToolset.AgentRuns];

const TOOLSET_ONLY_TOOLS: ReadonlyMap<string, McpToolset> = new Map(
  EXCLUSIVE_TOOLSETS.flatMap((toolset) => [...TOOLSET_TOOLS[toolset]].map((name) => [name, toolset] as const)),
);

const VALID_TOOLSETS: readonly string[] = Object.values(McpToolset);

export type ToolsetParam = { ok: true; toolset: McpToolset | undefined } | { ok: false; error: string };

/** Reads the toolset from a request URL. Absent means every tool; anything but one valid value is an error. */
export function parseToolsetParam(url: string): ToolsetParam {
  const queryStart = url.indexOf('?');
  const values = queryStart === -1 ? [] : new URLSearchParams(url.slice(queryStart + 1)).getAll(TOOLSET_QUERY_PARAM);
  if (values.length === 0) return { ok: true, toolset: undefined };
  const [value] = values;
  if (values.length === 1 && VALID_TOOLSETS.includes(value!)) return { ok: true, toolset: value as McpToolset };
  return {
    ok: false,
    error:
      `Unknown ${TOOLSET_QUERY_PARAM} '${values.join(',')}'. Valid values: ${VALID_TOOLSETS.join(', ')}. ` +
      `Omit the ${TOOLSET_QUERY_PARAM} parameter to get every tool.`,
  };
}

export const mcpToolsetContext = new AsyncLocalStorage<McpToolset>();

type ServerMutator = NonNullable<McpOptions['serverMutator']>;

export const restrictToToolset: ServerMutator = (server) => {
  const toolset = mcpToolsetContext.getStore();
  const allowed = (name: string) =>
    toolset === undefined ? !TOOLSET_ONLY_TOOLS.has(name) : TOOLSET_TOOLS[toolset].has(name);

  const protocol = server.server;
  const register = protocol.setRequestHandler.bind(protocol);
  protocol.setRequestHandler = (schema, handler) => {
    // The schema objects come from MCP-Nest's CommonJS copy of the SDK, so they
    // are matched by their method literal, not by identity with our imports.
    const method = (schema as { shape?: { method?: { value?: unknown } } }).shape?.method?.value;
    if (method === 'tools/list') {
      return register(schema, async (request, extra) => {
        const result = (await handler(request, extra)) as { tools: Array<{ name: string }> };
        return { ...result, tools: result.tools.filter((tool) => allowed(tool.name)) };
      });
    }
    if (method === 'tools/call') {
      return register(schema, (request, extra) => {
        const { name } = (request as { params: { name: string } }).params;
        if (!allowed(name)) {
          const only = TOOLSET_ONLY_TOOLS.get(name);
          throw new McpError(
            ErrorCode.InvalidRequest,
            only
              ? `Tool '${name}' is only available with ?${TOOLSET_QUERY_PARAM}=${only}.`
              : `Tool '${name}' is not in the '${toolset}' toolset this connection selected with ` +
                  `?${TOOLSET_QUERY_PARAM}=${toolset}. Reconnect without the ${TOOLSET_QUERY_PARAM} parameter to use it.`,
          );
        }
        return handler(request, extra);
      });
    }
    return register(schema, handler);
  };
  return server;
};
