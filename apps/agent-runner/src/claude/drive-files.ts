/**
 * Files moved between the run's own directories and Google Drive without their text passing through the model.
 * The server stays the only holder of Google credentials: each transfer is a call of its agent-google toolset
 * with the turn's own token, so the server applies every check it applies to the session's calls.
 */
import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/** The server's `store_file` limit. */
export const MAX_STORE_BYTES = 1024 * 1024;

export interface DriveText {
  name: string;
  mimeType: string;
  content: string;
}

export interface StoredDriveFile {
  id: string;
  name: string;
  mimeType: string;
  replaced: boolean;
  modifiedTime: string | null;
}

export interface DriveFiles {
  /** The directories a transfer may read from and write to. */
  roots: string[];
  /** Throws with the reason the agent should see. */
  read: (fileId: string) => Promise<DriveText>;
  /** Absent without Google write access; throws with the reason the agent should see. */
  store?: (file: { parentId: string; name: string; mimeType: string; content: string }) => Promise<StoredDriveFile>;
}

/** A path a transfer was refused for, with the reason the agent should see. */
export class PathRefused extends Error {}

/**
 * The real location of `path`, which must lie inside one of `roots` once the symlinks of its existing part are
 * resolved. The part that does not exist yet cannot be a link, so it is appended as given.
 */
export async function confinedPath(path: string, roots: readonly string[]): Promise<string> {
  if (!isAbsolute(path)) throw new PathRefused(`${path} is not an absolute path.`);
  let existing = resolve(path);
  const missing: string[] = [];
  let real: string | undefined;
  while (real === undefined) {
    try {
      real = await realpath(existing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A link whose target is missing would still be written through.
      if (await lstat(existing).catch(() => null)) throw new PathRefused(`${path} is a link that leads nowhere.`);
      const parent = dirname(existing);
      if (parent === existing) throw new PathRefused(`${path} is outside the run's directories.`);
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
  const target = join(real, ...missing);
  for (const root of roots) {
    const realRoot = await realpath(root).catch(() => null);
    if (realRoot && (target === realRoot || target.startsWith(realRoot + sep))) return target;
  }
  throw new PathRefused(`${path} is outside the run's directories (${roots.join(', ')}).`);
}

export async function writeFetched(path: string, roots: readonly string[], content: string): Promise<string> {
  const target = await confinedPath(path, roots);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
  return target;
}

export async function readForStore(path: string, roots: readonly string[]): Promise<string> {
  const target = await confinedPath(path, roots);
  const info = await stat(target).catch(() => null);
  if (!info?.isFile()) throw new PathRefused(`${path} is not a file.`);
  if (info.size > MAX_STORE_BYTES) {
    throw new PathRefused(`${path} is ${info.size} bytes, and a stored file holds at most ${MAX_STORE_BYTES} (1 MiB).`);
  }
  return readFile(target, 'utf8');
}

export function mimeTypeOf(name: string): string {
  const extension = extname(name).toLowerCase();
  if (extension === '.json') return 'application/json';
  if (extension === '.md') return 'text/markdown';
  return 'text/plain';
}

/** `url` is the server's MCP endpoint with the agent-google toolset selected. */
export function serverDriveFiles(options: {
  url: string;
  token: string;
  roots: string[];
  write: boolean;
  timeoutMs: number;
}): DriveFiles {
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const client = new Client({ name: 'agent-runner', version: '1.0.0' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(options.url), {
          requestInit: { headers: { Authorization: `Bearer ${options.token}` } },
        }),
      );
      const result = (await client.callTool({ name, arguments: args }, undefined, {
        timeout: options.timeoutMs,
      })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      // The answer is the first block; the server's note that it is data follows it.
      const text = result.content?.find((block) => block.type === 'text')?.text ?? '';
      if (result.isError) throw new Error(text || `${name} failed without a reason.`);
      return JSON.parse(text) as Record<string, unknown>;
    } finally {
      await client.close().catch(() => undefined);
    }
  };
  return {
    roots: options.roots,
    read: async (fileId) => (await call('read_file_content', { fileId })) as unknown as DriveText,
    ...(options.write
      ? {
          store: async (file: { parentId: string; name: string; mimeType: string; content: string }) =>
            (await call('store_file', file)) as unknown as StoredDriveFile,
        }
      : {}),
  };
}
