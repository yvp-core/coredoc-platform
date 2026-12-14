/** Streams the transcript out of the state archive without buffering; the rest of the archive is never read. */
import { StringDecoder } from 'node:string_decoder';
import { createInterface } from 'node:readline';
import { PassThrough, type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import { redactTranscriptLine } from '@coredoc/core/utils';

/** Archives are capped compressed and JSONL compresses well, so a transcript can far exceed its archive. */
export const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

export type TranscriptLookup =
  | { kind: 'found'; size: number; stream: Readable }
  | { kind: 'missing' }
  | { kind: 'too_large'; size: number };

const FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);

/** Claude Code keeps a session at `<config dir>/projects/<project>/<session id>.jsonl`; the config dir is `claude/`. */
function transcriptPath(sessionId: string): RegExp {
  const id = sessionId.replace(/[^0-9a-f-]/gi, '');
  return new RegExp(`^(?:\\./)?claude/projects/[^/]+/${id}\\.jsonl$`);
}

/** On `found` the caller must consume or destroy the stream, which releases the archive. */
export function findTranscript(
  archive: Readable,
  sessionId: string,
  maxBytes = MAX_TRANSCRIPT_BYTES,
): Promise<TranscriptLookup> {
  const wanted = transcriptPath(sessionId);
  return new Promise((resolve, reject) => {
    let settled = false;
    let delivered = false;
    let out: PassThrough | null = null;
    const release = () => {
      if (!archive.destroyed) archive.destroy();
    };
    const parser = new tar.Parser({
      strict: true,
      onReadEntry: (entry) => {
        if (settled || !FILE_TYPES.has(entry.type) || !wanted.test(entry.path)) {
          entry.resume();
          return;
        }
        settled = true;
        if (entry.size > maxBytes) {
          release();
          resolve({ kind: 'too_large', size: entry.size });
          return;
        }
        const stream = new PassThrough();
        out = stream;
        entry.on('end', () => {
          delivered = true;
          release();
        });
        stream.on('close', release);
        entry.pipe(stream);
        resolve({ kind: 'found', size: entry.size, stream });
      },
    });
    pipeline(archive, parser).then(
      () => {
        if (!settled) resolve({ kind: 'missing' });
      },
      (error: unknown) => {
        // Releasing the archive early ends the pipeline with an error: expected once settled.
        if (!settled) reject(error);
        else if (out && !delivered) out.destroy(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Archives are stored unredacted; downloads are not. */
export function redactTranscript(): Transform {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      // Only the new text is searched, so a long line is not rescanned chunk after chunk.
      const text = decoder.write(chunk);
      const last = text.lastIndexOf('\n');
      if (last === -1) {
        partial += text;
        return done();
      }
      const complete = partial + text.slice(0, last);
      partial = text.slice(last + 1);
      done(null, `${complete.split('\n').map(redactTranscriptLine).join('\n')}\n`);
    },
    flush(done) {
      partial += decoder.end();
      done(null, partial ? redactTranscriptLine(partial) : '');
    },
  });
}

/** A page is for a reader that takes text in its context, not a download: both caps are in characters. */
const TRANSCRIPT_PAGE_CHARS = 64_000;
const TRANSCRIPT_LINE_CHARS = 8_000;

export interface TranscriptPage {
  /** `entry` is the parsed line, or the start of its text when the line was cut (`cutChars` left out). */
  lines: Array<{ line: number; entry: unknown; cutChars?: number }>;
  /** The `after` of the next page; null at the end of the transcript. */
  next: number | null;
}

/** The lines after line number `after`, until `limit` lines or the page's size; releases the stream. */
export async function transcriptPage(stream: Readable, after: number, limit: number): Promise<TranscriptPage> {
  const lines: TranscriptPage['lines'] = [];
  let chars = 0;
  let line = 0;
  try {
    for await (const text of createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY })) {
      line += 1;
      if (line <= after || !text) continue;
      const kept = Math.min(text.length, TRANSCRIPT_LINE_CHARS);
      if (lines.length === limit || (lines.length > 0 && chars + kept > TRANSCRIPT_PAGE_CHARS)) {
        return { lines, next: line - 1 };
      }
      chars += kept;
      lines.push(
        kept < text.length
          ? { line, entry: text.slice(0, kept), cutChars: text.length - kept }
          : { line, entry: parsed(text) },
      );
    }
    return { lines, next: null };
  } finally {
    stream.destroy();
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
