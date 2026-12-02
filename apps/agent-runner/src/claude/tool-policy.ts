/** Hygiene and plugin-contract fallbacks, not containment: the pod is the boundary. */
import { OPT_IN_TOOLS } from '@coredoc/core/agent-runner';

export type ToolVerdict = { decision: 'allow' } | { decision: 'deny'; reason: string };

/** Refused in every workflow: each would take the session out of the turn the runner owns. */
const ALWAYS_DENIED = [
  'EnterWorktree',
  'ExitWorktree',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'RemoteTrigger',
];

/** What a workflow's sessions are refused: the web tools too, unless its manifest names them in `allowTools`. */
export function deniedTools(allowTools: readonly string[]): ReadonlySet<string> {
  return new Set([...ALWAYS_DENIED, ...OPT_IN_TOOLS.filter((tool) => !allowTools.includes(tool))]);
}

/** The runner owns git delivery until the plugin's hosted mode leaves it to the host; git reads pass. */
const GIT_WRITE =
  /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push|pull|fetch|merge|rebase|checkout|switch|reset|restore|tag|am|cherry-pick|revert|stash|clone|worktree|remote|branch\s+-[dDmMcC])\b/;
const GH_WRITE = /\bgh\s+(?:pr|repo|release|api)\b/;

const RUNNER_OWNS_GIT =
  'The runner commits, pushes and opens pull requests after your turn; do not run git writes, network git or gh. Leave your changes in the work tree.';

/**
 * `mcpTools` is the phase's allow-list per workflow server: a phase that ends with a proposal reads
 * text people wrote, and must not write through a server before a person accepted anything. It refuses
 * tool calls only; a stdio server's credentials still sit in the pod beside the agent.
 */
export function evaluateToolUse(
  toolName: string,
  input: Record<string, unknown>,
  denied: ReadonlySet<string>,
  mcpTools: Record<string, string[]> = {},
): ToolVerdict {
  if (denied.has(toolName)) {
    return { decision: 'deny', reason: `${toolName} is not available in this workflow's runs.` };
  }
  for (const [server, allowed] of Object.entries(mcpTools)) {
    const prefix = `mcp__${server}__`;
    if (toolName.startsWith(prefix) && !allowed.includes(toolName.slice(prefix.length))) {
      return {
        decision: 'deny',
        reason: `${toolName} is not available in this phase of the run. Do not try another way to do the same; report what you could not do.`,
      };
    }
  }
  if (toolName === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : '';
    if (GIT_WRITE.test(command) || GH_WRITE.test(command)) return { decision: 'deny', reason: RUNNER_OWNS_GIT };
  }
  return { decision: 'allow' };
}
