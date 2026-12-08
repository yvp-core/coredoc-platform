import { describe, expect, it } from 'vitest';
import { lineDiff } from './line-diff.js';

const marked = (before: string, after: string) =>
  lineDiff(before, after).map((line) => `${{ same: ' ', added: '+', removed: '-' }[line.kind]}${line.text}`);

describe('lineDiff', () => {
  it('shows a line changed in the middle as its removal and its addition, between the unchanged lines', () => {
    expect(marked('# Exports\n\nCSV only.\n\nNo refunds.', '# Exports\n\nCSV and JSON.\n\nNo refunds.')).toEqual([
      ' # Exports',
      ' ',
      '-CSV only.',
      '+CSV and JSON.',
      ' ',
      ' No refunds.',
    ]);
  });

  it('shows a moved line as removed where it was and added where it is', () => {
    expect(marked('first\nsecond\nthird\nfourth', 'second\nthird\nfirst\nfourth')).toEqual([
      '-first',
      ' second',
      ' third',
      '+first',
      ' fourth',
    ]);
  });

  it('keeps repeated lines apart when one of them is removed', () => {
    expect(marked('a\n\nb\n\nc', 'a\n\nc')).toEqual([' a', ' ', '-b', '-', ' c']);
  });

  it('adds or removes every line when one side is empty', () => {
    expect(marked('', 'one\ntwo')).toEqual(['+one', '+two']);
    expect(marked('one\ntwo', '')).toEqual(['-one', '-two']);
    expect(marked('', '')).toEqual([]);
  });

  it('marks nothing in identical texts', () => {
    expect(marked('one\ntwo\n', 'one\ntwo\n')).toEqual([' one', ' two', ' ']);
  });
});
