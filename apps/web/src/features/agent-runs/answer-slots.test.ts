import { describe, expect, it } from 'vitest';
import { blockingChanges, completesRecord } from './answer-slots';

describe('answer slots', () => {
  it('completes the record only when every other slot is saved and nothing is open out of view', () => {
    expect(completesRecord([false], 0)).toBe(true);
    expect(completesRecord([true, false], 1)).toBe(true);
    expect(completesRecord([false, false], 1)).toBe(false);
    // A saved slot being changed still counts as saved.
    expect(completesRecord([true, true, false], 2)).toBe(true);
    expect(completesRecord([true, false], 1, 1)).toBe(false);
  });

  it('names the other questions being changed', () => {
    expect(blockingChanges(['A', 'B', 'C'], [true, false, true], 1)).toEqual(['A', 'C']);
    expect(blockingChanges(['A', 'B'], [false, true], 1)).toEqual([]);
  });
});
