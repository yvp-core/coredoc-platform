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

  it('keeps the usage and the limit one runner read when a runner that has just started reports', () => {
    expect(mergeKeyStatuses([atLimit], [fresh('alpha')], NOW)).toEqual([atLimit]);
  });

  it('takes a later read, and lets it lift the limit', () => {
    const later = { ...fresh('alpha'), fiveHour: window(3), checkedAt: '2026-12-03T11:45:00.000Z' };
    expect(mergeKeyStatuses([atLimit], [later], NOW)).toEqual([later]);
  });

  it('drops a limit that has passed, and a key the runner no longer has', () => {
    const after = new Date('2026-12-03T15:00:00.000Z');
    expect(mergeKeyStatuses([atLimit, fresh('gone')], [fresh('alpha')], after)).toEqual([
      { ...atLimit, exhaustedUntil: null },
    ]);
  });
});
