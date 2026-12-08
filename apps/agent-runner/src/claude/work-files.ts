/**
 * What a session wrote in its working directory travels inside the state archive, as copies under the
 * state directory. Never carried: a git checkout, `node_modules`, anything that is not a regular file
 * or a directory, and the root entries the runner names.
 */
import { type Dirent, existsSync } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MAX_WORK_FILE_BYTES, MAX_WORK_FILES, MAX_WORK_FILES_TOTAL_BYTES } from '@coredoc/core/agent-runner';

const STAGED_DIR = 'work-files';
const REPORT_FILE = 'work-files.json';
const MAX_REPORTED = 50;

export interface WorkFile {
  /** Relative to the working directory. */
  path: string;
  size: number;
}

export interface WorkFilesReport {
  kept: number;
  /** The largest of them; `leftOutCount` counts them all. */
  leftOut: WorkFile[];
  leftOutCount: number;
}

// ponytail: lists every file before choosing, so a directory of millions of small files costs a full walk;
// stop at a file count if a turn's end ever waits on it.
async function listWorkFiles(
  dir: string,
  prefix: string,
  skipAtRoot: string[],
  found: WorkFile[],
  log: (message: string) => void,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    log(`work files: ${prefix || '.'} could not be listed and is not carried: ${String(error)}`);
    return;
  }
  // A checkout is skipped whole: git has it.
  if (prefix && entries.some((entry) => entry.name === '.git')) return;
  for (const entry of entries) {
    if (!prefix && skipAtRoot.includes(entry.name)) continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git') {
        await listWorkFiles(join(dir, entry.name), path, skipAtRoot, found, log);
      }
    } else if (entry.isFile()) {
      found.push({ path, size: (await lstat(join(dir, entry.name))).size });
    }
  }
}

/**
 * Copies what fits the budget under the state directory and records the rest; answers with how many files
 * it copied. With `carry` false every file is recorded as left out. A file that cannot be read is logged
 * and left out: these files never fail a turn.
 */
export async function stageWorkFiles(
  work: string,
  state: string,
  skipAtRoot: string[],
  log: (message: string) => void,
  carry = true,
): Promise<number> {
  const staged = join(state, STAGED_DIR);
  await rm(staged, { recursive: true, force: true });
  await rm(join(state, REPORT_FILE), { force: true });
  const found: WorkFile[] = [];
  const leftOut: WorkFile[] = [];
  let kept = 0;
  await listWorkFiles(work, '', skipAtRoot, found, log);
  // Smallest first, so what is left out is the largest.
  found.sort((a, b) => a.size - b.size);
  let bytes = 0;
  for (const file of found) {
    const fits =
      carry &&
      file.size <= MAX_WORK_FILE_BYTES &&
      kept < MAX_WORK_FILES &&
      bytes + file.size <= MAX_WORK_FILES_TOTAL_BYTES;
    if (!fits) {
      leftOut.push(file);
      continue;
    }
    try {
      await mkdir(dirname(join(staged, file.path)), { recursive: true });
      await copyFile(join(work, file.path), join(staged, file.path));
    } catch (error) {
      log(`work files: ${file.path} could not be copied and is not carried: ${String(error)}`);
      leftOut.push(file);
      continue;
    }
    kept += 1;
    bytes += file.size;
  }
  if (kept > 0 || leftOut.length > 0) {
    const report: WorkFilesReport = {
      kept,
      leftOut: leftOut.reverse().slice(0, MAX_REPORTED),
      leftOutCount: leftOut.length,
    };
    await writeFile(join(state, REPORT_FILE), JSON.stringify(report));
  }
  return kept;
}

/** Puts the carried files back at their paths. Null for an archive without any, such as an older runner's. */
export async function restoreWorkFiles(state: string, work: string): Promise<WorkFilesReport | null> {
  const staged = join(state, STAGED_DIR);
  if (existsSync(staged)) {
    await cp(staged, work, { recursive: true });
    await rm(staged, { recursive: true, force: true });
  }
  try {
    const report = JSON.parse(await readFile(join(state, REPORT_FILE), 'utf8')) as WorkFilesReport;
    const leftOut = (Array.isArray(report.leftOut) ? report.leftOut : []).filter(
      (file) => typeof file?.path === 'string' && typeof file.size === 'number',
    );
    return {
      kept: Number(report.kept) || 0,
      leftOut,
      leftOutCount: Math.max(Number(report.leftOutCount) || 0, leftOut.length),
    };
  } catch {
    return null;
  }
}
