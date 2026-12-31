import {
  MAX_MODEL_WINDOWS,
  type RunnerStartupProblem,
  type RunnerStartupProblemCode,
  type RunnerVersions,
  type SubscriptionKeyStatus,
} from '@coredoc/core/agent-runner';
import { redactSecrets } from '@coredoc/core/utils';
import type { PrismaService } from '../../database/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { RUNNER_STARTUP_PROBLEM_TEXT, type RunnerSeenAction } from './run-states.js';
import type { Tx } from './run-store.js';
import type { RunnerPrincipal } from './turn-lease.js';

/** The width of `agent_runner_seen.refused_reason`. */
const MAX_REFUSED_REASON = 200;

/**
 * Settings show each runner token's last successful claim or heartbeat with
 * its versions, or why it was refused or claims nothing.
 */
export async function recordRunnerSeen(
  prisma: PrismaService,
  runner: RunnerPrincipal,
  action: RunnerSeenAction,
  report: { protocolVersion: number | null; versions: RunnerVersions; refusedReason: string | null },
  at: Date,
): Promise<void> {
  const reported = report.versions.subscriptionKeys;
  if (!reported) return writeRunnerSeen(prisma, runner, action, report, at);
  // Several runner processes report under one token. A report's keys are merged into the stored
  // ones, so the read and the write are one step per token: the lock also covers the first report,
  // when there is no row to lock.
  await prisma.$transaction(async (tx) => {
    const { keys } = await lockRunnerKeys(tx, runner.tokenId, reported, at);
    await writeRunnerSeen(
      tx,
      runner,
      action,
      { ...report, versions: { ...report.versions, subscriptionKeys: keys } },
      at,
    );
  });
}

/** Takes the token's lock until the transaction ends, and merges a report into the keys stored under it. */
export async function lockRunnerKeys(
  tx: Tx,
  tokenId: string,
  reported: SubscriptionKeyStatus[],
  at: Date,
): Promise<{ versions: RunnerVersions | null; keys: StoredKeyStatus[] }> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`agent_runner_seen:${tokenId}`}, 0))`;
  const stored = await tx.agentRunnerSeen.findUnique({
    where: { serviceTokenId: tokenId },
    select: { versions: true },
  });
  const versions = (stored?.versions as RunnerVersions | undefined) ?? null;
  return { versions, keys: mergeKeyStatuses(versions?.subscriptionKeys ?? [], reported, at) };
}

async function writeRunnerSeen(
  prisma: Pick<PrismaService, 'agentRunnerSeen'>,
  runner: RunnerPrincipal,
  action: RunnerSeenAction,
  report: { protocolVersion: number | null; versions: RunnerVersions; refusedReason: string | null },
  at: Date,
): Promise<void> {
  const data = {
    lastSeenAt: at,
    lastAction: action,
    versions: report.versions as Prisma.InputJsonObject,
    refusedReason: report.refusedReason,
  };
  if (report.protocolVersion === null) {
    // Heartbeats carry no protocol version; they refresh the row the turn's claim wrote.
    await prisma.agentRunnerSeen.updateMany({
      where: { serviceTokenId: runner.tokenId, workspaceId: runner.workspaceId },
      data,
    });
    return;
  }
  const seen = { ...data, protocolVersion: report.protocolVersion };
  await prisma.agentRunnerSeen.upsert({
    where: { serviceTokenId: runner.tokenId },
    create: { serviceTokenId: runner.tokenId, workspaceId: runner.workspaceId, ...seen },
    update: seen,
  });
}

/**
 * A key's status as the token's runners know it together. Each runner process keeps what it learned
 * of a key in memory, and several report under one token: one that has just started knows nothing,
 * and its claim would otherwise wipe the usage and the limit another read. Usage and the limit are
 * each merged by their own time, in either order of arrival:
 *
 * - Usage: the side that read the key last gives the windows and `checkedAt`; a window it has not
 *   read keeps the other side's reading (the session stream reports one window at a time).
 * - The limit: a status says whether the key is at a limit as of its reading, or as of the moment
 *   its process learned of the limit (`exhaustedSince`), whichever is later. The later of the two
 *   sides decides, so a process that repeats an old refusal does not bring back a limit a later
 *   reading lifted, and a refusal never makes old usage look newly read.
 *
 * Nothing here depends on when a report arrives. A runner from before `exhaustedSince` that was
 * refused without a reading gives its limit no time: it stands only while nothing else is known.
 */
export function mergeKeyStatuses(
  stored: StoredKeyStatus[],
  reported: SubscriptionKeyStatus[],
  at: Date,
): StoredKeyStatus[] {
  const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : 0);
  const ahead = (key: SubscriptionKeyStatus | undefined) =>
    key && time(key.exhaustedUntil) > at.getTime() ? key.exhaustedUntil : null;
  return reported.map(({ exhaustedSince, ...key }) => {
    const known = stored.find((candidate) => candidate.label === key.label);
    const [newer, older] = known && time(known.checkedAt) > time(key.checkedAt) ? [known, key] : [key, known];

    // By name, as with the two windows: a model the newer side has not read keeps the other's reading.
    const models = [
      ...new Map([...(older?.models ?? []), ...(newer.models ?? [])].map((model) => [model.name, model])).values(),
    ].slice(0, MAX_MODEL_WINDOWS);

    const [reportedLimit, knownLimit] = [ahead(key), ahead(known)];
    const knownSeen = time(known?.limitSeenAt ?? known?.checkedAt);
    const reportedSeen = Math.max(time(key.checkedAt), reportedLimit ? time(exhaustedSince) : 0);
    const seen = Math.max(reportedSeen, knownSeen);
    return {
      ...key,
      fiveHour: newer.fiveHour ?? older?.fiveHour ?? null,
      sevenDay: newer.sevenDay ?? older?.sevenDay ?? null,
      ...(models.length > 0 ? { models } : {}),
      checkedAt: newer.checkedAt,
      exhaustedUntil:
        reportedSeen > knownSeen
          ? reportedLimit
          : reportedSeen < knownSeen
            ? knownLimit
            : time(reportedLimit) > time(knownLimit)
              ? reportedLimit
              : knownLimit,
      limitSeenAt: seen > 0 ? new Date(seen).toISOString() : null,
    };
  });
}

/** As the server keeps it: one time for when the limit, or its absence, was learned, from whichever process knew last. */
export type StoredKeyStatus = Omit<SubscriptionKeyStatus, 'exhaustedSince'> & { limitSeenAt?: string | null };

/**
 * The server's wording for the code, then the runner's detail with common
 * credential shapes masked, cut to fit `refused_reason`.
 */
export function startupProblemText(report: RunnerStartupProblem & { code: RunnerStartupProblemCode }): string {
  const text = RUNNER_STARTUP_PROBLEM_TEXT[report.code];
  if (!report.detail) return text;
  const room = MAX_REFUSED_REASON - text.length - 3;
  if (room < 8) return text;
  const detail = redactSecrets(report.detail);
  return `${text} (${detail.length > room ? `${detail.slice(0, room - 1)}…` : detail})`;
}
