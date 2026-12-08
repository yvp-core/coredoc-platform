/**
 * Only machine-derived data (events, turns, state archives, images no document shows) is deleted;
 * human records such as runs, spec versions with their images, and answers never are.
 */
import { documentImageKey, documentImagePrefix } from './cloud-agent-run-archive.store.js';
import type { SpecContent } from './cloud-agent-run-scope.service.js';
import type { SweepDeps } from './run-limits.sweep.js';
import { SpecStatus } from './run-states.js';

export const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
const BATCH = 500;
const MAX_BATCHES = 10;

export async function pruneEndedRuns(deps: SweepDeps): Promise<void> {
  const cutoff = new Date(deps.now().getTime() - RETENTION_DAYS * DAY_MS);
  try {
    const turns = await batched(() => pruneTurns(deps, cutoff));
    const archives = await batched(() => pruneRunArchives(deps, cutoff));
    const events = await batched(() => pruneEvents(deps, cutoff));
    if (turns + archives + events > 0) {
      deps.logger.log(
        `agent run retention: deleted ${turns} turns, ${archives} run archives and ${events} events of runs ended before ${cutoff.toISOString()}`,
      );
    }
  } catch (error) {
    deps.logger.error(`Agent run retention failed: ${(error as Error).message}`);
  }
}

async function batched(purge: () => Promise<number>): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const deleted = await purge();
    total += deleted;
    if (deleted < BATCH) break;
  }
  return total;
}

/**
 * Turns go with the archives they uploaded and with the images their run uploaded that no result
 * document adopted; a turn whose objects could not be deleted waits for the next tick.
 */
async function pruneTurns(deps: SweepDeps, cutoff: Date): Promise<number> {
  const rows = await deps.prisma.$queryRaw<
    Array<{ id: string; state_archive_key: string | null; run_id: string; workspace_id: string }>
  >`
    SELECT t.id, t.state_archive_key, t.run_id, t.workspace_id
    FROM cloud_agent_run_turns t
    JOIN cloud_agent_runs r ON r.id = t.run_id
    WHERE r.finished_at < ${cutoff}
    ORDER BY t.id
    LIMIT ${BATCH}`;
  const unswept = new Set<string>();
  for (const [runId, workspaceId] of new Map(rows.map((row) => [row.run_id, row.workspace_id]))) {
    try {
      await deleteOrphanImages(deps, workspaceId, runId);
    } catch (error) {
      deps.logger.warn(`Could not delete the unused images of run ${runId}: ${(error as Error).message}`);
      unswept.add(runId);
    }
  }
  const deletable = await withArchivesDeleted(
    deps,
    rows.filter((row) => !unswept.has(row.run_id)),
  );
  if (deletable.length === 0) return 0;
  // MCP tokens a turn still owned cascade with it.
  const { count } = await deps.prisma.cloudAgentRunTurn.deleteMany({ where: { id: { in: deletable } } });
  return count;
}

/** An image a kept document shows is a human record like the document; the rest were uploaded and never adopted. */
async function deleteOrphanImages(deps: SweepDeps, workspaceId: string, runId: string): Promise<void> {
  // ponytail: the storage listing has no continuation, so this is one page: 1000 keys on S3. A run past that
  // many distinct images (ten full turns at the per-turn upload cap) leaves the rest; paging the listing is the upgrade.
  const keys = await deps.archives.list(documentImagePrefix(workspaceId, runId));
  if (keys.length === 0) return;
  const documents = await deps.prisma.cloudAgentRunSpecVersion.findMany({
    where: { workspaceId, runId, status: SpecStatus.Result },
    select: { content: true },
  });
  const adopted = new Set(
    documents
      .flatMap((document) => (document.content as unknown as SpecContent).images ?? [])
      .map((image) => documentImageKey(workspaceId, runId, image.sha256)),
  );
  for (const key of keys) if (!adopted.has(key)) await deps.archives.delete(key);
}

async function pruneRunArchives(deps: SweepDeps, cutoff: Date): Promise<number> {
  const rows = await deps.prisma.$queryRaw<Array<{ id: string; state_archive_key: string | null }>>`
    SELECT id, state_archive_key
    FROM cloud_agent_runs
    WHERE finished_at < ${cutoff} AND state_archive_key IS NOT NULL
    ORDER BY id
    LIMIT ${BATCH}`;
  const cleared = await withArchivesDeleted(deps, rows);
  if (cleared.length === 0) return 0;
  const { count } = await deps.prisma.cloudAgentRun.updateMany({
    where: { id: { in: cleared } },
    data: { stateArchiveKey: null },
  });
  return count;
}

async function pruneEvents(deps: SweepDeps, cutoff: Date): Promise<number> {
  return deps.prisma.$executeRaw`
    WITH selected AS MATERIALIZED (
      SELECT e.id
      FROM cloud_agent_run_events e
      JOIN cloud_agent_runs r ON r.id = e.run_id
      WHERE r.finished_at < ${cutoff}
      ORDER BY e.id
      LIMIT ${BATCH}
    )
    DELETE FROM cloud_agent_run_events e USING selected WHERE e.id = selected.id`;
}

async function withArchivesDeleted(
  deps: SweepDeps,
  rows: Array<{ id: string; state_archive_key: string | null }>,
): Promise<string[]> {
  const deleted: string[] = [];
  for (const row of rows) {
    try {
      if (row.state_archive_key) await deps.archives.delete(row.state_archive_key);
      deleted.push(row.id);
    } catch (error) {
      deps.logger.warn(`Could not delete state archive ${row.state_archive_key}: ${(error as Error).message}`);
    }
  }
  return deleted;
}
