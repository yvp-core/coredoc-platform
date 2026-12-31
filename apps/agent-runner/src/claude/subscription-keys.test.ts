import { describe, expect, it } from 'vitest';
import {
  limitNames,
  parseSubscriptionKeys,
  planUsageOf,
  SubscriptionKeys,
  usageLimitReached,
} from './subscription-keys.js';

describe('parseSubscriptionKeys', () => {
  it('reads labelled tokens and labels a bare token by its position', () => {
    expect(parseSubscriptionKeys('alice:tok-a, tok-b ,')).toEqual([
      { label: 'alice', token: 'tok-a' },
      { label: 'key-2', token: 'tok-b' },
    ]);
  });

  it('refuses repeated labels and empty tokens', () => {
    expect(() => parseSubscriptionKeys('a:tok-a,a:tok-b')).toThrow('distinct labels');
    expect(() => parseSubscriptionKeys('a:')).toThrow('non-empty tokens');
  });
});

describe('usageLimitReached', () => {
  it.each([
    "You've hit your session limit · resets 3pm",
    "You've reached your weekly limit",
    'Claude usage limit reached',
  ])('recognises "%s"', (text) => expect(usageLimitReached(text)).toBe(true));

  it('leaves a brief rate limit to the ordinary retry', () => {
    expect(usageLimitReached('API Error: Request rejected (429) · rate limit')).toBe(false);
  });
});

const HOUR = 3_600_000;
const keys = (now: () => number) =>
  new SubscriptionKeys(
    [
      { label: 'a', token: 'tok-a' },
      { label: 'b', token: 'tok-b' },
    ],
    now,
  );

describe('SubscriptionKeys', () => {
  it('uses the least used key, which moves as usage is read', () => {
    const now = 1_000_000;
    const pool = keys(() => now);
    const resetsAt = new Date(now + HOUR).toISOString();
    pool.recordUsage('a', { fiveHour: { utilization: 40, resetsAt } });
    expect(pool.current()?.label).toBe('b');
    pool.recordUsage('b', { sevenDay: { utilization: 60, resetsAt } });
    expect(pool.current()?.label).toBe('a');
  });

  describe('what the token’s runners know together', () => {
    const free = { active: false, exhaustedUntil: null, fiveHour: null, sevenDay: null, checkedAt: null };

    it('does not make this runner forget, or stop reporting, a key it was refused itself', () => {
      const now = 1_000_000;
      const pool = keys(() => now);
      pool.markExhausted('a', now + HOUR);
      pool.recordShared([
        { ...free, label: 'a' },
        { ...free, label: 'b' },
      ]);

      expect(pool.report()[0]).toMatchObject({ label: 'a', exhaustedUntil: new Date(now + HOUR).toISOString() });
      expect(pool.current()?.label).toBe('b');
    });

    it('is not reported back as this runner’s own, so a later reading can lift another runner’s limit', () => {
      let now = 1_000_000;
      const pool = keys(() => now);
      pool.recordShared([{ ...free, label: 'a', exhaustedUntil: new Date(now + 5 * HOUR).toISOString() }]);
      now += HOUR;
      pool.recordUsage('a', { fiveHour: { utilization: 5, resetsAt: new Date(now + HOUR).toISOString() } });

      expect(pool.report()[0]).toMatchObject({ label: 'a', exhaustedUntil: null, fiveHour: { utilization: 5 } });
    });

    it('says when a key is back that this runner was never refused', () => {
      const now = 1_000_000;
      const pool = keys(() => now);
      const until = (hours: number) => new Date(now + hours * HOUR).toISOString();
      pool.markExhausted('a', now + 3 * HOUR);
      pool.recordShared([
        { ...free, label: 'a' },
        { ...free, label: 'b', exhaustedUntil: until(2) },
      ]);
      expect(pool.nextResetAt()).toEqual(new Date(now + 2 * HOUR));
    });
  });

  it('sets an exhausted key aside, and returns to it once its limit resets', () => {
    let now = 1_000_000;
    const pool = keys(() => now);
    expect(pool.current()?.label).toBe('a');

    pool.markExhausted('a', now + HOUR);
    expect(pool.current()?.label).toBe('b');
    pool.markExhausted('b', now + 2 * HOUR);
    expect(pool.current()).toBeNull();
    expect(pool.nextResetAt()).toEqual(new Date(1_000_000 + HOUR));

    now += HOUR;
    expect(pool.current()?.label).toBe('a');
    expect(pool.report()[0]).toMatchObject({ label: 'a', active: true, exhaustedUntil: null });
  });

  it('keeps a key aside until its other full window resets too', () => {
    const now = 1_000_000;
    const pool = keys(() => now);
    const weekly = new Date(now + 30 * HOUR).toISOString();
    pool.recordUsage('a', { sevenDay: { utilization: 100, resetsAt: weekly } });
    pool.markExhausted('a', now + HOUR);

    expect(pool.report()[0]).toMatchObject({ label: 'a', exhaustedUntil: weekly });
  });

  it('does not hold a key for a window that is only nearly full', () => {
    const now = 1_000_000;
    const pool = keys(() => now);
    pool.recordRateLimit('a', {
      status: 'allowed_warning',
      rateLimitType: 'seven_day',
      utilization: 0.996,
      resetsAt: (now + 30 * HOUR) / 1000,
    });
    pool.markExhausted('a', now + HOUR);

    // With the moment it learned of the limit: the server orders it against other processes' readings by that.
    expect(pool.report()[0]).toMatchObject({
      label: 'a',
      exhaustedUntil: new Date(now + HOUR).toISOString(),
      exhaustedSince: new Date(now).toISOString(),
    });
  });

  it('takes the reset time from the full window when the stream gave none, else waits an hour', () => {
    const now = 1_000_000;
    const pool = keys(() => now);
    const resetsAt = new Date(now + 3 * HOUR).toISOString();
    pool.recordUsage('a', { fiveHour: { utilization: 40, resetsAt: null }, sevenDay: { utilization: 100, resetsAt } });
    pool.markExhausted('a', null);
    pool.markExhausted('b', null);

    expect(pool.report()).toMatchObject([
      { label: 'a', exhaustedUntil: resetsAt, fiveHour: { utilization: 40 }, sevenDay: { utilization: 100 } },
      { label: 'b', exhaustedUntil: new Date(now + HOUR).toISOString(), fiveHour: null, checkedAt: null },
    ]);
  });

  it("records the stream's window as a percentage with its reset time", () => {
    const pool = keys(() => 1_000_000);
    pool.recordRateLimit('a', {
      status: 'allowed_warning',
      rateLimitType: 'seven_day',
      utilization: 0.82,
      resetsAt: 2_000,
    });

    expect(pool.report()[0]).toMatchObject({
      sevenDay: { utilization: 82, resetsAt: new Date(2_000_000).toISOString() },
      fiveHour: null,
    });
  });
});

describe('a model’s own limit', () => {
  const FABLE = 'claude-fable-5-2';
  const OPUS = 'claude-opus-5-5';

  it('sets the key aside for the refused model only, until that model’s window resets', () => {
    let now = 1_000_000;
    const pool = keys(() => now);
    pool.markExhausted('a', now + 90 * HOUR, "You've hit your Fable limit · resets Dec 13, 8am (UTC).", FABLE);

    expect(pool.current(FABLE)?.label).toBe('b');
    expect(pool.current(OPUS)?.label).toBe('a');
    expect(pool.report()[0]).toMatchObject({
      exhaustedUntil: null,
      models: [{ name: 'Fable', utilization: 100, resetsAt: new Date(now + 90 * HOUR).toISOString() }],
    });

    pool.markExhausted('b', null, "You've hit your Fable limit", FABLE);
    expect(pool.current(FABLE)).toBeNull();
    // The second gave no reset time: an hour, as for a whole key.
    expect(pool.nextResetAt(FABLE)).toEqual(new Date(now + HOUR));
    expect(pool.nextResetAt(OPUS)).toBeNull();

    now += 91 * HOUR;
    expect(pool.current(FABLE)?.label).toBe('a');
  });

  it('sets the whole key aside when the refusal names something other than the session’s model', () => {
    const pool = keys(() => 1_000_000);
    pool.markExhausted('a', null, "You've hit your Opus limit", FABLE);

    expect(pool.current(FABLE)?.label).toBe('b');
    expect(pool.current(OPUS)?.label).toBe('b');
  });

  it('reads every window of the event with its figure, and a refused one as full', () => {
    const pool = keys(() => 1_000_000);
    // As Claude Code 2.1.340 sends it for a Fable session.
    const info = {
      status: 'allowed',
      rateLimitType: 'five_hour',
      resetsAt: 1_796_829_000,
      unifiedWindows: {
        five_hour: { utilization: 0.5, resetsAt: 1_796_829_000, status: 'allowed' },
        seven_day: { utilization: 0.53, resetsAt: 1_797_055_200, status: 'allowed' },
        seven_day_overage_included: { resetsAt: 1_797_055_200, status: 'rejected' },
      },
    } as const;
    pool.recordRateLimit('a', info, FABLE);

    expect(pool.report()[0]).toMatchObject({
      fiveHour: { utilization: 50, resetsAt: new Date(1_796_829_000_000).toISOString() },
      sevenDay: { utilization: 53 },
      models: [{ name: 'Fable', utilization: 100, resetsAt: new Date(1_797_055_200_000).toISOString() }],
    });
    expect(pool.current(FABLE)?.label).toBe('b');
  });

  it('records a session or weekly refusal in the plan’s own window', () => {
    const pool = keys(() => 1_000_000);
    pool.markExhausted('a', null, "You've hit your session limit");
    pool.markExhausted('b', null, "You've reached your weekly limit");

    expect(pool.report()).toMatchObject([
      { fiveHour: { utilization: 100 }, sevenDay: null, models: [] },
      { fiveHour: null, sevenDay: { utilization: 100 }, models: [] },
    ]);
  });

  it('names a warning’s window by the event, else by the session’s model', () => {
    const pool = keys(() => 1_000_000);
    pool.recordRateLimit('a', { status: 'allowed_warning', rateLimitType: 'seven_day_opus', utilization: 0.8 });
    pool.recordRateLimit(
      'a',
      { status: 'allowed_warning', rateLimitType: 'seven_day_overage_included', utilization: 0.9 },
      'claude-fable-5-2',
    );

    expect(pool.report()[0]?.models).toEqual([
      { name: 'Opus', utilization: 80, resetsAt: null },
      { name: 'Fable', utilization: 90, resetsAt: null },
    ]);
  });

  it('on a fallback, does not take a full window with no model named for the session’s model', () => {
    const pool = keys(() => 1_000_000);
    const unnamed = { rateLimitType: 'seven_day_overage_included' } as const;
    pool.recordRateLimit('a', { status: 'allowed_warning', ...unnamed, utilization: 0.9 }, FABLE, true);
    expect(pool.report()[0]?.models).toEqual([{ name: 'Fable', utilization: 90, resetsAt: null }]);

    // A helper that names the model the session fell back from was refused: this is that model's window.
    pool.recordRateLimit('a', { status: 'rejected', ...unnamed }, FABLE, true);
    pool.recordRateLimit('a', { status: 'allowed_warning', ...unnamed, utilization: 1 }, FABLE, true);
    expect(pool.report()[0]?.models).toEqual([{ name: 'Fable', utilization: 90, resetsAt: null }]);
    pool.markExhausted('b', 1_000_000 + HOUR);
    expect(pool.current(FABLE)?.label).toBe('a');

    // A window the event names is recorded as it is, and so is the session's own off a fallback.
    pool.recordRateLimit('a', { status: 'rejected', rateLimitType: 'seven_day_opus' }, FABLE, true);
    pool.recordRateLimit('b', { status: 'rejected', ...unnamed }, FABLE);
    expect(pool.report()[0]?.models).toContainEqual({ name: 'Opus', utilization: 100, resetsAt: null });
    expect(pool.report()[1]?.models).toEqual([{ name: 'Fable', utilization: 100, resetsAt: null }]);
  });
});

describe('limitNames', () => {
  it('is true only for a refusal about the window of that model’s family', () => {
    expect(limitNames("You've hit your Opus limit · resets Monday", 'claude-opus-5-5')).toBe(true);
    expect(limitNames("You've reached your opus limit", 'claude-opus-5-6')).toBe(true);
    expect(limitNames("You've hit your Opus limit", 'claude-sonnet-5-5')).toBe(false);
    expect(limitNames("You've hit your session limit · resets 3pm", 'claude-opus-5-5')).toBe(false);
    expect(limitNames("You've hit your Opus limit", 'opus')).toBe(false);
    expect(limitNames("You've hit your Opus limit", undefined)).toBe(false);
  });
});

describe('planUsageOf', () => {
  it('keeps each model’s window under the name the plan gives it', () => {
    expect(
      planUsageOf({
        rate_limits: { model_scoped: [{ display_name: 'Fable', utilization: 63, resets_at: '2026-12-13T08:00:00Z' }] },
      }),
    ).toEqual({
      fiveHour: null,
      sevenDay: null,
      models: [{ name: 'Fable', utilization: 63, resetsAt: '2026-12-13T08:00:00.000Z' }],
    });
  });

  it('keeps the five-hour and seven-day windows, and is null without plan limits', () => {
    expect(
      planUsageOf({
        rate_limits: { five_hour: { utilization: 12.5, resets_at: '2026-11-17T18:00:00+00:00' }, seven_day: null },
      }),
    ).toEqual({ fiveHour: { utilization: 12.5, resetsAt: '2026-11-17T18:00:00.000Z' }, sevenDay: null });
    expect(planUsageOf({ rate_limits: null })).toBeNull();
  });
});
