#!/usr/bin/env node
/**
 * Local testing only: one turn of a case file, with no Coredoc server.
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
 * Each repository is a local copy, at the commit the case names or the default branch's head: the
 * session reads no other branch, and a phase that writes pushes its run branch to the copy, never
 * to GitHub. The output holds that branch as a patch.
 *
 * Questions get the answer a run under automatic answers gets. Nothing a server checks is checked
 * here: a proposal the stand-in keeps is not one a server would accept.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type AssignedRepository, QuestionsPolicy, workflowShape } from '@coredoc/core/agent-runner';
import { z } from 'zod';
import { assignment, FakeCoredocApi, TOKEN, WORKSPACE } from './fake-coredoc-api.test-support.js';
import { Git, gitEnvironment } from './git/git.js';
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
  /**
   * GitHub repositories as `owner/name`, or `owner/name@<commit>` to read it as it was at that
   * commit, named in full: a remote gives out no abbreviated one. Each repository once. A scope phase may read them; a later phase works in all of them.
   */
  repositories: z
    .array(z.string().regex(/^[^/\s@]+\/[^/\s@]+(@[0-9a-f]{40})?$/))
    .refine((entries) => new Set(entries.map((entry) => entry.split('@')[0])).size === entries.length, {
      error: 'a repository is named twice',
    })
    .default([]),
  seeds: z.array(z.string()).optional(),
  /** A phase of the workflow by id; its first when absent. A later phase needs `acceptedSpec`. */
  phase: z.string().optional(),
  /** The scope the earlier phase's reviewer accepted, in Markdown. */
  acceptedSpec: z.string().optional(),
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

const phaseIndex = evalCase.phase ? workflow.phases.findIndex((candidate) => candidate.id === evalCase.phase) : 0;
if (phaseIndex < 0 || (phaseIndex > 0 && !evalCase.acceptedSpec)) {
  console.error(
    phaseIndex < 0
      ? `eval: no phase ${evalCase.phase}; the workflow has ${workflow.phases.map((p) => p.id).join(', ')}`
      : `eval: the phase ${evalCase.phase} works from an accepted scope; give the case an acceptedSpec`,
  );
  process.exit(2);
}

// The eval's own directory: the runner wipes its scratch root between turns, and the root may hold
// what another runner or the image left there, some of it not this user's to remove.
const scratchParent = process.env.COREDOC_RUNNER_SCRATCH?.trim() || '/scratch';
mkdirSync(scratchParent, { recursive: true });
// Nothing the session can read names an eval: a session that knows it is graded works differently.
const evalRoot = mkdtempSync(join(scratchParent, 'w-'));
const scratchRoot = join(evalRoot, 'scratch');
mkdirSync(scratchRoot);

const botToken = process.env.COREDOC_GITHUB_TOKEN?.trim() || null;
const git = new Git(gitEnvironment({ hostEnv: process.env, home: evalRoot }), botToken);
/** A bare copy with one branch, the default one, at the named commit or at its head. */
async function localCopy(entry: string, index: number): Promise<AssignedRepository & { base: string }> {
  const [key, commit] = entry.split('@') as [string, string | undefined];
  const [owner, name] = key.split('/') as [string, string];
  const url = `https://github.com/${key}.git`;
  const dir = join(evalRoot, 'repositories', String(index), `${name}.git`);
  mkdirSync(dir, { recursive: true });
  const head = await git.run(['ls-remote', '--symref', url, 'HEAD'], { cwd: evalRoot, authUrl: url });
  const branch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(head.stdout)?.[1];
  if (!branch) throw new Error(`eval: ${key} names no default branch`);
  await git.run(['init', '--quiet', '--bare', `--initial-branch=${branch}`, dir], { cwd: evalRoot });
  await git.run(['fetch', '--quiet', '--no-tags', url, commit ?? `refs/heads/${branch}`], { cwd: dir, authUrl: url });
  const base = await git.output(['rev-parse', 'FETCH_HEAD^{commit}'], dir);
  await git.run(['update-ref', `refs/heads/${branch}`, base], { cwd: dir });
  return {
    key,
    reason: 'Named in the accepted scope.',
    mergeOrder: index,
    cloneUrl: dir,
    github: { apiBaseUrl: 'https://api.github.com', owner, name },
    branchCreated: false,
    baseBranch: null,
    withheldPaths: [],
    base,
  };
}
const repositories = await Promise.all(evalCase.repositories.map(localCopy)).catch((error: unknown) => {
  // Before the exit handler below exists: it reads the copies, so it cannot be the one to remove them.
  rmSync(evalRoot, { recursive: true, force: true });
  console.error(`eval: could not copy the repositories: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
const keys = repositories.map((repository) => repository.key);

const server = new FakeCoredocApi();
server.questionState = 'auto_answered';
await server.listen();
const first = assignment();
const runBranch = `coredoc/${evalCase.issueKey ?? first.run.id.slice(0, 8)}`;
/** What the turn pushed to the copy, against the commit it started from; null when it pushed nothing. */
function pushedPatch(repository: { cloneUrl: string; base: string }): string | null {
  const diff = spawnSync('git', ['diff', '--binary', repository.base, `refs/heads/${runBranch}`], {
    cwd: repository.cloneUrl,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return diff.status === 0 ? diff.stdout : null;
}
server.queue.push(
  assignment({
    turn: { ...first.turn, kind: workflow.phases[phaseIndex]!.id, ordinal: phaseIndex + 1 },
    run: {
      ...first.run,
      issueKey: evalCase.issueKey,
      input: evalCase.input,
      notes: evalCase.notes,
      // What the stand-in does with a question, so the prompt says the same.
      questionsPolicy: QuestionsPolicy.Assume,
      seeds: evalCase.seeds ?? keys,
      branch: runBranch,
    },
    workflow: workflowShape(workflow),
    prd: evalCase.prd === null ? null : { markdown: evalCase.prd },
    acceptedSpec: evalCase.acceptedSpec
      ? {
          version: 1,
          title: null,
          markdown: evalCase.acceptedSpec,
          acceptedBy: null,
          acceptedAt: new Date().toISOString(),
          digest: createHash('sha256').update(evalCase.acceptedSpec).digest('hex'),
        }
      : null,
    // The first phase reads repositories as it finds a need; a later one works in all of them.
    repositories: phaseIndex > 0 ? repositories.map(({ base: _base, ...repository }) => repository) : [],
    branchScan: {
      epicKey: null,
      repositories: repositories.map(({ key, cloneUrl }) => ({ key, cloneUrl })),
      maxReads: 20,
      siblings: [],
    },
    // The stand-in serves no MCP: the session's `coredoc` server is the development one, or none.
    mcp: null,
  }),
);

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
        phase: workflow.phases[phaseIndex]!.id,
        completion: server.completions[0]?.body ?? null,
        repositories: repositories.map((repository) => ({
          key: repository.key,
          base: repository.base,
          patch: pushedPatch(repository),
        })),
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
  rmSync(evalRoot, { recursive: true, force: true });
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
