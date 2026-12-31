import { describe, expect, it } from 'vitest';
import type { SubscriptionKeyStatus } from './protocol.js';
import { chooseSubscriptionKey, keyBlockedUntil, windowUsage } from './subscription-keys.js';

const AT = new Date('2026-12-03T12:00:00.000Z');
const LATER = '2026-12-03T14:00:00.000Z';
const EARLIER = '2026-12-03T11:00:00.000Z';
const FABLE = 'claude-fable-5-2';

const used = (utilization: number, resetsAt: string | null = LATER) => ({ utilization, resetsAt });
const key = (label: string, overrides: Partial<SubscriptionKeyStatus> = {}): SubscriptionKeyStatus => ({
  label,
  active: false,
  exhaustedUntil: null,
  fiveHour: null,
  sevenDay: null,
  checkedAt: null,
  ...overrides,
});
const choose = (keys: SubscriptionKeyStatus[], inUse: Record<string, number> = {}, model?: string) =>
  chooseSubscriptionKey(keys, { model, inUse: new Map(Object.entries(inUse)), at: AT })?.label ?? null;

describe('windowUsage', () => {
  it('counts a window past its reset, and one never read, as unused', () => {
    expect(windowUsage(used(80), AT)).toBe(80);
    expect(windowUsage(used(80, null), AT)).toBe(80);
    expect(windowUsage(used(80, EARLIER), AT)).toBe(0);
    expect(windowUsage({ utilization: null, resetsAt: LATER }, AT)).toBe(0);
    expect(windowUsage(null, AT)).toBe(0);
  });
});

describe('chooseSubscriptionKey', () => {
  it('takes the least used key by its fullest window, and the configured order on a tie', () => {
    const a = key('a', { fiveHour: used(10), sevenDay: used(70) });
    const b = key('b', { fiveHour: used(50), sevenDay: used(20) });
    expect(choose([a, b])).toBe('b');
    expect(choose([key('a'), key('b')])).toBe('a');
  });

  it('prefers an idle key to a less used one another agent runs on', () => {
    const a = key('a', { fiveHour: used(5) });
    const b = key('b', { fiveHour: used(60) });
    expect(choose([a, b], { a: 1 })).toBe('b');
  });

  it('takes the least used key when every key is in use, then the one with fewer agents', () => {
    const a = key('a', { fiveHour: used(60) });
    const b = key('b', { sevenDay: used(30) });
    expect(choose([a, b], { a: 1, b: 2 })).toBe('b');
    expect(choose([key('a'), key('b')], { a: 2, b: 1 })).toBe('b');
  });

  it('skips a refused key until its reset', () => {
    const refused = key('a', { exhaustedUntil: LATER });
    expect(choose([refused, key('b', { fiveHour: used(90) })])).toBe('b');
    expect(choose([refused])).toBeNull();
    expect(choose([key('a', { exhaustedUntil: EARLIER })])).toBe('a');
  });

  it('counts a model’s own window for that model only', () => {
    const a = key('a', { models: [{ name: 'Fable', ...used(100) }] });
    const b = key('b', { fiveHour: used(40), models: [{ name: 'Fable', ...used(50) }] });
    expect(choose([a, b], {}, FABLE)).toBe('b');
    expect(choose([a], {}, FABLE)).toBeNull();
    expect(keyBlockedUntil(a, FABLE, AT)).toBe(Date.parse(LATER));
    expect(choose([a, b], {}, 'claude-opus-5-6')).toBe('a');
  });

  it('leaves a key read as full, but not refused, for when no other key is left', () => {
    const full = key('a', { fiveHour: used(100) });
    expect(choose([full, key('b', { fiveHour: used(95) })], { b: 1 })).toBe('b');
    expect(choose([full])).toBe('a');
  });
});
