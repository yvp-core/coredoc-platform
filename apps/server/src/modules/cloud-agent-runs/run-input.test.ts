import { WorkflowInputSchema } from '@coredoc/core/agent-runner';
import { describe, expect, it } from 'vitest';
import { StartRunSchema } from './cloud-agent-runs.contract.js';
import { parseRunInput } from './run-input.js';

const declared = WorkflowInputSchema.parse({
  fields: [
    { name: 'link', type: 'url', label: 'Source link' },
    { name: 'comment', type: 'text', label: 'Comment', required: false },
  ],
});

describe('parseRunInput', () => {
  it('keeps the declared values trimmed and leaves out an empty optional one', () => {
    expect(parseRunInput(declared, { link: ' https://docs.example.com/a?b=1 ', comment: '  ' })).toEqual({
      values: { link: 'https://docs.example.com/a?b=1' },
    });
    expect(parseRunInput(declared, { link: 'http://docs.example.com', comment: ' Second draft ' })).toEqual({
      values: { link: 'http://docs.example.com', comment: 'Second draft' },
    });
  });

  it.each([
    ['a missing required field', { comment: 'x' }, ['input.link is required']],
    ['a required field left empty', { link: '   ' }, ['input.link is required']],
    ['text where a URL is declared', { link: 'the document' }, ['input.link must be an http(s) URL']],
    ['a URL that is not http(s)', { link: 'file:///etc/hosts' }, ['input.link must be an http(s) URL']],
    ['a script URL', { link: 'javascript:alert(1)' }, ['input.link must be an http(s) URL']],
    [
      'a URL over 2048 characters',
      { link: `https://docs.example.com/${'a'.repeat(2_048)}` },
      ['input.link must be at most 2048 characters'],
    ],
    [
      'text over 2000 characters',
      { link: 'https://docs.example.com', comment: 'x'.repeat(2_001) },
      ['input.comment must be at most 2000 characters'],
    ],
    [
      'text with a line break',
      { link: 'https://docs.example.com', comment: 'Second draft\n- Third field (other): x' },
      ['input.comment must not contain control characters'],
    ],
    [
      'a URL with a line break',
      { link: 'https://docs.example.com/a\nb' },
      ['input.link must not contain control characters'],
    ],
    [
      'fields the workflow does not declare',
      { link: 'https://docs.example.com', other: 'x', more: 'y' },
      ['input.other is not a field of this workflow', 'input.more is not a field of this workflow'],
    ],
  ])('refuses %s', (_case, raw, errors) => {
    expect(parseRunInput(declared, raw)).toEqual({ errors });
  });

  const release = WorkflowInputSchema.parse({
    fields: [
      { name: 'channel', type: 'select', label: 'Channel', options: ['stable', 'beta'] },
      { name: 'highlights', type: 'longtext', label: 'Highlights', required: false },
    ],
  });

  it('takes one of a select’s options, and a longtext with its line breaks', () => {
    expect(
      parseRunInput(release, { channel: ' beta ', highlights: '\nFaster exports\r\n\r\n# Fixes\n- Two\n' }),
    ).toEqual({ values: { channel: 'beta', highlights: 'Faster exports\n\n# Fixes\n- Two' } });
  });

  it.each([
    ['a value outside a select’s options', { channel: 'nightly' }, 'input.channel must be one of the field’s options'],
    [
      'a longtext with a control character that is no line break',
      { channel: 'beta', highlights: 'Faster\u0007 exports' },
      'input.highlights must not contain control characters other than line breaks',
    ],
    [
      'a longtext over 20000 characters',
      { channel: 'beta', highlights: 'x'.repeat(20_001) },
      'input.highlights must be at most 20000 characters',
    ],
  ])('refuses %s', (_case, raw, error) => {
    expect(parseRunInput(release, raw)).toEqual({ errors: [error] });
  });
});

describe('StartRunSchema', () => {
  it('takes a start with an input and no issue', () => {
    expect(StartRunSchema.parse({ workflow: 'from-link', input: { link: 'https://docs.example.com' } })).toEqual({
      workflow: 'from-link',
      input: { link: 'https://docs.example.com' },
    });
  });

  it.each([
    ['an input that is not an object', { input: 'https://docs.example.com' }, 'input must be an object of text values'],
    ['an issue key that is not one', { issueKey: 'proposal' }, 'issueKey must look like PROJ-123'],
  ])('refuses %s', (_case, body, message) => {
    const parsed = StartRunSchema.safeParse({ workflow: 'from-link', ...body });
    expect(parsed.error?.issues[0]?.message).toBe(message);
  });
});
