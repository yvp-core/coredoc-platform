import { HttpStatus, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { INTENT_CONFIG, type IntentConfig, configFromEnv } from '../../config/app-config.js';
import { PrismaService } from '../../database/prisma.service.js';
import { visibleItems } from '../intent/intent-access.js';
import { isIntentEnabled } from '../intent/intent-enabled.guard.js';
import {
  CLOUD_AGENT_RUN_ARCHIVE_STORE,
  type CloudAgentRunArchiveStore,
  documentImageKey,
} from './cloud-agent-run-archive.store.js';
import type { SpecContent } from './cloud-agent-run-scope.service.js';
import { CloudAgentRunErrorCode, cloudAgentRunError, RunPhase, SpecStatus } from './run-states.js';
import { findTranscript, MAX_TRANSCRIPT_BYTES, redactTranscript, transcriptPage } from './run-transcript.js';
import { firstPhase, sessionIdOf, workflowOf } from './run-workflow.js';

interface ActivityRow {
  turn_id: string | null;
  type: string;
  server: string | null;
  name: string | null;
  is_error: boolean | null;
  count: number;
}

/** Each list is capped; a run that read more shows the first ones it read. */
const MAX_INTENT_REFS = 100;

/** An item deleted since keeps only its id. */
export interface IntentRef {
  id: string;
  title: string | null;
  kind: string | null;
  authority: 'candidate' | 'accepted' | 'rejected' | 'superseded' | null;
  /** Null for an item on the product root. */
  location: string | null;
}

export interface TranscriptDownload {
  phase: string;
  filename: string;
  stream: Readable;
}

@Injectable()
export class CloudAgentRunActivityService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOUD_AGENT_RUN_ARCHIVE_STORE) private readonly archives: CloudAgentRunArchiveStore,
    @Optional() @Inject(INTENT_CONFIG) private readonly intent: IntentConfig = configFromEnv().intent,
  ) {}

  /** `actorRole` is the reader's workspace role: intent items show only to those intent is on for. */
  async activity(workspaceId: string, runId: string, actorRole: string | undefined) {
    const run = await this.prisma.cloudAgentRun.findFirst({ where: { id: runId, workspaceId }, select: { id: true } });
    if (!run) throw runNotFound();
    const turns = await this.prisma.cloudAgentRunTurn.findMany({
      where: { runId, workspaceId },
      orderBy: { ordinal: 'asc' },
      select: {
        id: true,
        ordinal: true,
        kind: true,
        state: true,
        outcome: true,
        claimedAt: true,
        completedAt: true,
        spendUsd: true,
      },
    });
    // Truncated payloads keep only a preview, so they carry no name and are not counted.
    const rows = await this.prisma.$queryRaw<ActivityRow[]>`
      SELECT turn_id::text AS turn_id, type, payload->>'server' AS server, payload->>'name' AS name,
             (payload->>'isError')::boolean AS is_error, count(*)::int AS count
      FROM cloud_agent_run_events
      WHERE run_id = ${runId}::uuid AND workspace_id = ${workspaceId}::uuid
        AND type IN ('tool', 'skill') AND payload->>'name' IS NOT NULL
      GROUP BY 1, 2, 3, 4, 5`;

    const perTurn = new Map<string, { toolCalls: number; failedToolCalls: number }>();
    const skills = new Map<string, number>();
    const tools = new Map<string, { name: string; server: string | null; count: number }>();
    for (const row of rows) {
      if (!row.name) continue;
      if (row.type === 'skill') {
        skills.set(row.name, (skills.get(row.name) ?? 0) + row.count);
        continue;
      }
      const key = `${row.server ?? ''}\u0000${row.name}`;
      const tool = tools.get(key) ?? { name: row.name, server: row.server, count: 0 };
      tool.count += row.count;
      tools.set(key, tool);
      if (!row.turn_id) continue;
      const turn = perTurn.get(row.turn_id) ?? { toolCalls: 0, failedToolCalls: 0 };
      turn.toolCalls += row.count;
      if (row.is_error) turn.failedToolCalls += row.count;
      perTurn.set(row.turn_id, turn);
    }
    const intent = (await isIntentEnabled(this.prisma, workspaceId, actorRole, this.intent))
      ? await this.intentRefs(workspaceId, runId)
      : { read: [], proposed: [] };
    const byCount = <T extends { name: string; count: number }>(a: T, b: T) =>
      b.count - a.count || a.name.localeCompare(b.name);

    return {
      turns: turns.map((turn) => ({
        id: turn.id,
        ordinal: turn.ordinal,
        kind: turn.kind,
        state: turn.state,
        outcome: turn.outcome,
        startedAt: turn.claimedAt?.toISOString() ?? null,
        endedAt: turn.completedAt?.toISOString() ?? null,
        durationSeconds:
          turn.claimedAt && turn.completedAt
            ? Math.max(0, Math.round((turn.completedAt.getTime() - turn.claimedAt.getTime()) / 1000))
            : null,
        spendUsd: turn.spendUsd,
        toolCalls: perTurn.get(turn.id)?.toolCalls ?? 0,
        failedToolCalls: perTurn.get(turn.id)?.failedToolCalls ?? 0,
      })),
      skills: [...skills].map(([name, count]) => ({ name, count })).sort(byCount),
      tools: [...tools.values()].sort(byCount),
      intent,
    };
  }

  /**
   * Proposed comes from the items' `run` source, which outlives the run's events; read is still
   * the events. A proposed item is not also listed as read.
   */
  private async intentRefs(workspaceId: string, runId: string): Promise<{ read: IntentRef[]; proposed: IntentRef[] }> {
    const sources = await this.prisma.intentItemSource.findMany({
      where: { workspaceId, kind: 'run', ref: runId, item: visibleItems() },
      select: { itemId: true },
      orderBy: { id: 'asc' },
      take: MAX_INTENT_REFS,
    });
    const proposed = new Set(sources.map((source) => source.itemId));
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT ids.id
      FROM cloud_agent_run_events e
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(e.payload->'intentIds') = 'array' THEN e.payload->'intentIds' ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS ids(id, n)
      WHERE e.run_id = ${runId}::uuid AND e.workspace_id = ${workspaceId}::uuid AND e.type = 'tool'
        AND e.payload->>'name' = 'get_intent_context'
      ORDER BY e.seq, ids.n`;
    const read = new Set<string>();
    for (const row of rows) {
      if (!proposed.has(row.id) && read.size < MAX_INTENT_REFS) read.add(row.id);
    }
    if (proposed.size === 0 && read.size === 0) return { read: [], proposed: [] };

    const items = await this.prisma.intentItem.findMany({
      where: { workspaceId, id: { in: [...proposed, ...read] }, ...visibleItems() },
      select: {
        id: true,
        title: true,
        kind: true,
        authority: true,
        domain: { select: { title: true } },
        feature: { select: { title: true } },
      },
    });
    const byId = new Map(items.map((item) => [item.id, item]));
    const ref = (id: string): IntentRef => {
      const item = byId.get(id);
      if (!item) return { id, title: null, kind: null, authority: null, location: null };
      const location = [item.domain?.title, item.feature?.title].filter(Boolean).join(' · ');
      return { id, title: item.title, kind: item.kind, authority: item.authority, location: location || null };
    };
    return { read: [...read].map(ref), proposed: [...proposed].map(ref) };
  }

  /**
   * `phase` is one of the workflow's phases; without it, the latest one an agent ran. Delivery has no session.
   * Archives are stored unredacted, so every line is masked on the way out.
   */
  async transcript(workspaceId: string, runId: string, phase?: string): Promise<TranscriptDownload> {
    const run = await this.prisma.cloudAgentRun.findFirst({
      where: { id: runId, workspaceId },
      select: { issueKey: true, stateArchiveKey: true, sessionIds: true, workflowShape: true },
    });
    if (!run) throw runNotFound();
    const latest = phase
      ? null
      : await this.prisma.cloudAgentRunTurn.findFirst({
          where: { runId, workspaceId, kind: { not: RunPhase.Delivery } },
          orderBy: { ordinal: 'desc' },
          select: { kind: true },
        });
    const chosen = phase ?? latest?.kind ?? firstPhase(workflowOf(run));
    const sessionId = sessionIdOf(run, chosen);
    if (!sessionId) throw transcriptNotFound(chosen);
    const abort = new AbortController();
    const body = run.stateArchiveKey ? await this.archives.getStream(run.stateArchiveKey, abort.signal) : null;
    if (!body) throw transcriptNotFound(chosen);

    const archive = Readable.from(body);
    archive.once('close', () => abort.abort());
    const found = await findTranscript(archive, sessionId);
    if (found.kind === 'missing') throw transcriptNotFound(chosen);
    if (found.kind === 'too_large') {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.TranscriptTooLarge,
        `The ${chosen} transcript is ${found.size} bytes; downloads are limited to ${MAX_TRANSCRIPT_BYTES} bytes`,
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    const name = (run.issueKey ?? `run-${runId.slice(0, 8)}`).replace(/[^A-Za-z0-9._-]/g, '_');
    const redacted = redactTranscript();
    // Ending or destroying the download releases the archive (see findTranscript).
    pipeline(found.stream, redacted).catch(() => undefined);
    return { phase: chosen, filename: `${name}-${chosen}-transcript.jsonl`, stream: redacted };
  }

  /**
   * The same transcript a page at a time, for a reader that cannot take the download.
   * ponytail: every page reads the archive again up to the transcript; cache the extracted file if paging gets slow.
   */
  async transcriptLines(workspaceId: string, runId: string, phase: string | undefined, after: number, limit: number) {
    const download = await this.transcript(workspaceId, runId, phase);
    return { phase: download.phase, ...(await transcriptPage(download.stream, after, limit)) };
  }

  /** One image a result document names, by its hash: never an object the document does not list. */
  async resultDocumentImage(workspaceId: string, runId: string, version: number, sha256: string) {
    const document = await this.prisma.cloudAgentRunSpecVersion.findFirst({
      where: { workspaceId, runId, version, status: SpecStatus.Result },
      select: { content: true },
    });
    const image = (document?.content as unknown as SpecContent | undefined)?.images?.find(
      (candidate) => candidate.sha256 === sha256,
    );
    const body = image ? await this.archives.get(documentImageKey(workspaceId, runId, image.sha256)) : null;
    if (!image || !body) throw new NotFoundException('This document has no such image');
    return { contentType: image.contentType, body };
  }
}

function runNotFound() {
  return cloudAgentRunError(CloudAgentRunErrorCode.RunNotFound, 'Agent run not found', HttpStatus.NOT_FOUND);
}

function transcriptNotFound(phase: string) {
  return cloudAgentRunError(
    CloudAgentRunErrorCode.TranscriptNotFound,
    `This run has no saved ${phase} transcript`,
    HttpStatus.NOT_FOUND,
  );
}
