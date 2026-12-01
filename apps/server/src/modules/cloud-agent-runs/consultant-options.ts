/**
 * How a consultant sees a question's options: in an order mixed per question and without the
 * agent's "(Recommended)" label suffix, so nothing points at the agent's suggestion. Stored labels
 * never change; a consultant's answer is mapped back to them before it is saved.
 */
import type { AskedQuestion } from '@coredoc/core/agent-runner';

/** The agent marks its suggestion with this suffix on the option label. */
const RECOMMENDED = /\s*\(\s*recommended\s*\)\s*$/i;

/** The label without the marker; a label that is nothing but the marker stays as it is. */
export function withoutMarker(label: string): string {
  return label.replace(RECOMMENDED, '').trim() || label;
}

/** FNV-1a: a stable 32-bit seed from text. */
function seedOf(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Mulberry32: a small seeded generator of numbers in [0, 1). */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A Fisher-Yates permutation of 0..count-1, the same for the same key. */
export function shuffledOrder(count: number, key: string): number[] {
  const order = Array.from({ length: count }, (_, i) => i);
  const next = generator(seedOf(key));
  for (let i = count - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return order;
}

export interface ConsultantOptions {
  options: AskedQuestion['options'];
  /** Shown label to stored label. */
  toStored: Map<string, string>;
  /** Stored label to shown label. */
  toShown: Map<string, string>;
}

/**
 * The options of question `index` of record `requestId` as the consultant sees them. Two options
 * whose labels match once the marker is gone are told apart by a number in shown order, so which one
 * was the suggestion does not show.
 */
export function consultantOptions(requestId: string, index: number, question: AskedQuestion): ConsultantOptions {
  const toStored = new Map<string, string>();
  const toShown = new Map<string, string>();
  const options = shuffledOrder(question.options.length, `${requestId}:${index}`).map((position) => {
    const option = question.options[position]!;
    const base = withoutMarker(option.label);
    let shown = base;
    for (let n = 2; toStored.has(shown); n += 1) shown = `${base} (${n})`;
    toStored.set(shown, option.label);
    toShown.set(option.label, shown);
    return { ...option, label: shown };
  });
  return { options, toStored, toShown };
}
