#!/usr/bin/env node
/**
 * Local testing only: one scope turn of a case file, with no Coredoc server.
 *
 *   node dist/eval.js <case.json> [<output.json>]
 *
 * A stand-in server in this process hands the runner the turn the case describes and keeps what
 * the runner sends back: the proposal, the questions, the events and the spend. Everything else
 * is the runner as deployed, from the same environment: the manifest and its plugins, the model
 * key, the bot's GitHub token, the manifest's MCP servers. The graph and intent come from the
 * deployment named by COREDOC_RUNNER_DEV_MCP_URL and COREDOC_RUNNER_DEV_MCP_TOKEN; without them
 * the session has no `coredoc` server.
 *
 * Questions get the answer a run under automatic answers gets. Nothing a server checks is checked
 * here: a proposal the stand-in keeps is not one a server would accept.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { QuestionsPolicy, workflowShape } from '@coredoc/core/agent-runner';
import { z } from 'zod';
import { assignment, FakeCoredocApi, TOKEN, WORKSPACE } from './fake-coredoc-api.test-support.js';
import { loadManifest } from './manifest.js';

const CaseSchema = z.strictObject({
  /** A workflow of the manifest by id; its first when absent. */
  workflow: z.string().optional(),
  issueKey: z.string().nullable().default(null),
  /** The issue as the server would hand it over, in Markdown. */
  prd: z.string().nullable().default(null),
  /** For a workflow started from an input: its values by field name. */
  input: z.record(z.string(), z.string()).nullable().default(null),
  notes: z.string().nullable().default(null),
  /** GitHub repositories the session may read, as `owner/name`; the first ones named are the starting points. */
  repositories: z.array(z.string().regex(/^[^/\s]+\/[^/\s]+$/)).default([]),
  seeds: z.array(z.string()).optional(),
});

const [casePath, outputPath = 'eval-output.json'] = process.argv.slice(2);
if (!casePath) {
  console.error('usage: eval <case.json> [<output.json>]');
  process.exit(2);
}
const evalCase = CaseSchema.parse(JSON.parse(readFileSync(casePath, 'utf8')));

const pluginPath = process.env.COREDOC_WORKFLOWS_PLUGIN_PATH?.trim() || '/opt/coredoc-workflows';
const { manifest } = await loadManifest(process.env, pluginPath);
const workflow = evalCase.workflow
  ? manifest.workflows.find((candidate) => candidate.id === evalCase.workflow)
  : manifest.workflows[0];
if (!workflow) {
  console.error(
    `eval: no workflow ${evalCase.workflow}; the manifest has ${manifest.workflows.map((w) => w.id).join(', ')}`,
  );
  process.exit(2);
}

const server = new FakeCoredocApi();
server.questionState = 'auto_answered';
await server.listen();
const first = assignment();
server.queue.push(
  assignment({
    turn: { ...first.turn, kind: workflow.phases[0]!.id },
    run: {
      ...first.run,
      issueKey: evalCase.issueKey,
      input: evalCase.input,
      notes: evalCase.notes,
      // What the stand-in does with a question, so the prompt says the same.
      questionsPolicy: QuestionsPolicy.Assume,
      seeds: evalCase.seeds ?? evalCase.repositories,
      branch: `coredoc/eval-${first.run.id.slice(0, 8)}`,
    },
    workflow: workflowShape(workflow),
    prd: evalCase.prd === null ? null : { markdown: evalCase.prd },
    branchScan: {
      epicKey: null,
      repositories: evalCase.repositories.map((key) => ({ key, cloneUrl: `https://github.com/${key}.git` })),
      maxReads: 20,
      siblings: [],
    },
    // The stand-in serves no MCP: the session's `coredoc` server is the development one, or none.
    mcp: null,
  }),
);

// A scratch directory of its own: the runner wipes its scratch root between turns, and the root may
// hold what another runner or the image left there, some of it not this user's to remove.
const scratchParent = process.env.COREDOC_RUNNER_SCRATCH?.trim() || '/scratch';
mkdirSync(scratchParent, { recursive: true });
const scratchRoot = mkdtempSync(join(scratchParent, 'eval-'));

const startedAt = Date.now();
const output = resolve(outputPath);
process.on('exit', () => {
  writeFileSync(
    output,
    `${JSON.stringify(
      {
        case: evalCase,
        workflow: workflow.id,
        durationSeconds: Math.round((Date.now() - startedAt) / 1000),
        completion: server.completions[0]?.body ?? null,
        proposals: server.proposals,
        results: server.results,
        questions: server.questions,
        titles: server.titles,
        attachedIssues: server.attached,
        startupProblems: server.startupProblems.filter((report) => report.code),
        events: server.events,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`[eval] wrote ${output}`);
  rmSync(scratchRoot, { recursive: true, force: true });
  if (!server.completions.length) {
    console.error('[eval] the turn did not complete');
    process.exitCode = 1;
  }
});
// The runner retries a failed start-up check for ever, and waits for ever for a setting it lacks,
// without a claim; an eval has nobody to fix either meanwhile.
const SILENT_RUNNER_MS = 5 * 60_000;
setInterval(() => {
  const problem = server.startupProblems.find((report) => report.code);
  // A runner that passed the check reports nothing and claims at once, so only a claim shows it started.
  const silent = server.claims.length === 0 && Date.now() - startedAt > SILENT_RUNNER_MS;
  if (!problem && !silent) return;
  console.error(
    problem
      ? `[eval] the runner cannot start: ${problem.code}${problem.detail ? `: ${problem.detail}` : ''}`
      : '[eval] the runner claimed nothing; its log above names what it lacks',
  );
  process.exit(1);
}, 1000).unref();

Object.assign(process.env, {
  COREDOC_API_URL: server.baseUrl,
  COREDOC_WORKSPACE_ID: WORKSPACE,
  COREDOC_RUNNER_TOKEN: TOKEN,
  COREDOC_RUNNER_ONCE: '1',
  COREDOC_RUNNER_SCRATCH: scratchRoot,
});
await import('./main.js');
