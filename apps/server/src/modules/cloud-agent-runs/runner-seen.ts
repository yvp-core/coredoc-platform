import type { RunnerStartupProblem, RunnerVersions, SubscriptionKeyStatus } from '@coredoc/core/agent-runner';
import { redactSecrets } from '@coredoc/core/utils';
import type { PrismaService } from '../../database/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { RUNNER_STARTUP_PROBLEM_TEXT, type RunnerSeenAction } from './run-states.js';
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
  const stored = report.versions.subscriptionKeys
    ? await prisma.agentRunnerSeen.findUnique({
        where: { serviceTokenId: runner.tokenId },
        select: { versions: true },
      })
    : null;
  const versions = report.versions.subscriptionKeys
    ? {
        ...report.versions,
        subscriptionKeys: mergeKeyStatuses(
          (stored?.versions as RunnerVersions | undefined)?.subscriptionKeys ?? [],
          report.versions.subscriptionKeys,
          at,
        ),
      }
    : report.versions;
  const data = {
    lastSeenAt: at,
    lastAction: action,
    versions: versions as Prisma.InputJsonObject,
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
 * and its claim would otherwise wipe the usage and the limit another read. Per key, the usage read
 * last wins, and a limit still ahead stands until a report that read the key later lifts it.
 */
export function mergeKeyStatuses(
  stored: SubscriptionKeyStatus[],
  reported: SubscriptionKeyStatus[],
  at: Date,
): SubscriptionKeyStatus[] {
  const readAt = (key: SubscriptionKeyStatus) => (key.checkedAt ? Date.parse(key.checkedAt) : 0);
  const limitAt = (key: SubscriptionKeyStatus) => (key.exhaustedUntil ? Date.parse(key.exhaustedUntil) : 0);
  return reported.map((key) => {
    const known = stored.find((candidate) => candidate.label === key.label);
    if (!known) return key;
    const newer = readAt(known) > readAt(key) ? known : key;
    // The reporter cleared the limit only if it read the key after the limit was recorded.
    const limit = [key, known]
      .filter((status) => status === key || readAt(key) <= readAt(known))
      .map(limitAt)
      .filter((until) => until > at.getTime());
    return {
      ...key,
      fiveHour: newer.fiveHour,
      sevenDay: newer.sevenDay,
      checkedAt: newer.checkedAt,
      exhaustedUntil: limit.length > 0 ? new Date(Math.max(...limit)).toISOString() : null,
    };
  });
}

/**
 * The server's wording for the code, then the runner's detail with common
 * credential shapes masked, cut to fit `refused_reason`.
 */
export function startupProblemText(report: RunnerStartupProblem): string {
  const text = RUNNER_STARTUP_PROBLEM_TEXT[report.code];
  if (!report.detail) return text;
  const room = MAX_REFUSED_REASON - text.length - 3;
  if (room < 8) return text;
  const detail = redactSecrets(report.detail);
  return `${text} (${detail.length > room ? `${detail.slice(0, room - 1)}…` : detail})`;
}
