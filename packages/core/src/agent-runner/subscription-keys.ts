import { modelFamily } from './manifest.js';
import type { SubscriptionKeyStatus } from './protocol.js';

type UsageWindow = SubscriptionKeyStatus['fiveHour'];

/** The name Claude gives a model's own weekly window: `claude-fable-5-2` counts against `Fable`. */
export function modelWindowName(model: string | null | undefined): string | null {
  const family = modelFamily(model);
  return family ? family.charAt(0).toUpperCase() + family.slice(1).toLowerCase() : null;
}

/** Percent used at `at`: a window past its reset has started over, and one never read counts as unused. */
export function windowUsage(window: UsageWindow | undefined, at: Date): number {
  if (!window || window.utilization === null) return 0;
  if (window.resetsAt && Date.parse(window.resetsAt) <= at.getTime()) return 0;
  return window.utilization;
}

function modelWindow(key: SubscriptionKeyStatus, model: string | null | undefined): UsageWindow | undefined {
  const name = modelWindowName(model);
  return name ? key.models?.find((window) => window.name === name) : undefined;
}

/** Epoch ms until which the key cannot run `model`: Claude refused it, or the model's own window is full. */
export function keyBlockedUntil(key: SubscriptionKeyStatus, model: string | null | undefined, at: Date): number | null {
  const own = modelWindow(key, model);
  const until = Math.max(
    key.exhaustedUntil ? Date.parse(key.exhaustedUntil) : 0,
    windowUsage(own, at) >= 100 && own?.resetsAt ? Date.parse(own.resetsAt) : 0,
  );
  return until > at.getTime() ? until : null;
}

/**
 * The key a session on `model` should run on: an idle key before one another agent uses, then the
 * least used, by the fullest of the windows the session counts against. A key read as full but not
 * refused comes last, since extra usage may still carry it. Null when every key is blocked.
 */
export function chooseSubscriptionKey<Key extends SubscriptionKeyStatus>(
  keys: readonly Key[],
  { model, inUse, at }: { model?: string | null; inUse?: ReadonlyMap<string, number>; at: Date },
): Key | null {
  const candidates = keys
    .filter((key) => keyBlockedUntil(key, model, at) === null)
    .map((key) => {
      const used = Math.max(
        windowUsage(key.fiveHour, at),
        windowUsage(key.sevenDay, at),
        windowUsage(modelWindow(key, model), at),
      );
      const agents = inUse?.get(key.label) ?? 0;
      return { key, used, agents, tier: used >= 100 ? 2 : agents > 0 ? 1 : 0 };
    });
  candidates.sort((a, b) => a.tier - b.tier || a.used - b.used || a.agents - b.agents);
  return candidates[0]?.key ?? null;
}
