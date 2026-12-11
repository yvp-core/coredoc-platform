/** Implement-turn git, run with the bot's token. Nothing is pushed while any clone's scan blocks. */
import { setTimeout as sleep } from 'node:timers/promises';
import { copyFile, lstat, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AssignedRepository,
  defaultRetryDelay,
  MAX_WORKFLOW_DIFF_BYTES,
  type RepositoryReport,
  type RetryDelay,
  RunFailureCode,
  withoutIssueKey,
} from '@coredoc/core/agent-runner';
import { GITHUB_ATTEMPTS, TurnFailure } from '../turn-failure.js';
import { type Git, GitError } from './git.js';
import { blocksPush, describeBlock, REMOTE_MOVED_REASONS, type SecretScanner } from './secret-scan.js';
import { isWritablePath, stageChanges } from './staging.js';

export interface Clone {
  repository: AssignedRepository;
  dir: string;
  /** The branch the run branch starts from and the push is scanned against: the base, else the default. */
  baseBranch: string;
  /** The run branch's head on the remote at turn start; this run's own (reserved) branch. */
  remoteRunHead: string | null;
  /** The base branch's head at clone time, when the run branch was not on the remote. A commit, not a ref the session could move. */
  baseHead: string | null;
  /** A commit of this turn is not on the remote yet: the next publish pushes it even with a clean work tree. */
  unpushed?: boolean;
  /** The clone's git config as the runner wrote it, restored before any git after the session. */
  configTemplate: string;
}

/** Repository-format settings of a fresh clone kept in the config template; everything else is dropped. */
const TEMPLATE_KEYS = new Set([
  'core.repositoryformatversion',
  'core.filemode',
  'core.bare',
  'core.logallrefupdates',
  'core.ignorecase',
  'core.precomposeunicode',
  'core.symlinks',
  'extensions.objectformat',
]);

function quoted(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The only config a clone keeps after the session: no hooks path, includes, URL rewrites, helpers or http settings. */
export function configTemplate(freshConfig: string, cloneUrl: string): string {
  const sections = new Map<string, string[]>();
  for (const line of freshConfig.split('\n')) {
    const space = line.indexOf(' ');
    const key = (space < 0 ? line : line.slice(0, space)).toLowerCase();
    const value = space < 0 ? 'true' : line.slice(space + 1);
    if (!TEMPLATE_KEYS.has(key) || !/^[A-Za-z0-9._-]+$/.test(value)) continue;
    const [section, name] = key.split('.') as [string, string];
    sections.set(section, [...(sections.get(section) ?? []), `\t${name} = ${value}`]);
  }
  return [
    ...[...sections].flatMap(([section, lines]) => [`[${section}]`, ...lines]),
    '[remote "origin"]',
    `\turl = ${quoted(cloneUrl)}`,
    '\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '',
  ].join('\n');
}

export type PublishOutcome =
  | { kind: 'published'; reports: RepositoryReport[] }
  | { kind: 'blocked'; findings: string[]; reports: RepositoryReport[] }
  /** A push failed; the reports keep the heads that earlier pushes already put on the remote. */
  | { kind: 'failed'; failure: TurnFailure; reports: RepositoryReport[] };

export interface TurnGitOptions {
  git: Git;
  scanner: SecretScanner;
  issueKey: string;
  branch: string;
  /** The run's count of agent turns; a retried attempt keeps it. */
  turnNumber: number;
  tmp: string;
  reserveBranch: (repository: string) => Promise<void>;
  /** True once the server said stop or the lease was lost: nothing more is pushed. */
  stopped: () => boolean;
  /** The workflow's `writePaths`: nothing outside them is pushed. */
  writePaths?: string[];
  retryDelay?: RetryDelay;
}

export function cloneDirName(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_');
}

/** The server takes at most this many withheld paths of a repository. */
const MAX_WITHHELD_PATHS = 500;
/** Paths outside the write paths named in one finding. */
const MAX_FINDING_PATHS = 20;

export class TurnGit {
  private readonly retryDelay: RetryDelay;
  /** What earlier publishes of this turn (a mid-turn save) pushed, so the turn's last report still names it. */
  private readonly pushedBinaryPaths = new Map<string, string[]>();

  constructor(private readonly options: TurnGitOptions) {
    this.retryDelay = options.retryDelay ?? defaultRetryDelay;
  }

  /** A run branch on the remote that this run did not create fails with `branch_exists`. */
  async prepare(repositories: AssignedRepository[], workDir: string): Promise<Clone[]> {
    const { git, branch } = this.options;
    const clones: Clone[] = [];
    for (const repository of [...repositories].sort((a, b) => a.mergeOrder - b.mergeOrder)) {
      const dir = join(workDir, cloneDirName(repository.key));
      await this.network(`clone ${repository.key}`, async () => {
        await rm(dir, { recursive: true, force: true });
        await git.run(['clone', '--no-recurse-submodules', '--quiet', '--', repository.cloneUrl, dir], {
          cwd: workDir,
          authUrl: repository.cloneUrl,
        });
      });
      const originHead = await git.output(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], dir);
      const baseBranch = repository.baseBranch ?? originHead.replace(/^origin\//, '');
      await assertBranchName(git, baseBranch, repository.key);
      const remoteRunHead =
        (
          await git.run(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`], {
            cwd: dir,
            allowFailure: true,
          })
        ).stdout.trim() || null;
      if (remoteRunHead && !repository.branchCreated) {
        throw new TurnFailure(
          RunFailureCode.BranchExists,
          `The branch ${branch} already exists in ${repository.key}, and this run did not create it.`,
        );
      }
      let baseHead: string | null = null;
      if (!remoteRunHead) {
        const base = await git.run(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}^{commit}`], {
          cwd: dir,
          allowFailure: true,
        });
        baseHead = base.stdout.trim() || null;
        if (!baseHead) {
          throw new TurnFailure(
            RunFailureCode.GithubError,
            `The base branch ${baseBranch} does not exist in ${repository.key}.`,
          );
        }
      }
      await git.run(
        remoteRunHead
          ? ['checkout', '--quiet', '-B', branch, `refs/remotes/origin/${branch}`]
          : ['checkout', '--quiet', '-b', branch, `refs/remotes/origin/${baseBranch}`],
        { cwd: dir },
      );
      const fresh = await git.output(['config', '--local', '--get-regexp', '^(core|extensions)\\.'], dir);
      clones.push({
        repository,
        dir,
        baseBranch,
        remoteRunHead,
        baseHead,
        configTemplate: configTemplate(fresh, repository.cloneUrl),
      });
    }
    return clones;
  }

  /**
   * Pushes only when no clone blocks. A blocked attempt leaves the work trees as the agent left them,
   * with no commit of the runner's, so the session can fix them and this can run again. With write
   * paths, a change outside them in any commit that would be pushed blocks too: staging withholds such
   * edits, so one can only come from a commit or an index entry the session made itself.
   */
  async publish(clones: Clone[], title: string | null = null): Promise<PublishOutcome> {
    const { git, scanner, writePaths } = this.options;
    const message = join(this.options.tmp, 'commit-message.txt');
    const subject = title
      ? commitSubject(this.options.issueKey, title)
      : `wip(${this.options.issueKey}): turn ${this.options.turnNumber}`;
    await writeFile(message, `${subject}\n`);
    // The session could rewrite anything under .git: restore what git reads before running any.
    for (const clone of clones) await this.restoreGitDir(clone);
    const env = git.env();
    const findings: string[] = [];
    const entries: Array<{
      clone: Clone;
      report: RepositoryReport;
      before: string;
      /** The commit that was checked, and the only one pushed: HEAD may move while a mid-turn save runs. */
      head: string;
      committed: boolean;
    }> = [];

    for (const clone of clones) {
      const { dir, repository } = clone;
      const stage = await stageChanges(git, dir, writePaths);
      const before = await git.output(['rev-parse', 'HEAD'], dir);
      const report: RepositoryReport = {
        key: repository.key,
        pushedHead: clone.remoteRunHead,
        withheldPaths: stage.withheld.slice(0, MAX_WITHHELD_PATHS),
        workflowDiff: stage.workflowPaths.length ? await this.workflowDiff(clone, stage.workflowPaths, message) : null,
        binaryPaths: [],
      };
      const entry = { clone, report, before, head: before, committed: false };
      entries.push(entry);
      if (stage.staged) {
        const staged = await scanner.commit(dir, message, env);
        report.binaryPaths.push(...staged.binaryPaths);
        if (blocksPush(staged)) {
          findings.push(...describeBlock(repository.key, staged));
          continue;
        }
        await git.run(['commit', '--quiet', '--no-verify', '--file', message], { cwd: dir });
        clone.unpushed = true;
      }
      entry.head = await git.output(['rev-parse', 'HEAD'], dir);
      if (writePaths) {
        // Also with nothing to push now: a commit left here would go out with the next one.
        const start = (clone.remoteRunHead ?? clone.baseHead)!;
        // Every commit that would go out, not the end state: a file added and removed again stays in the history.
        // Replace refs and grafts change what git shows here, not what a push sends, so neither is read.
        const env = { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null' };
        const commits = (await git.run(['rev-list', `${start}..${entry.head}`], { cwd: dir, env })).stdout.split('\n');
        const paths = new Set<string>();
        for (const commit of commits.filter(Boolean)) {
          // Only paths, NUL-separated: a name may hold any other character.
          const touched = await git.run(
            ['diff-tree', '-m', '-r', '--root', '--no-renames', '--no-commit-id', '--name-only', '-z', commit],
            { cwd: dir, env },
          );
          for (const path of touched.stdout.split('\0')) paths.add(path);
        }
        const outside = [...paths].filter((path) => path && !isWritablePath(path, writePaths)).sort();
        if (outside.length > 0) {
          const more = outside.length - MAX_FINDING_PATHS;
          const named = `${outside.slice(0, MAX_FINDING_PATHS).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
          findings.push(
            `${repository.key}: this workflow may only change ${writePaths.join(', ')}, but a commit or staged change of yours in the clone changes ${named}. Removing or restoring that in a new commit is not enough, because the commits would still be pushed: undo the commits themselves (reset to ${start.slice(0, 12)}, keeping the allowed changes in the work tree), and never commit or stage yourself.`,
          );
          continue;
        }
      }
      // Also a commit that an earlier publish of this turn made and could not push.
      if (!clone.unpushed) continue;
      entry.committed = true;
      const outbound = await scanner.push(
        dir,
        clone.baseBranch,
        this.options.branch,
        git.env(git.authEnv(repository.cloneUrl)),
      );
      if (outbound.reason && REMOTE_MOVED_REASONS.has(outbound.reason)) throw this.pushRejected(repository.key);
      report.binaryPaths.push(...outbound.binaryPaths);
      if (blocksPush(outbound)) findings.push(...describeBlock(repository.key, outbound));
    }
    for (const entry of entries) entry.report.binaryPaths = [...new Set(entry.report.binaryPaths)].sort();

    if (findings.length > 0) {
      for (const { clone, before } of entries) {
        await git.run(['reset', '--quiet', '--mixed', before], { cwd: clone.dir });
      }
      return { kind: 'blocked', findings, reports: entries.map(({ report }) => report) };
    }

    const reports = entries.map(({ report }) => report);
    for (const entry of entries) {
      if (!entry.committed || this.options.stopped()) continue;
      const { clone } = entry;
      if (!clone.repository.branchCreated) {
        await this.options.reserveBranch(clone.repository.key);
        clone.repository.branchCreated = true;
      }
      try {
        await this.push(clone, entry.head);
      } catch (error) {
        if (error instanceof TurnFailure) return { kind: 'failed', failure: error, reports };
        throw error;
      }
      clone.unpushed = false;
      entry.report.pushedHead = entry.head;
      // A later publish of this turn that finds nothing new still reports this head.
      clone.remoteRunHead = entry.report.pushedHead;
    }
    for (const report of reports) {
      const earlier = this.pushedBinaryPaths.get(report.key) ?? [];
      report.binaryPaths = [...new Set([...earlier, ...report.binaryPaths])].sort();
      this.pushedBinaryPaths.set(report.key, report.binaryPaths);
    }
    return { kind: 'published', reports };
  }

  untouchedReports(clones: Clone[]): RepositoryReport[] {
    return clones.map((clone) => ({
      key: clone.repository.key,
      pushedHead: clone.remoteRunHead,
      withheldPaths: [],
      workflowDiff: null,
      binaryPaths: this.pushedBinaryPaths.get(clone.repository.key) ?? [],
    }));
  }

  /** Undoes what the session may have planted under .git; hooks never run anyway (see Git). */
  private async restoreGitDir(clone: Clone): Promise<void> {
    const gitDir = join(clone.dir, '.git');
    const stat = await lstat(gitDir).catch(() => null);
    if (!stat?.isDirectory()) {
      throw new TurnFailure(
        RunFailureCode.AgentError,
        `The session replaced the git directory of ${clone.repository.key}, so nothing was pushed.`,
      );
    }
    await rm(join(gitDir, 'commondir'), { force: true, recursive: true });
    await rm(join(gitDir, 'config'), { force: true, recursive: true });
    await writeFile(join(gitDir, 'config'), clone.configTemplate, { flag: 'wx' });
  }

  /** Fast-forward only, to the assigned clone URL itself; a rejection means someone else pushed to the run branch. */
  private async push(clone: Clone, head: string): Promise<void> {
    const { git, branch } = this.options;
    const url = clone.repository.cloneUrl;
    await this.network(`push ${clone.repository.key}`, async () => {
      const result = await git.run(['push', '--porcelain', '--no-verify', url, `${head}:refs/heads/${branch}`], {
        cwd: clone.dir,
        authUrl: url,
        allowFailure: true,
      });
      if (result.code === 0) return;
      const output = `${result.stdout}\n${result.stderr}`;
      const refused = finalRemoteRejection(output);
      if (refused) {
        throw new TurnFailure(
          RunFailureCode.GithubError,
          `GitHub refused the push to ${branch} in ${clone.repository.key}: ${refused}`,
        );
      }
      if (/\[rejected\]|non-fast-forward|fetch first/.test(output)) throw this.pushRejected(clone.repository.key);
      throw new GitError(['push'], result);
    });
  }

  private pushRejected(repository: string): TurnFailure {
    return new TurnFailure(
      RunFailureCode.PushRejected,
      `Someone else pushed to ${this.options.branch} in ${repository} during the turn, so the turn's commit was not pushed.`,
    );
  }

  /** Staged into a scratch index so the real one is untouched. */
  private async workflowDiff(
    clone: Clone,
    paths: string[],
    message: string,
  ): Promise<NonNullable<RepositoryReport['workflowDiff']>> {
    const { git, scanner } = this.options;
    const index = join(this.options.tmp, `workflow-index-${cloneDirName(clone.repository.key)}`);
    await copyFile(join(clone.dir, '.git', 'index'), index);
    const env = { GIT_INDEX_FILE: index };
    try {
      await git.run(['add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        cwd: clone.dir,
        input: `${paths.join('\0')}\0`,
        env: { ...env, GIT_LITERAL_PATHSPECS: '1' },
      });
      const scan = await scanner.commit(clone.dir, message, git.env(env));
      if (blocksPush(scan)) {
        return { paths, diff: null, note: 'The secret scan flagged this diff, so only the paths are shown.' };
      }
      const diff = await git.output(
        ['diff', '--cached', '--no-color', '--no-ext-diff', '--', ...paths.map((path) => `:(literal)${path}`)],
        clone.dir,
        env,
      );
      if (Buffer.byteLength(diff, 'utf8') > MAX_WORKFLOW_DIFF_BYTES) {
        return { paths, diff: null, note: 'The diff is larger than 64 KiB, so only the paths are shown.' };
      }
      return { paths, diff, note: null };
    } finally {
      await rm(index, { force: true });
    }
  }

  /** Network git retries in process; a TurnFailure (a rejection) is final. */
  private async network(what: string, call: () => Promise<void>): Promise<void> {
    let last = '';
    for (let attempt = 1; attempt <= GITHUB_ATTEMPTS; attempt += 1) {
      try {
        await call();
        return;
      } catch (error) {
        if (error instanceof TurnFailure) throw error;
        last = error instanceof Error ? error.message : String(error);
        if (attempt < GITHUB_ATTEMPTS) await sleep(this.retryDelay(attempt, null));
      }
    }
    throw new TurnFailure(RunFailureCode.GithubError, `git ${what} kept failing: ${last}`);
  }
}

export function commitSubject(issueKey: string, title: string): string {
  const rest = withoutIssueKey(issueKey, title.replace(/\s+/g, ' '));
  return rest ? `${issueKey}: ${rest}` : issueKey;
}

/** Why GitHub refused the push for good; null for none, and for a GitHub 500, which is retried like a network failure. */
export function finalRemoteRejection(output: string): string | null {
  const line = /\[remote rejected\][^\n]*/.exec(output)?.[0];
  if (!line || line.includes('(Internal Server Error)')) return null;
  return line.slice(0, 300);
}

/** Agent-chosen branch names reach git only after this: never as an option, always a valid ref name. */
export async function assertBranchName(git: Git, name: string, repositoryKey: string): Promise<void> {
  const valid =
    !name.startsWith('-') &&
    (await git.run(['check-ref-format', '--branch', name], { cwd: '/', allowFailure: true })).code === 0;
  if (!valid) {
    throw new TurnFailure(RunFailureCode.GithubError, `"${name}" is not a valid branch name for ${repositoryKey}.`);
  }
}
