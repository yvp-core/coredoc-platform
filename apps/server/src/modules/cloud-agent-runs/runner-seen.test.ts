import { describe, expect, it } from 'vitest';
import type { SubscriptionKeyStatus } from '@coredoc/core/agent-runner';
import { mergeKeyStatuses } from './runner-seen.js';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const fresh = (label: string): SubscriptionKeyStatus => ({
  label,
  active: true,
  exhaustedUntil: null,
  fiveHour: null,
  sevenDay: null,
  checkedAt: null,
});
const window = (utilization: number) => ({ utilization, resetsAt: '2026-12-03T14:00:00.000Z' });

describe('mergeKeyStatuses', () => {
  const atLimit: SubscriptionKeyStatus = {
    ...fresh('alpha'),
    exhaustedUntil: '2026-12-03T14:00:00.000Z',
    fiveHour: window(100),
    sevenDay: window(40),
    checkedAt: '2026-12-03T11:30:00.000Z',
  };
  const later = { ...fresh('alpha'), fiveHour: window(3), checkedAt: '2026-12-03T11:45:00.000Z' };
  const lifted = { ...later, sevenDay: window(40), limitSeenAt: later.checkedAt };

  it('keeps the usage and the limit one runner read when a runner that has just started reports', () => {
    expect(mergeKeyStatuses([atLimit], [fresh('alpha')], NOW)).toEqual([
      { ...atLimit, limitSeenAt: atLimit.checkedAt },
    ]);
  });

  it("keeps a model's window the later read did not cover, and takes the one it did", () => {
    const model = (name: string, utilization: number) => ({ name, ...window(utilization) });
    const known = { ...atLimit, models: [model('Fable', 100), model('Opus', 20)] };
    const reported = { ...later, models: [model('Opus', 35)] };

    expect(mergeKeyStatuses([known], [reported], NOW)[0]?.models).toEqual([model('Fable', 100), model('Opus', 35)]);
    expect(mergeKeyStatuses([known], [fresh('alpha')], NOW)[0]?.models).toEqual(known.models);
  });

  it('takes a later read, which lifts the limit, and keeps the window that read did not cover', () => {
    expect(mergeKeyStatuses([atLimit], [later], NOW)).toEqual([lifted]);
  });

  it('does not let an older report bring back a limit a later read lifted', () => {
    expect(mergeKeyStatuses([later], [atLimit], NOW)).toEqual([lifted]);
  });

  it('drops a limit that has passed, and a key the runner no longer has', () => {
    const after = new Date('2026-12-03T15:00:00.000Z');
    expect(mergeKeyStatuses([atLimit, fresh('gone')], [fresh('alpha')], after)).toEqual([
      { ...atLimit, exhaustedUntil: null, limitSeenAt: atLimit.checkedAt },
    ]);
  });

  describe('a process refused a session before it read anything', () => {
    const refused = {
      ...fresh('alpha'),
      exhaustedUntil: '2026-12-03T13:00:00.000Z',
      exhaustedSince: NOW.toISOString(),
    };
    const kept = { ...later, exhaustedUntil: refused.exhaustedUntil, limitSeenAt: NOW.toISOString() };
    const next = new Date(NOW.getTime() + 60_000);

    it('has its limit kept whichever report arrives first, and the usage keeps the time it was read', () => {
      expect(mergeKeyStatuses([later], [refused], NOW)).toEqual([kept]);
      expect(mergeKeyStatuses(mergeKeyStatuses([], [refused], NOW), [later], next)).toEqual([kept]);
    });

    it('does not make old usage beat a reading taken after it', () => {
      const old = { ...atLimit, exhaustedUntil: null };
      const [merged] = mergeKeyStatuses(mergeKeyStatuses([old], [refused], NOW), [later], next);
      expect(merged).toMatchObject({ fiveHour: window(3), checkedAt: later.checkedAt });
    });

    it('does not bring back, by repeating itself, a limit that a reading taken after it lifted', () => {
      const read = { ...later, checkedAt: next.toISOString() };
      const lifted = mergeKeyStatuses(mergeKeyStatuses([], [refused], NOW), [read], next);
      expect(lifted[0]?.exhaustedUntil).toBeNull();
      const repeated = mergeKeyStatuses(lifted, [refused], new Date(next.getTime() + 60_000));
      expect(repeated[0]).toMatchObject({ exhaustedUntil: null, checkedAt: read.checkedAt });
    });

    it('from a runner that does not date its limit, stands only while nothing else is known', () => {
      const { exhaustedSince: _since, ...undated } = refused;
      expect(mergeKeyStatuses([], [undated], NOW)[0]?.exhaustedUntil).toBe(refused.exhaustedUntil);
      expect(mergeKeyStatuses([later], [undated], NOW)[0]?.exhaustedUntil).toBeNull();
    });
  });
});
