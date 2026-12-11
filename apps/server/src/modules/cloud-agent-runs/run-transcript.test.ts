import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { redactTranscript, transcriptPage } from './run-transcript.js';

describe('redactTranscript', () => {
  it('masks lines split across chunks, multi-byte characters included, and a last line without a newline', async () => {
    const token = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
    const source = Buffer.from(
      `${JSON.stringify({ text: `café ${token}` })}\n${JSON.stringify({ text: 'ok' })}\n{"text":"tail ${token}"}`,
    );
    // Seven-byte chunks cut the token, the lines and the two-byte "é".
    const chunks = Array.from({ length: Math.ceil(source.length / 7) }, (_, index) =>
      source.subarray(index * 7, index * 7 + 7),
    );

    let out = '';
    for await (const chunk of Readable.from(chunks).pipe(redactTranscript())) out += chunk.toString();
    expect(out).toBe('{"text":"café [REDACTED]"}\n{"text":"ok"}\n{"text":"tail [REDACTED]"}');
  });
});

describe('transcriptPage', () => {
  const transcript = () =>
    Readable.from([`{"n":1}\n{"n":2}\n${JSON.stringify({ big: 'x'.repeat(9_000) })}\n{"n":4}\n`]);

  it('pages by line number, and its `next` continues where the page stopped', async () => {
    const first = await transcriptPage(transcript(), 0, 2);
    expect(first).toEqual({
      lines: [
        { line: 1, entry: { n: 1 } },
        { line: 2, entry: { n: 2 } },
      ],
      next: 2,
    });
    const rest = await transcriptPage(transcript(), first.next ?? 0, 10);
    expect(rest.lines.map(({ line }) => line)).toEqual([3, 4]);
    expect(rest.next).toBeNull();
  });

  it('cuts a long line to its start and says how much is left out', async () => {
    const { lines } = await transcriptPage(transcript(), 2, 1);
    expect(lines[0]).toMatchObject({ line: 3, cutChars: 1_010 });
    expect(lines[0]?.entry).toHaveLength(8_000);
  });

  it('ends a page before the line that would take it over its size', async () => {
    const line = JSON.stringify({ text: 'y'.repeat(7_000) });
    const page = await transcriptPage(Readable.from([`${line}\n`.repeat(20)]), 0, 100);
    expect(page.lines).toHaveLength(9);
    expect(page.next).toBe(9);
  });
});
