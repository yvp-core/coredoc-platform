import { describe, expect, it } from 'vitest';
import type { SubscriptionKeyStatus } from '@coredoc/core/agent-runner';
import {
  advanceAlerts,
  alertText,
  KeyAlertMode,
  type KeyAlerts,
  type PoolLimit,
  poolLimits,
  silenceAlerts,
} from './subscription-key-alerts.js';

const START = Date.parse('2026-12-03T12:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (ms = 0) => new Date(START + ms);
const RESET = at(48 * HOUR).toISOString();

const used = (utilization: number, resetsAt: string | null = RESET) => ({ utilization, resetsAt });
const key = (label: string, overrides: Partial<SubscriptionKeyStatus> = {}): SubscriptionKeyStatus => ({
  label,
  active: false,
  exhaustedUntil: null,
  fiveHour: null,
  sevenDay: null,
  checkedAt: at().toISOString(),
  ...overrides,
});
const settings = (keyAlertMode = KeyAlertMode.Average) => ({
  keyAlertMode,
  keyAlertFiveHourPercent: 80,
  keyAlertSevenDayPercent: 70,
});
const byId = (keys: SubscriptionKeyStatus[], mode?: KeyAlertMode) =>
  Object.fromEntries(poolLimits(keys, settings(mode), at()).map(({ id, used, over }) => [id, { used, over }]));

describe('poolLimits', () => {
  it('holds the mean, or the least used key, against each limit’s own percentage', () => {
    const keys = [
      key('a', { fiveHour: used(100), sevenDay: used(90) }),
      key('b', { fiveHour: used(60), sevenDay: used(40) }),
    ];
    expect(byId(keys)).toEqual({ fiveHour: { used: 80, over: true }, sevenDay: { used: 65, over: false } });
    expect(byId(keys, KeyAlertMode.Every)).toEqual({
      fiveHour: { used: 60, over: false },
      sevenDay: { used: 40, over: false },
    });
    const both = [key('a', { fiveHour: used(80) }), key('b', { fiveHour: used(95) })];
    expect(byId(both, KeyAlertMode.Every).fiveHour).toEqual({ used: 80, over: true });
  });

  it('counts a key out for the week as full under the other limits, but not the other way round', () => {
    const week = key('a', { fiveHour: used(0), sevenDay: used(100), models: [{ name: 'Fable', ...used(10) }] });
    expect(byId([week])).toMatchObject({ fiveHour: { used: 100 }, 'model:Fable': { used: 100 } });

    const hours = key('a', { fiveHour: used(100), sevenDay: used(20), exhaustedUntil: RESET });
    expect(byId([hours])).toMatchObject({ fiveHour: { used: 100 }, sevenDay: { used: 20 } });
  });

  it('has a limit per model any key reports, against the 7-day percentage', () => {
    const keys = [key('a', { models: [{ name: 'Fable', ...used(100) }] }), key('b')];
    expect(byId(keys)['model:Fable']).toEqual({ used: 50, over: false });
    expect(byId(keys.slice(0, 1))['model:Fable']).toEqual({ used: 100, over: true });
  });

  it('counts a window past its reset, and a new key, as unused: adding keys lowers the average', () => {
    expect(byId([key('a', { fiveHour: used(90, at(-MINUTE).toISOString()) })]).fiveHour.used).toBe(0);
    expect(byId([key('a', { fiveHour: used(90) }), key('new', { checkedAt: null })]).fiveHour.used).toBe(45);
    expect(poolLimits([], settings(), at())).toEqual([]);
  });
});

describe('advanceAlerts', () => {
  const limit = (id: string, over = true): PoolLimit => ({ id, name: id, used: 90, threshold: 80, over });
  /** Sweeps at the given time, returning the ids a message is due for. */
  const sweeper = () => {
    let stored: KeyAlerts | null = null;
    return {
      get stored() {
        return stored;
      },
      sweep(ms: number, ...limits: PoolLimit[]) {
        const { alerts, due } = advanceAlerts(stored, limits, at(ms));
        stored = alerts;
        return due.map(({ id }) => id);
      },
      accept(ms: number) {
        stored = silenceAlerts(stored!, 'u1', at(ms));
      },
    };
  };

  it('sends at the crossing and every ten minutes until the limit is under the percentage', () => {
    const alerts = sweeper();
    expect(alerts.sweep(0, limit('fiveHour', false))).toEqual([]);
    expect(alerts.stored).toBeNull();
    expect(alerts.sweep(MINUTE, limit('fiveHour'))).toEqual(['fiveHour']);
    expect(alerts.sweep(6 * MINUTE, limit('fiveHour'))).toEqual([]);
    // The minute sweep fired a moment early.
    expect(alerts.sweep(11 * MINUTE - 40, limit('fiveHour'))).toEqual(['fiveHour']);
    expect(alerts.sweep(21 * MINUTE, limit('fiveHour', false))).toEqual([]);
    expect(alerts.stored).toBeNull();
    expect(alerts.sweep(22 * MINUTE, limit('fiveHour'))).toEqual(['fiveHour']);
  });

  it('does not send more often for a limit that moves around the percentage', () => {
    const alerts = sweeper();
    alerts.sweep(0, limit('fiveHour'));
    alerts.sweep(MINUTE, limit('fiveHour', false));
    expect(alerts.sweep(2 * MINUTE, limit('fiveHour'))).toEqual([]);
    expect(alerts.sweep(10 * MINUTE, limit('fiveHour'))).toEqual(['fiveHour']);
  });

  it('is silent for seven hours once accepted, also over a drop, and then resumes', () => {
    const alerts = sweeper();
    alerts.sweep(0, limit('fiveHour'));
    alerts.accept(5 * MINUTE);
    expect(alerts.sweep(HOUR, limit('fiveHour'))).toEqual([]);
    expect(alerts.sweep(2 * HOUR, limit('fiveHour', false))).toEqual([]);
    expect(alerts.sweep(7 * HOUR + 4 * MINUTE, limit('fiveHour'))).toEqual([]);
    expect(alerts.sweep(7 * HOUR + 5 * MINUTE, limit('fiveHour'))).toEqual(['fiveHour']);
    expect(alerts.stored?.limits.fiveHour).toMatchObject({ silencedUntil: null, acceptedBy: null });
  });

  it('still sends for a limit that crosses after another was accepted', () => {
    const alerts = sweeper();
    alerts.sweep(0, limit('fiveHour'));
    alerts.accept(MINUTE);
    expect(alerts.sweep(HOUR, limit('fiveHour'), limit('model:Fable'))).toEqual(['model:Fable']);
  });

  it('accepting again does not lengthen a silence', () => {
    const alerts = sweeper();
    alerts.sweep(0, limit('fiveHour'));
    alerts.accept(0);
    const until = alerts.stored?.limits.fiveHour?.silencedUntil;
    alerts.accept(3 * HOUR);
    expect(alerts.stored?.limits.fiveHour?.silencedUntil).toBe(until);
  });
});

describe('alertText', () => {
  it('names the limits, every key, what to do and where to accept, and lets no label become a mention', () => {
    const keys = [
      key('alpha', { fiveHour: used(91.6), sevenDay: used(40, null), models: [{ name: 'Fable', ...used(20) }] }),
      key('<!channel>', { checkedAt: null }),
    ];
    const due = [{ id: 'fiveHour', name: '5-hour', used: 84.9, threshold: 80, over: true }];
    const params = { due, keys, runner: 'prod', url: 'https://coredoc.example.test/w/acme/key-alerts', at: at() };
    const text = alertText({ ...params, mode: KeyAlertMode.Average });

    expect(text.split('\n')).toEqual([
      'Claude subscription keys of agent runner "prod" are close to their usage limits. Add keys to the pool.',
      '*5-hour limit*: 84% used on average (alert at 80%)',
      `• alpha: 5-hour 91% (resets <!date^${Date.parse(RESET) / 1000}^{date_short_pretty} {time}|2026-12-05 12:00 UTC>) · 7-day 40% · Fable 20% (resets <!date^${Date.parse(RESET) / 1000}^{date_short_pretty} {time}|2026-12-05 12:00 UTC>)`,
      '• &lt;!channel&gt;: not read yet',
      'Accept, to silence this for 7 hours: https://coredoc.example.test/w/acme/key-alerts',
    ]);
    expect(alertText({ ...params, mode: KeyAlertMode.Every })).toContain('every key is at 84% or more (alert at 80%)');
  });
});
