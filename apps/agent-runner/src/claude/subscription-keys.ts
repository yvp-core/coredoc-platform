/**
 * Development runners only: several Claude subscription tokens, used one at a time. A key that reaches
 * a plan limit is set aside until the limit resets and the next one takes over; one that reaches a
 * model's own limit is set aside for that model only.
 */
import type { SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import {
  MAX_MODEL_WINDOWS,
  MAX_SUBSCRIPTION_KEYS,
  modelFamily,
  type SubscriptionKeyStatus,
} from '@coredoc/core/agent-runner';

export interface SubscriptionKey {
  label: string;
  token: string;
}

type UsageWindow = NonNullable<SubscriptionKeyStatus['fiveHour']>;
type ModelWindow = NonNullable<SubscriptionKeyStatus['models']>[number];
export interface PlanUsage {
  fiveHour?: UsageWindow | null;
  sevenDay?: UsageWindow | null;
  /** Only the models read: the others keep what is known of them. */
  models?: ModelWindow[];
}

/** Used when a limit was reached and nothing said when it resets. */
const UNKNOWN_RESET_MS = 60 * 60_000;
/** Claude Code's wording for a reached plan limit; a brief 429 does not match. */
const LIMIT_REACHED_TEXT = /you've (hit|reached) your|usage limit|out of (extra )?usage/i;

export function usageLimitReached(text: string): boolean {
  return LIMIT_REACHED_TEXT.test(text);
}

/** "You've hit your Fable limit": the refusal names the window it is about. */
const LIMIT_NAME = /you've (?:hit|reached) your ([\w-]+) limit/i;
const titled = (name: string) => name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();

/** `claude-fable-5-2` is counted in the window Claude calls `Fable`. */
function windowOf(model: string | null | undefined): string | null {
  const family = modelFamily(model);
  return family ? titled(family) : null;
}

/** True when the refusal is about the window of `model` itself, not about the plan's or another model's. */
export function limitNames(refusal: string, model: string | null | undefined): boolean {
  const name = refusal.match(LIMIT_NAME)?.[1];
  return name !== undefined && titled(name) === windowOf(model);
}

/** The windows the settings show, out of the SDK's `/usage` answer; null when the credential has no plan limits. */
export function planUsageOf(usage: {
  rate_limits: {
    five_hour?: { utilization: number | null; resets_at: string | null } | null;
    seven_day?: { utilization: number | null; resets_at: string | null } | null;
    model_scoped?: { display_name: string; utilization: number | null; resets_at: string | null }[];
  } | null;
}): PlanUsage | null {
  if (!usage.rate_limits) return null;
  const read = (source: { utilization: number | null; resets_at: string | null }) => ({
    utilization: source.utilization === null ? null : Math.min(100, Math.max(0, source.utilization)),
    resetsAt: source.resets_at ? new Date(source.resets_at).toISOString() : null,
  });
  const { five_hour, seven_day, model_scoped } = usage.rate_limits;
  return {
    fiveHour: five_hour ? read(five_hour) : null,
    sevenDay: seven_day ? read(seven_day) : null,
    ...(model_scoped
      ? { models: model_scoped.map((row) => ({ name: row.display_name.slice(0, 40), ...read(row) })) }
      : {}),
  };
}

/** `label:token,label:token`; a bare token is labelled by its position. */
export function parseSubscriptionKeys(value: string): SubscriptionKey[] {
  const keys = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry, index) => {
      const separator = entry.indexOf(':');
      const label = separator > 0 ? entry.slice(0, separator).trim() : `key-${index + 1}`;
      return { label: label.slice(0, 40), token: separator > 0 ? entry.slice(separator + 1).trim() : entry };
    });
  if (keys.length > MAX_SUBSCRIPTION_KEYS) throw new Error(`At most ${MAX_SUBSCRIPTION_KEYS} subscription keys.`);
  if (new Set(keys.map((key) => key.label)).size !== keys.length || keys.some((key) => !key.token)) {
    throw new Error('Subscription keys need distinct labels and non-empty tokens.');
  }
  return keys;
}

interface KeyState {
  exhaustedUntil: number | null;
  exhaustedSince: number | null;
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  models: Map<string, UsageWindow>;
  checkedAt: number | null;
}

// ponytail: state lives in memory, so a restarted (or one-turn) runner rediscovers an exhausted key by
// hitting its limit once more. Persist it if runners restart often enough for that to matter.
export class SubscriptionKeys {
  private readonly states = new Map<string, KeyState>();

  constructor(
    private readonly keys: SubscriptionKey[],
    private readonly now: () => number = Date.now,
  ) {
    for (const key of keys) {
      this.states.set(key.label, {
        exhaustedUntil: null,
        exhaustedSince: null,
        fiveHour: null,
        sevenDay: null,
        models: new Map(),
        checkedAt: null,
      });
    }
  }

  /**
   * The first key not at a limit, or null when every key is. A key whose window for `model` is full
   * is passed over for that model only: it still serves the others.
   */
  current(model?: string | null): SubscriptionKey | null {
    return this.keys.find((key) => this.blockedUntil(key.label, model) === null) ?? null;
  }

  /** When the first key that cannot run `model` is usable again. */
  nextResetAt(model?: string | null): Date | null {
    const resets = this.keys.flatMap((key) => this.blockedUntil(key.label, model) ?? []);
    return resets.length > 0 ? new Date(Math.min(...resets)) : null;
  }

  private blockedUntil(label: string, model: string | null | undefined): number | null {
    const state = this.states.get(label)!;
    const family = windowOf(model);
    const own = family ? state.models.get(family) : undefined;
    const until = Math.max(
      state.exhaustedUntil ?? 0,
      (own?.utilization ?? 0) >= 100 && own?.resetsAt ? Date.parse(own.resetsAt) : 0,
    );
    return until > this.now() ? until : null;
  }

  /**
   * `refusal` is Claude Code's message. It names the window that is full, which the stream's event
   * does not always do, and gives no figure for it: a refused window is at 100%.
   */
  markExhausted(label: string, resetsAt: number | null, refusal = '', model?: string | null): void {
    const state = this.states.get(label);
    if (!state) return;
    const name = refusal.match(LIMIT_NAME)?.[1]?.toLowerCase();
    const family = windowOf(model);
    if (family && limitNames(refusal, model)) {
      // The session's own model is full, and only it: the key is not set aside. Any other name sets
      // the whole key aside, so a refusal this does not understand cannot be retried on the same key.
      const known = Date.parse(state.models.get(family)?.resetsAt ?? '');
      const until = [resetsAt, known].find((at) => at !== null && at > this.now()) ?? this.now() + UNKNOWN_RESET_MS;
      this.recordUsage(label, {
        models: [{ name: family, utilization: 100, resetsAt: new Date(until).toISOString() }],
      });
      return;
    }
    const full = (known: UsageWindow | null): UsageWindow => ({
      utilization: 100,
      resetsAt: resetsAt === null ? (known?.resetsAt ?? null) : new Date(resetsAt).toISOString(),
    });
    if (name === 'session') this.recordUsage(label, { fiveHour: full(state.fiveHour) });
    if (name === 'weekly') this.recordUsage(label, { sevenDay: full(state.sevenDay) });
    const known = [...windowsAtLimit(state), ...(resetsAt === null ? [] : [resetsAt])].filter((at) => at > this.now());
    state.exhaustedUntil = known.length > 0 ? Math.max(...known) : this.now() + UNKNOWN_RESET_MS;
    state.exhaustedSince = this.now();
  }

  recordUsage(label: string, usage: PlanUsage): void {
    const state = this.states.get(label);
    if (!state) return;
    if (usage.fiveHour !== undefined) state.fiveHour = usage.fiveHour;
    if (usage.sevenDay !== undefined) state.sevenDay = usage.sevenDay;
    for (const { name, ...window } of usage.models ?? []) state.models.set(name, window);
    state.checkedAt = this.now();
  }

  /**
   * The stream's own report, and all there is when `/usage` is unavailable (a token without the
   * profile scope). `unifiedWindows` is not in the SDK's type: Claude Code 2.1.340 sends in it every
   * window the session counts against, each with its figure, where the event itself names one window
   * and gives a figure only past a warning threshold. `model` is the session's: the window of a
   * model with its own limit (Fable) comes as `seven_day_overage_included`, with no model named.
   * `onFallback`: the session is on its phase's fallback, where a helper may still name the phase's
   * model. A full window with no model named may then be that model's, so it is not recorded.
   */
  recordRateLimit(label: string, info: SDKRateLimitInfo, model?: string | null, onFallback = false): void {
    type Source = Pick<SDKRateLimitInfo, 'status' | 'utilization' | 'resetsAt'>;
    const all = (info as { unifiedWindows?: Record<string, Source> }).unifiedWindows;
    const sources = all ?? (info.rateLimitType ? { [info.rateLimitType]: info } : {});
    const usage: PlanUsage = {};
    for (const [type, source] of Object.entries(sources)) {
      const window: UsageWindow = {
        // Reported as a fraction where `/usage` reports a percentage; a refused window has none and is full.
        utilization:
          source.status === 'rejected'
            ? 100
            : source.utilization === undefined
              ? null
              : Math.min(100, Math.max(0, source.utilization * 100)),
        resetsAt: source.resetsAt === undefined ? null : new Date(epochMs(source.resetsAt)).toISOString(),
      };
      const name =
        type === 'seven_day_opus'
          ? 'Opus'
          : type === 'seven_day_sonnet'
            ? 'Sonnet'
            : type === 'seven_day_overage_included' && !(onFallback && (window.utilization ?? 0) >= 100)
              ? windowOf(model)
              : null;
      if (type === 'five_hour') usage.fiveHour = window;
      else if (type === 'seven_day') usage.sevenDay = window;
      else if (name) usage.models = [...(usage.models ?? []), { name, ...window }];
    }
    if (Object.keys(usage).length > 0) this.recordUsage(label, usage);
  }

  report(): SubscriptionKeyStatus[] {
    const active = this.current()?.label;
    return this.keys.map(({ label }) => {
      const state = this.states.get(label)!;
      const exhausted = state.exhaustedUntil !== null && state.exhaustedUntil > this.now();
      return {
        label,
        active: label === active,
        exhaustedUntil: exhausted ? new Date(state.exhaustedUntil!).toISOString() : null,
        exhaustedSince:
          exhausted && state.exhaustedSince !== null ? new Date(state.exhaustedSince).toISOString() : null,
        fiveHour: state.fiveHour,
        sevenDay: state.sevenDay,
        models: [...state.models].slice(0, MAX_MODEL_WINDOWS).map(([name, window]) => ({ name, ...window })),
        checkedAt: state.checkedAt === null ? null : new Date(state.checkedAt).toISOString(),
      };
    });
  }
}

/** The SDK gives the reset as a Unix time in seconds. */
export function epochMs(resetsAt: number): number {
  return resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
}

function windowsAtLimit(state: KeyState): number[] {
  return [state.fiveHour, state.sevenDay].flatMap((window) =>
    (window?.utilization ?? 0) >= 100 && window?.resetsAt ? [Date.parse(window.resetsAt)] : [],
  );
}
