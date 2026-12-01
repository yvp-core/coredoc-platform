import { describe, expect, it } from 'vitest';
import { consultantOptions, shuffledOrder, withoutMarker } from './consultant-options.js';

const option = (label: string, description = 'An option') => ({ label, description });

describe('consultant options', () => {
  it('drops the recommendation suffix in any case and spacing, and keeps everything else', () => {
    expect(withoutMarker('Compact (Recommended)')).toBe('Compact');
    expect(withoutMarker('Compact  ( recommended )  ')).toBe('Compact');
    expect(withoutMarker('Compact(RECOMMENDED)')).toBe('Compact');
    expect(withoutMarker('Recommended layout')).toBe('Recommended layout');
    expect(withoutMarker('Compact (recommended) grid')).toBe('Compact (recommended) grid');
    expect(withoutMarker('(Recommended)')).toBe('(Recommended)');
  });

  it('gives the same permutation for the same key and a full permutation every time', () => {
    for (const count of [1, 2, 3, 4, 7]) {
      for (let k = 0; k < 50; k += 1) {
        const order = shuffledOrder(count, `request-${k}:0`);
        expect([...order].sort((a, b) => a - b)).toEqual([...Array(count).keys()]);
        expect(shuffledOrder(count, `request-${k}:0`)).toEqual(order);
      }
    }
  });

  it('leaves the first option first only about as often as chance would', () => {
    for (const count of [2, 3, 4]) {
      const keys = Array.from({ length: 2_000 }, (_, k) => `00000000-0000-4000-8000-${String(k).padStart(12, '0')}:0`);
      const firstStays = keys.filter((key) => shuffledOrder(count, key)[0] === 0).length / keys.length;
      expect(firstStays).toBeGreaterThan(1 / count - 0.05);
      expect(firstStays).toBeLessThan(1 / count + 0.05);
    }
  });

  it('is neither a reversal nor a rotation of the stored order', () => {
    const rotations = (count: number) =>
      Array.from({ length: count }, (_, r) => Array.from({ length: count }, (_, i) => (i + r) % count));
    const keys = Array.from({ length: 200 }, (_, k) => `request-${k}:1`);
    const orders = keys.map((key) => shuffledOrder(4, key));
    const plain = [...rotations(4), [3, 2, 1, 0]].map((order) => order.join());
    expect(orders.filter((order) => !plain.includes(order.join())).length).toBeGreaterThan(100);
    // Fixed keys used by the integration tests' reasoning: not the stored order.
    expect(shuffledOrder(4, 'request-0:1')).not.toEqual([0, 1, 2, 3]);
  });

  it('depends on the question index as well as the record', () => {
    const differs = Array.from({ length: 50 }, (_, k) => `request-${k}`).some(
      (requestId) => shuffledOrder(4, `${requestId}:0`).join() !== shuffledOrder(4, `${requestId}:1`).join(),
    );
    expect(differs).toBe(true);
  });

  it('maps shown labels to stored ones both ways, keeping descriptions that mention a recommendation', () => {
    const view = consultantOptions('request-0', 1, {
      question: 'Which layout applies?',
      header: 'Layout',
      options: [
        option('Compact (Recommended)', 'The recommended one'),
        option('Detailed'),
        option('Grid'),
        option('List'),
      ],
      multiSelect: false,
    });

    expect(view.options.map((shown) => shown.label).sort()).toEqual(['Compact', 'Detailed', 'Grid', 'List']);
    expect(view.options.find((shown) => shown.label === 'Compact')?.description).toBe('The recommended one');
    expect(view.toStored.get('Compact')).toBe('Compact (Recommended)');
    expect(view.toShown.get('Compact (Recommended)')).toBe('Compact');
    expect(view.toStored.get('Grid')).toBe('Grid');
  });

  it('tells apart two options that differ only by the marker, without saying which was suggested', () => {
    const view = consultantOptions('request-0', 0, {
      question: 'Which one?',
      header: 'Pick',
      options: [option('Compact (Recommended)'), option('Compact')],
      multiSelect: false,
    });
    const shown = view.options.map((o) => o.label);

    expect(shown).toEqual(['Compact', 'Compact (2)']);
    expect(new Set(shown.map((label) => view.toStored.get(label)))).toEqual(
      new Set(['Compact (Recommended)', 'Compact']),
    );
  });
});
