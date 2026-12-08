import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { workFilesNotice } from './prompts.js';
import { extractStateArchive, packStateArchive } from './state-archive.js';
import { restoreWorkFiles, stageWorkFiles } from './work-files.js';

const MIB = 1024 * 1024;

describe('work files between turns', () => {
  let root: string;
  let work: string;
  let state: string;
  let logged: string[];

  beforeEach(async () => {
    logged = [];
    root = await mkdtemp(join(tmpdir(), 'work-files-'));
    work = join(root, 'work');
    state = join(root, 'state');
    await mkdir(work);
    await mkdir(state);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function write(path: string, content = 'x', size?: number): Promise<void> {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), content);
    if (size !== undefined) await truncate(join(work, path), size);
  }

  /** The next turn: a wiped volume, the archive extracted, the files put back. */
  async function nextTurn() {
    await stageWorkFiles(work, state, ['PRD.md'], (message) => logged.push(message));
    const archive = await packStateArchive(state);
    const next = { work: join(root, 'next-work'), state: join(root, 'next-state') };
    await mkdir(next.work);
    await extractStateArchive(archive, next.state);
    return { ...next, report: await restoreWorkFiles(next.state, next.work) };
  }

  it('carries the files a session wrote, and not a checkout, node_modules, a link or a file the runner writes', async () => {
    await write('notes.md', '# Notes\n');
    await write('sources/deep/table.csv', 'a,b\n1,2\n');
    await write('sources/PRD.md', 'a file of the agent that only shares the name');
    await write('PRD.md', 'the runner writes this one again');
    await write('orders-api/.git/HEAD', 'ref: refs/heads/main');
    await write('orders-api/src/index.ts', 'export {};');
    await write('read/billing-1a2b3c4d/.git/HEAD', 'ref: refs/heads/main');
    await write('read/billing-1a2b3c4d/README.md', 'billing');
    await write('tool/node_modules/left-pad/index.js', 'module.exports = 1;');
    await write('.git/config', '[core]');
    await writeFile(join(root, 'outside.txt'), 'secret');
    await symlink(join(root, 'outside.txt'), join(work, 'leak'));

    const next = await nextTurn();

    expect(await readFile(join(next.work, 'notes.md'), 'utf8')).toBe('# Notes\n');
    expect(await readFile(join(next.work, 'sources/deep/table.csv'), 'utf8')).toBe('a,b\n1,2\n');
    expect(existsSync(join(next.work, 'sources/PRD.md'))).toBe(true);
    for (const gone of ['PRD.md', 'orders-api', 'read', 'tool', '.git', 'leak']) {
      expect(existsSync(join(next.work, gone)), gone).toBe(false);
    }
    expect(next.report).toEqual({ kept: 3, leftOut: [], leftOutCount: 0 });
    // The state directory of the turn holds no second copy.
    expect(existsSync(join(next.state, 'work-files'))).toBe(false);
  });

  it('leaves out a file over the per-file limit and then the largest files, and tells the next turn which', async () => {
    // The files below are holes: without a state that compresses like a real one, the archive would pass
    // the ratio at which the tar library refuses to read an archive back.
    await writeFile(join(state, 'session.jsonl'), randomBytes(200_000));
    await write('small.txt', 'kept');
    await write('too-big.bin', '', 17 * MIB);
    for (const size of [15, 14, 13, 12, 11]) await write(`data/part-${size}.bin`, '', size * MIB);

    const next = await nextTurn();

    expect(await readFile(join(next.work, 'small.txt'), 'utf8')).toBe('kept');
    expect(existsSync(join(next.work, 'data/part-14.bin'))).toBe(true);
    expect(existsSync(join(next.work, 'data/part-15.bin'))).toBe(false);
    expect(existsSync(join(next.work, 'too-big.bin'))).toBe(false);
    expect(next.report).toEqual({
      kept: 5,
      leftOut: [
        { path: 'too-big.bin', size: 17 * MIB },
        { path: 'data/part-15.bin', size: 15 * MIB },
      ],
      leftOutCount: 2,
    });
    const notice = workFilesNotice(next.report)!;
    expect(notice).toContain('The 5 file(s)');
    expect(notice).toContain(`- too-big.bin (${17 * MIB} bytes)\n- data/part-15.bin (${15 * MIB} bytes)`);
  });

  it('keeps at most the file limit, and the next turn hears of fifty of the rest and how many more', async () => {
    for (let index = 0; index < 2_060; index += 1) await write(`many/${index}.txt`, 'x'.repeat(index % 7));

    const next = await nextTurn();

    expect(next.report).toMatchObject({ kept: 2_000, leftOutCount: 60 });
    expect(next.report!.leftOut).toHaveLength(50);
    expect(workFilesNotice(next.report)!.split('\n').at(-1)).toBe('- and 10 more');
  });

  // Root reads a file whatever its mode.
  it.skipIf(process.getuid?.() === 0)(
    'a file that cannot be read is logged and named to the next turn, and the others are carried',
    async () => {
      await write('notes.md', '# Notes\n');
      await write('locked/secret.txt', 'unreadable');
      await chmod(join(work, 'locked/secret.txt'), 0o000);

      const next = await nextTurn();

      expect(await readFile(join(next.work, 'notes.md'), 'utf8')).toBe('# Notes\n');
      expect(next.report).toEqual({ kept: 1, leftOut: [{ path: 'locked/secret.txt', size: 10 }], leftOutCount: 1 });
      expect(logged).toEqual([expect.stringMatching(/^work files: locked\/secret\.txt could not be copied .*EACCES/)]);
    },
  );

  it('an archive without work files, as an older runner packs it, restores nothing and says nothing', async () => {
    await writeFile(join(state, 'RESULT.md'), '# Kept by its own rule\n');
    const archive = await packStateArchive(state);
    const next = { work: join(root, 'next-work'), state: join(root, 'next-state') };
    await mkdir(next.work);
    await extractStateArchive(archive, next.state);

    expect(workFilesNotice(await restoreWorkFiles(next.state, next.work))).toBeNull();
    expect(await readFile(join(next.state, 'RESULT.md'), 'utf8')).toBe('# Kept by its own rule\n');
  });
});
