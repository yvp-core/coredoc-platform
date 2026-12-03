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
  const reported = report.versions.subscriptionKeys;
  if (!reported) return writeRunnerSeen(prisma, runner, action, report, at);
  // Several runner processes report under one token. A report's keys are merged into the stored
  // ones, so the read and the write are one step per token: the lock also covers the first report,
  // when there is no row to lock.
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`agent_runner_seen:${runner.tokenId}`}, 0))`;
    const stored = await tx.agentRunnerSeen.findUnique({
      where: { serviceTokenId: runner.tokenId },
      select: { versions: true },
    });
    const known = (stored?.versions as RunnerVersions | undefined)?.subscriptionKeys ?? [];
    const versions = { ...report.versions, subscriptionKeys: mergeKeyStatuses(known, reported, at) };
    await writeRunnerSeen(tx, runner, action, { ...report, versions }, at);
  });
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
 * and its claim would otherwise wipe the usage and the limit another read. Per key, the side that
 * read the key last is believed, in either order of arrival: its limit, and its usage windows, where
 * a window it has not read keeps the other side's reading (the session stream reports one window at
 * a time). A process refused a session before it read anything reports a limit with no reading:
 * the server dates it on arrival, and it holds while that process keeps reporting it.
 */
export function mergeKeyStatuses(
  stored: SubscriptionKeyStatus[],
  reported: SubscriptionKeyStatus[],
  at: Date,
): SubscriptionKeyStatus[] {
  const readAt = (key: SubscriptionKeyStatus) => (key.checkedAt ? Date.parse(key.checkedAt) : 0);
  const limitAt = (key: SubscriptionKeyStatus) => (key.exhaustedUntil ? Date.parse(key.exhaustedUntil) : 0);
  return reported.map((report) => {
    // A limit with no reading is a session refused just now: dated by its arrival, so that it is
    // ordered against the readings of other processes like any other news.
    const key =
      report.checkedAt === null && limitAt(report) > at.getTime() ? { ...report, checkedAt: at.toISOString() } : report;
    const known = stored.find((candidate) => candidate.label === key.label);
    if (!known) return key;
    const [newer, older] = readAt(known) > readAt(key) ? [known, key] : [key, known];
    const limit = [newer, ...(readAt(key) === readAt(known) ? [older] : [])]
      .map(limitAt)
      .filter((until) => until > at.getTime());
    return {
      ...key,
      fiveHour: newer.fiveHour ?? older.fiveHour,
      sevenDay: newer.sevenDay ?? older.sevenDay,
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
