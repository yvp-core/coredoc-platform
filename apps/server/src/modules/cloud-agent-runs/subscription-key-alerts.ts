import { type SubscriptionKeyStatus, windowUsage } from '@coredoc/core/agent-runner';

export enum KeyAlertMode {
  /** The mean usage of the token's keys reaches the percentage. */
  Average = 'average',
  /** Each of the token's keys has reached the percentage. */
  Every = 'every',
}

export const ALERT_REPEAT_MS = 10 * 60_000;
export const ALERT_SILENCE_MS = 7 * 60 * 60_000;
/** The sweep runs every minute, not to the millisecond: without this a repeat slips to the 11th minute. */
const TICK_SLACK_MS = 30_000;

export interface KeyAlertSettings {
  keyAlertMode: string;
  keyAlertFiveHourPercent: number;
  keyAlertSevenDayPercent: number;
}

/** One usage limit of a token's keys together, held against the alert percentage. */
export interface PoolLimit {
  id: string;
  name: string;
  /** The mean usage, or under `every` the usage of the least used key. */
  used: number;
  threshold: number;
  over: boolean;
}

interface LimitAlert {
  /** Null once the limit is under the percentage again, while the last message or a silence still counts. */
  since: string | null;
  sentAt: string | null;
  silencedUntil: string | null;
  acceptedBy: string | null;
}

/** Stored as `agent_runner_seen.key_alerts`; `limits` by `PoolLimit.id`. */
export interface KeyAlerts {
  limits: Record<string, LimitAlert>;
  sendError: string | null;
}

export function poolLimits(keys: SubscriptionKeyStatus[], settings: KeyAlertSettings, at: Date): PoolLimit[] {
  if (keys.length === 0) return [];
  const refused = (key: SubscriptionKeyStatus) =>
    key.exhaustedUntil !== null && Date.parse(key.exhaustedUntil) > at.getTime();
  // A key out for the week serves nothing, so it adds no room under the other limits. A full 5-hour
  // window says nothing about the week: it clears within hours.
  const outForWeek = (key: SubscriptionKeyStatus) => windowUsage(key.sevenDay, at) >= 100;
  const limit = (id: string, name: string, threshold: number, usage: (key: SubscriptionKeyStatus) => number) => {
    const each = keys.map(usage);
    const used =
      settings.keyAlertMode === KeyAlertMode.Every
        ? Math.min(...each)
        : each.reduce((sum, value) => sum + value, 0) / each.length;
    return { id, name, used, threshold, over: used >= threshold };
  };
  const models = [...new Set(keys.flatMap((key) => (key.models ?? []).map((model) => model.name)))].sort();
  return [
    limit('fiveHour', '5-hour', settings.keyAlertFiveHourPercent, (key) =>
      refused(key) || outForWeek(key) ? 100 : windowUsage(key.fiveHour, at),
    ),
    limit('sevenDay', '7-day', settings.keyAlertSevenDayPercent, (key) => windowUsage(key.sevenDay, at)),
    ...models.map((name) =>
      limit(`model:${name}`, `${name} weekly`, settings.keyAlertSevenDayPercent, (key) =>
        outForWeek(key)
          ? 100
          : windowUsage(
              key.models?.find((model) => model.name === name),
              at,
            ),
      ),
    ),
  ];
}

const ahead = (iso: string | null, at: Date) => iso !== null && Date.parse(iso) > at.getTime();
export const isSilenced = (alert: LimitAlert, at: Date) => ahead(alert.silencedUntil, at);

/** The next stored state, and the limits to send a message about now, which count as sent in it. */
export function advanceAlerts(
  stored: KeyAlerts | null,
  limits: PoolLimit[],
  at: Date,
): { alerts: KeyAlerts | null; due: PoolLimit[] } {
  const next: KeyAlerts = { limits: {}, sendError: stored?.sendError ?? null };
  const due: PoolLimit[] = [];
  const over = new Map(limits.filter((limit) => limit.over).map((limit) => [limit.id, limit]));
  for (const id of new Set([...Object.keys(stored?.limits ?? {}), ...over.keys()])) {
    const known = stored?.limits[id] ?? { since: null, sentAt: null, silencedUntil: null, acceptedBy: null };
    const recent = known.sentAt !== null && at.getTime() - Date.parse(known.sentAt) < ALERT_REPEAT_MS - TICK_SLACK_MS;
    const silenced = isSilenced(known, at);
    const limit = over.get(id);
    if (!limit) {
      if (recent || silenced) next.limits[id] = { ...known, since: null };
      continue;
    }
    const alert = { ...known, since: known.since ?? at.toISOString() };
    if (!silenced && !recent) {
      due.push(limit);
      Object.assign(alert, { sentAt: at.toISOString(), silencedUntil: null, acceptedBy: null });
    }
    next.limits[id] = alert;
  }
  return { alerts: Object.keys(next.limits).length > 0 ? next : null, due };
}

/** Silences the limits that are over now; another one that crosses later still sends. */
export function silenceAlerts(stored: KeyAlerts, userId: string, at: Date): KeyAlerts {
  const silencedUntil = new Date(at.getTime() + ALERT_SILENCE_MS).toISOString();
  return {
    ...stored,
    limits: Object.fromEntries(
      Object.entries(stored.limits).map(([id, alert]) => [
        id,
        alert.since === null || isSilenced(alert, at) ? alert : { ...alert, silencedUntil, acceptedBy: userId },
      ]),
    ),
  };
}

/** Runner-chosen text (a key label, a token name) must not become a Slack mention or link. */
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Shown in the reader's own time zone. */
const slackTime = (iso: string) =>
  `<!date^${Math.floor(Date.parse(iso) / 1000)}^{date_short_pretty} {time}|${iso.slice(0, 16).replace('T', ' ')} UTC>`;

export function alertText(params: {
  due: PoolLimit[];
  keys: SubscriptionKeyStatus[];
  mode: string;
  runner: string;
  url: string;
  at: Date;
}): string {
  const { due, keys, mode, runner, url, at } = params;
  const percent = (value: number) => `${Math.floor(value)}%`;
  const window = (name: string, value: SubscriptionKeyStatus['fiveHour']) => {
    const resets = value?.resetsAt && ahead(value.resetsAt, at) ? ` (resets ${slackTime(value.resetsAt)})` : '';
    return `${escape(name)} ${percent(windowUsage(value, at))}${resets}`;
  };
  const line = (key: SubscriptionKeyStatus) => {
    if (key.checkedAt === null && !key.fiveHour && !key.sevenDay) return `• ${escape(key.label)}: not read yet`;
    const parts = [
      window('5-hour', key.fiveHour),
      window('7-day', key.sevenDay),
      ...(key.models ?? []).map((model) => window(model.name, model)),
    ];
    return `• ${escape(key.label)}: ${parts.join(' · ')}`;
  };
  return [
    `Claude subscription keys of agent runner "${escape(runner)}" are close to their usage limits. Add keys to the pool.`,
    ...due.map(({ name, used, threshold }) =>
      mode === KeyAlertMode.Every
        ? `*${escape(name)} limit*: every key is at ${percent(used)} or more (alert at ${threshold}%)`
        : `*${escape(name)} limit*: ${percent(used)} used on average (alert at ${threshold}%)`,
    ),
    ...keys.map(line),
    `Accept, to silence this for 7 hours: ${url}`,
  ].join('\n');
}
