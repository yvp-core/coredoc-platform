import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { TurnAssignment } from '@coredoc/core/agent-runner';
import type { Git } from './git.js';
import { assertBranchName, cloneDirName } from './turn-git.js';

type BranchScan = NonNullable<TurnAssignment['branchScan']>;

/**
 * `read_repo`, in scope and implement turns: a shallow, single-branch clone of an eligible repository
 * under `<workDir>/read`. Nothing in it is pushed. Throws with the reason the agent sees.
 */
export interface RepositoryRead {
  path: string;
  /** Further repositories this turn may still read. */
  readsLeft: number;
}

export function repositoryReader(git: Git, scan: BranchScan, workDir: string) {
  // A key counts toward the cap once its read starts, so parallel calls cannot pass it or share a directory.
  const reserved = new Set<string>();
  const inFlight = new Set<string>();

  return async (key: string, branch?: string): Promise<RepositoryRead> => {
    const repository = scan.repositories.find((candidate) => candidate.key === key);
    if (!repository) throw new Error(`${key} is not a repository this run may read.`);
    if (inFlight.has(key)) throw new Error(`${key} is being read already; wait for that read.`);
    if (!reserved.has(key) && reserved.size >= scan.maxReads) {
      throw new Error(
        `This turn reads at most ${scan.maxReads} repositories and has read ${[...reserved].sort().join(', ')}. Reading one of those again, at any branch, is not counted.`,
      );
    }
    const isNew = !reserved.has(key);
    reserved.add(key);
    inFlight.add(key);
    try {
      if (branch) await assertBranchName(git, branch, key);
      // The hash keeps keys apart that map to the same directory name, such as `team/api` and `team_api`.
      const dir = join(
        workDir,
        'read',
        `${cloneDirName(key)}-${createHash('sha256').update(key).digest('hex').slice(0, 8)}`,
      );
      await rm(dir, { recursive: true, force: true });
      const cloned = await git.run(
        [
          'clone',
          '--depth',
          '1',
          '--single-branch',
          '--no-recurse-submodules',
          '--quiet',
          ...(branch ? ['--branch', branch] : []),
          '--',
          repository.cloneUrl,
          dir,
        ],
        { cwd: workDir, authUrl: repository.cloneUrl, allowFailure: true },
      );
      if (cloned.code !== 0) {
        throw new Error(
          `Could not read ${key}${branch ? ` at ${branch}` : ''}: ${cloned.stderr.trim().split('\n').at(-1)}${
            /Remote branch .* not found/.test(cloned.stderr) ? `. ${LIST_BRANCHES_HINT}` : ''
          }`,
        );
      }
      return { path: dir, readsLeft: scan.maxReads - reserved.size };
    } catch (error) {
      // A failed first read does not use up the cap.
      if (isNew) reserved.delete(key);
      throw error;
    } finally {
      inFlight.delete(key);
    }
  };
}

const LIST_BRANCHES_HINT = 'list_branches names the branches this repository has.';
const LIST_TIMEOUT_MS = 20_000;
const MAX_LISTED_BRANCHES = 200;

/** `list_branches`: one `ls-remote`, no clone, so it is not counted as a read. Throws with the reason the agent sees. */
export function branchLister(git: Git, scan: BranchScan, workDir: string) {
  return async (key: string, contains?: string): Promise<string> => {
    const repository = scan.repositories.find((candidate) => candidate.key === key);
    if (!repository) throw new Error(`${key} is not a repository this run may read.`);
    const answer = await git.run(['ls-remote', '--symref', '--', repository.cloneUrl, 'HEAD', 'refs/heads/*'], {
      cwd: workDir,
      authUrl: repository.cloneUrl,
      allowFailure: true,
      timeoutMs: LIST_TIMEOUT_MS,
    });
    if (answer.code !== 0) {
      throw new Error(`Could not list the branches of ${key}: ${answer.stderr.trim().split('\n').at(-1)}`);
    }
    const defaultBranch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(answer.stdout)?.[1] ?? 'unknown';
    const needle = contains?.toLowerCase();
    const branches = [...answer.stdout.matchAll(/^[0-9a-f]+\trefs\/heads\/(\S+)$/gm)]
      .map((match) => match[1]!)
      .filter((name) => !needle || name.toLowerCase().includes(needle))
      .sort();
    const shown = branches.slice(0, MAX_LISTED_BRANCHES);
    return [
      `${key}: default branch ${defaultBranch}; ${branches.length} ${needle ? `branches contain "${contains}"` : 'branches'}${
        branches.length > shown.length ? `, the first ${shown.length} listed: narrow with contains` : ''
      }.`,
      ...shown.map((name) => `- ${name}`),
    ].join('\n');
  };
}
