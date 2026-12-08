export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

/**
 * The table is quadratic in the lines left after the common start and end are set aside.
 * Past this many cells (about 7,000 changed-region lines a side) the region is shown as
 * wholly replaced instead of being compared.
 */
const MAX_CELLS = 50_000_000;

const lines = (kind: DiffLine['kind'], texts: string[]): DiffLine[] => texts.map((text) => ({ kind, text }));

/** Longest common subsequence over lines; a changed line is its removal followed by its addition. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  const out = lines('same', a.slice(0, start));

  if (n * m > MAX_CELLS) {
    out.push(...lines('removed', a.slice(start, endA)), ...lines('added', b.slice(start, endB)));
  } else {
    const ids = new Map<string, number>();
    const id = (text: string) => ids.get(text) ?? ids.set(text, ids.size).size - 1;
    const x = Int32Array.from(a.slice(start, endA), id);
    const y = Int32Array.from(b.slice(start, endB), id);
    const width = m + 1;
    // common[i * width + j] is the length of the longest common subsequence of x[i..] and y[j..].
    const common = new (Math.min(n, m) < 65536 ? Uint16Array : Uint32Array)((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        common[i * width + j] =
          x[i] === y[j]
            ? common[(i + 1) * width + j + 1]! + 1
            : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) {
        out.push({ kind: 'same', text: a[start + i]! });
        i++;
        j++;
      } else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) {
        out.push({ kind: 'removed', text: a[start + i++]! });
      } else {
        out.push({ kind: 'added', text: b[start + j++]! });
      }
    }
    out.push(...lines('removed', a.slice(start + i, endA)), ...lines('added', b.slice(start + j, endB)));
  }

  out.push(...lines('same', a.slice(endA)));
  return out;
}
