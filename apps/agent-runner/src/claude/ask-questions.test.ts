import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_QUESTION_BATCH_BYTES,
  type ReportQuestionRequest,
  type ReportQuestionResponse,
} from '@coredoc/core/agent-runner';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TurnIO } from '../runner.js';
import { type RunControlState, runControlServer, TURN_OVER_AFTER_QUESTIONS } from './run-control.js';

let scratch: string;
let work: string;
let outside: string;

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'ask-questions-')));
  work = join(scratch, 'run', 'work');
  outside = join(scratch, 'outside');
  for (const dir of [work, outside]) await mkdir(dir, { recursive: true });
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const question = (n: number) => ({
  question: `Which layout suits section ${n}?`,
  header: `Section ${n}`,
  options: [
    { label: 'Compact', description: 'One line per item' },
    { label: 'Detailed', description: 'One section per item' },
  ],
});

const round = (count: number) => Array.from({ length: count }, (_, index) => question(index + 1));

async function session(
  answer: (report: ReportQuestionRequest) => ReportQuestionResponse = () => ({
    state: 'open',
    requestId: '8c1f0a52-7f0b-4a55-9d0e-3f4f3b0f1a11',
    stop: false,
  }),
  batches = true,
) {
  const reports: ReportQuestionRequest[] = [];
  const parked: string[] = [];
  const ended: string[] = [];
  const state: RunControlState = {
    proposedVersion: null,
    submitted: false,
    ...(batches ? { questionBatches: { roots: [work], parked: (requestId) => parked.push(requestId) } } : {}),
    endTurn: (reason) => ended.push(reason),
  };
  const io = {
    reportQuestion: async (report: ReportQuestionRequest) => {
      reports.push(report);
      return answer(report);
    },
  } as unknown as TurnIO;
  const server = runControlServer(io, state);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientTransport);
  const ask = async (args: Record<string, unknown>) => {
    const result = (await client.callTool({ name: 'ask_questions', arguments: args })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    return { refused: result.isError === true, text: result.content.map(({ text }) => text).join('\n') };
  };
  return { ask, reports, parked, ended, tools: async () => (await client.listTools()).tools.map(({ name }) => name) };
}

async function file(name: string, content: unknown): Promise<string> {
  const path = join(work, name);
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return path;
}

describe('ask_questions', () => {
  it('is offered only to a workflow with question batches', async () => {
    expect(await (await session()).tools()).toEqual(['ask_questions', 'propose_scope']);
    expect(await (await session(undefined, false)).tools()).toEqual(['propose_scope']);
  });

  it('reports the whole file as one request under its label, parks the turn and ends it', async () => {
    const { ask, reports, parked, ended } = await session();
    const path = await file('round-2.json', round(200));

    const result = await ask({ path, label: 'Round 2' });

    expect(result).toEqual({ refused: false, text: TURN_OVER_AFTER_QUESTIONS });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ toolUseId: 'ask_questions', batch: { label: 'Round 2' } });
    expect(reports[0]!.questions).toHaveLength(200);
    expect(reports[0]!.questions[199]).toEqual({ ...question(200), multiSelect: false });
    expect(parked).toEqual(['8c1f0a52-7f0b-4a55-9d0e-3f4f3b0f1a11']);
    expect(ended).toEqual([TURN_OVER_AFTER_QUESTIONS]);
  });

  it('under the assume policy returns the answers numbered in the order of the file and does not end the turn', async () => {
    const { ask, parked, ended } = await session((report) => ({
      state: 'auto_answered',
      requestId: '8c1f0a52-7f0b-4a55-9d0e-3f4f3b0f1a11',
      answers: Object.fromEntries(report.questions.map((asked, index) => [asked.question, `Assume ${index + 1}`])),
      stop: false,
    }));

    const result = await ask({ path: await file('round.json', round(3)) });

    expect(result.refused).toBe(false);
    expect(result.text.split('\n')).toEqual([
      'These are the answers to the 3 questions, in the order of the file:',
      '1. Assume 1',
      '2. Assume 2',
      '3. Assume 3',
    ]);
    expect(parked).toEqual([]);
    expect(ended).toEqual([]);
  });

  it('says the assume policy’s one answer once for all the questions', async () => {
    const assume = 'No one is available to answer. Choose the option you judge best and continue.';
    const { ask, ended } = await session((report) => ({
      state: 'auto_answered',
      requestId: '8c1f0a52-7f0b-4a55-9d0e-3f4f3b0f1a11',
      answers: Object.fromEntries(report.questions.map((asked) => [asked.question, assume])),
      stop: false,
    }));

    const result = await ask({ path: await file('round.json', round(200)) });

    expect(result).toEqual({
      refused: false,
      text: `No person answers the 200 questions. For each of them: ${assume}`,
    });
    expect(ended).toEqual([]);
  });

  it('names the question of every problem in the file, and reports nothing', async () => {
    const { ask, reports, ended } = await session();
    const questions = round(4) as Array<Record<string, unknown>>;
    questions[1] = { ...question(2), options: [{ label: 'Only', description: 'One option' }] };
    questions[2] = { ...question(3), header: '' };
    questions[3] = { ...question(4), question: question(1).question };

    const result = await ask({ path: await file('bad.json', questions) });

    expect(result.refused).toBe(true);
    expect(result.text).toContain('Fix these and call ask_questions again');
    expect(result.text).toMatch(/Question 2 \(options\)/);
    expect(result.text).toMatch(/Question 3 \(header\)/);
    expect(result.text).toContain('Question 4 repeats the text of question 1.');
    expect(reports).toEqual([]);
    expect(ended).toEqual([]);
  });

  it('refuses a file that is not JSON, not an array, empty, over 500 questions or too large', async () => {
    const { ask, reports } = await session();
    const long = round(500).map((asked) => ({ ...asked, question: `${asked.question} ${'x'.repeat(1_900)}` }));

    const answers = [
      await ask({ path: await file('text.json', 'not json') }),
      await ask({ path: await file('object.json', { questions: round(2) }) }),
      await ask({ path: await file('empty.json', []) }),
      await ask({ path: await file('many.json', round(501)) }),
      await ask({ path: await file('long.json', JSON.stringify(long)) }),
      await ask({ path: await file('huge.json', ' '.repeat(2 * MAX_QUESTION_BATCH_BYTES + 1)) }),
      await ask({ path: join(work, 'missing.json') }),
      await ask({ path: await file('label.json', round(1)), label: 'x'.repeat(65) }),
    ];

    expect(answers.map(({ refused }) => refused)).toEqual(answers.map(() => true));
    expect(answers[0]!.text).toContain('is not JSON');
    for (const answer of answers.slice(1, 4)) expect(answer.text).toContain('a JSON array of 1 to 500 questions');
    expect(answers[4]!.text).toContain(`a request holds at most ${MAX_QUESTION_BATCH_BYTES}`);
    expect(answers[5]!.text).toContain('a file of questions holds at most');
    expect(answers[6]!.text).toContain('is not a file');
    expect(reports).toEqual([]);
  });

  it('takes 500 questions', async () => {
    const { ask, reports } = await session();
    expect((await ask({ path: await file('full.json', round(500)) })).refused).toBe(false);
    expect(reports[0]!.questions).toHaveLength(500);
    expect(reports[0]!.batch).toEqual({});
  });

  it('refuses a path outside the run’s directories, however it is spelled', async () => {
    const { ask, reports } = await session();
    await writeFile(join(outside, 'round.json'), JSON.stringify(round(2)));
    await symlink(outside, join(work, 'link'));
    await symlink(join(outside, 'round.json'), join(work, 'alias.json'));

    for (const path of [
      join(outside, 'round.json'),
      join(work, '..', '..', 'outside', 'round.json'),
      'round.json',
      join(work, 'link', 'round.json'),
      join(work, 'alias.json'),
    ]) {
      expect((await ask({ path })).refused, path).toBe(true);
    }
    expect(reports).toEqual([]);
  });

  it('ends the turn when the server says a question already waits: the report whose answer was lost recorded it', async () => {
    const { ask, parked, ended } = await session(() => ({
      state: 'refused',
      reason: 'A question is already waiting for a person; end your turn.',
      waiting: true,
      stop: false,
    }));

    const result = await ask({ path: await file('round.json', round(2)) });

    expect(result.refused).toBe(false);
    expect(result.text).toBe(
      'A request is already recorded and waits for people’s answers; your turn is over. The answers arrive when your session resumes. Do not call any more tools; end your turn now.',
    );
    expect(result.text).not.toContain('call ask_questions again');
    expect(parked).toHaveLength(1);
    expect(ended).toEqual([result.text]);
  });

  it('relays the server’s refusal, and a report that failed, without ending the turn', async () => {
    const refusing = await session(() => ({ state: 'refused', reason: 'This turn asked too much.', stop: false }));
    const refused = await refusing.ask({ path: await file('round.json', round(2)) });
    expect(refused).toMatchObject({ refused: true, text: expect.stringContaining('This turn asked too much.') });
    expect(refusing.ended).toEqual([]);

    const failing = await session(() => {
      throw new Error('503');
    });
    const failed = await failing.ask({ path: await file('round.json', round(2)) });
    expect(failed).toMatchObject({ refused: true, text: expect.stringContaining('were not delivered') });
    expect(failing.parked).toEqual([]);
  });
});
