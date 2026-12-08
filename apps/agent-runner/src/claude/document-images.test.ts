import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_DOCUMENT_IMAGE_BYTES,
  MAX_DOCUMENT_IMAGES,
  PhaseGate,
  RUNNER_PROTOCOL_VERSION,
} from '@coredoc/core/agent-runner';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assignment, FakeCoredocApi, TOKEN, WORKSPACE } from '../fake-coredoc-api.test-support.js';
import { RunnerApiClient } from '../runner-api.js';
import type { TurnIO } from '../runner.js';
import { imagePaths } from './document-images.js';
import { runControlServer } from './run-control.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (rest: string) => Buffer.concat([PNG, Buffer.from(rest)]);
const jpeg = (rest: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(rest)]);
const sha256 = (content: Buffer) => createHash('sha256').update(content).digest('hex');

let scratch: string;
let work: string;
let api: FakeCoredocApi;

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'document-images-')));
  work = join(scratch, 'work');
  await mkdir(join(work, 'evidence'), { recursive: true });
  api = new FakeCoredocApi();
  await api.listen();
});

afterEach(async () => {
  await api.close();
  await rm(scratch, { recursive: true, force: true });
});

/** `submit_result` of the real run-control server, reporting through the real API client. */
async function submit(document: string): Promise<{ refused: boolean; text: string }> {
  await writeFile(join(work, 'RESULT.md'), document);
  const turn = assignment();
  api.queue.push(turn);
  const client = new RunnerApiClient({ baseUrl: api.baseUrl, workspaceId: WORKSPACE, token: TOKEN });
  await client.claim({ protocolVersion: RUNNER_PROTOCOL_VERSION, versions: { runner: 'test' } });
  const ref = { turnId: turn.turn.id, leaseToken: turn.lease.token };
  const io = {
    submitResult: (result) => client.submitResult(ref, result),
    uploadImage: (hash, image) => client.uploadImage(ref, hash, image),
  } as TurnIO;
  const server = runControlServer(
    io,
    { proposedVersion: null, submitted: false, resultPath: join(work, 'RESULT.md') },
    PhaseGate.None,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverTransport);
  const agent = new Client({ name: 'test', version: '0' });
  await agent.connect(clientTransport);
  const result = (await agent.callTool({ name: 'submit_result', arguments: { summary: 'Reviewed.' } })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  return { refused: result.isError === true, text: result.content.map(({ text }) => text).join('\n') };
}

describe('the images a result document shows', () => {
  it('reads inline images by their relative path, once each, and nothing in code or from elsewhere', () => {
    const document = [
      '![Login](./evidence/login.png) and ![again](evidence/login.png "The same file")',
      '![Spaced](<evidence/after submit.png>) ![Encoded](evidence/a%20b.png)',
      '![Remote](https://elsewhere.example/a.png) ![Absolute](/etc/a.png) ![Data](data:image/png;base64,AAAA)',
      'Written as `![inline](code.png)` in markdown.',
      '```md',
      '![fenced](fenced.png)',
      '```',
      '[A link](evidence/not-an-image.png)',
    ].join('\n');
    expect(imagePaths(document)).toEqual(['evidence/login.png', 'evidence/after submit.png', 'evidence/a b.png']);
  });

  it('uploads each image and names it in the result by path, hash, type and size', async () => {
    const login = png('login');
    const after = jpeg('after');
    await writeFile(join(work, 'evidence', 'login.png'), login);
    await writeFile(join(work, 'evidence', 'after.jpg'), after);
    // A link that stays inside the work directory is the file it leads to.
    await symlink(join(work, 'evidence', 'login.png'), join(work, 'evidence', 'alias.png'));

    const answer = await submit(
      '# Review\n\n![Login](evidence/login.png)\n\n![After](./evidence/after.jpg)\n\n![Alias](evidence/alias.png)\n',
    );

    expect(answer).toMatchObject({ refused: false, text: expect.stringContaining('It shows 3 images') });
    expect([...api.images.keys()].sort()).toEqual([sha256(login), sha256(after)].sort());
    expect(api.images.get(sha256(after))).toEqual(after);
    expect(api.results).toHaveLength(1);
    expect(api.results[0]!.documentImages).toEqual([
      { path: 'evidence/login.png', sha256: sha256(login), contentType: 'image/png', bytes: login.length },
      { path: 'evidence/after.jpg', sha256: sha256(after), contentType: 'image/jpeg', bytes: after.length },
      { path: 'evidence/alias.png', sha256: sha256(login), contentType: 'image/png', bytes: login.length },
    ]);
  });

  it.each([
    [
      'a path that leaves the work directory',
      async () => {
        await writeFile(join(scratch, 'outside.png'), png('outside'));
        return '![Out](../outside.png)';
      },
      "outside the run's directories",
    ],
    [
      'a link that leaves the work directory',
      async () => {
        await writeFile(join(scratch, 'outside.png'), png('outside'));
        await symlink(join(scratch, 'outside.png'), join(work, 'evidence', 'link.png'));
        return '![Link](evidence/link.png)';
      },
      "outside the run's directories",
    ],
    [
      'a file that is no image under an image’s name',
      async () => {
        await writeFile(join(work, 'evidence', 'notes.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
        return '![Notes](evidence/notes.png)';
      },
      'Image evidence/notes.png is not a PNG, a JPEG or a WebP by its content',
    ],
    [
      'an image over the size limit',
      async () => {
        await writeFile(
          join(work, 'evidence', 'large.png'),
          Buffer.concat([PNG, Buffer.alloc(MAX_DOCUMENT_IMAGE_BYTES)]),
        );
        return '![Large](evidence/large.png)';
      },
      `Image evidence/large.png is ${MAX_DOCUMENT_IMAGE_BYTES + PNG.length} bytes and an image holds at most ${MAX_DOCUMENT_IMAGE_BYTES}`,
    ],
    [
      'a file that does not exist',
      async () => '![Missing](evidence/missing.png)',
      'Image evidence/missing.png is not a file',
    ],
    [
      'more images than a document holds',
      // With the one every case starts from.
      async () =>
        Array.from({ length: MAX_DOCUMENT_IMAGES }, (_, index) => `![${index}](evidence/${index}.png)`).join('\n'),
      `The document shows ${MAX_DOCUMENT_IMAGES + 1} images and a result's document holds at most ${MAX_DOCUMENT_IMAGES}`,
    ],
  ])('refuses the submit for %s, with the reason', async (_name, prepare, reason) => {
    await writeFile(join(work, 'evidence', 'fine.png'), png('fine'));
    const answer = await submit(`![Fine](evidence/fine.png)\n\n${await prepare()}\n`);

    expect(answer.refused).toBe(true);
    expect(answer.text).toContain(reason);
    expect(api.results).toEqual([]);
  });

  it.each([
    404, 413,
  ])('submits the result without its images to a server that answers %d to the upload', async (status) => {
    await writeFile(join(work, 'evidence', 'login.png'), png('login'));
    await writeFile(join(work, 'evidence', 'after.png'), png('after'));
    api.faults.push({ action: 'images', status });
    const document = '![Login](evidence/login.png)\n\n![After](evidence/after.png)\n';

    const answer = await submit(document);

    expect(answer).toMatchObject({ refused: false, text: expect.stringContaining('keeps no images') });
    expect(api.images.size).toBe(0);
    expect(api.results).toEqual([expect.objectContaining({ documentMarkdown: document })]);
    expect(api.results[0]).not.toHaveProperty('documentImages');
  });
});
