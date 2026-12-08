import { createHash, randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { documentImageType, MAX_DOCUMENT_IMAGE_BYTES, MAX_STATE_ARCHIVE_BYTES } from '@coredoc/core/agent-runner';
import { PrismaService } from '../../database/prisma.service.js';
import {
  CLOUD_AGENT_RUN_ARCHIVE_STORE,
  type CloudAgentRunArchiveStore,
  documentImageKey,
  stateArchiveKey,
} from './cloud-agent-run-archive.store.js';
import { CLOUD_AGENT_RUN_REPORT_CAPS, chargeReport, DEFAULT_REPORT_CAPS, type ReportCaps } from './report-limits.js';
import { CloudAgentRunErrorCode, cloudAgentRunError, RunFailureCode } from './run-states.js';
import { CLOUD_AGENT_RUNS_CLOCK, type Clock, systemClock } from './run-store.js';
import { failRun, lockRun } from './run-transitions.js';
import { type FencedTurn, fenceLiveTurn, fenceTurn, type TurnLease } from './turn-lease.js';

/** A turn's state archive, moved between the runner and object storage under the live lease. */
@Injectable()
export class CloudAgentTurnArchiveService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOUD_AGENT_RUN_ARCHIVE_STORE) private readonly archives: CloudAgentRunArchiveStore,
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
    @Optional() @Inject(CLOUD_AGENT_RUN_REPORT_CAPS) private readonly caps: ReportCaps = DEFAULT_REPORT_CAPS,
  ) {}

  /**
   * Stores the turn's state archive under a new key, create-only; the run
   * adopts it when the turn completes. An archive over the cap fails the run.
   */
  async upload(lease: TurnLease, body: Buffer): Promise<{ stored: true }> {
    if (body.length > MAX_STATE_ARCHIVE_BYTES) {
      await this.prisma.$transaction(async (tx) => {
        const { turn, standing } = await fenceTurn(tx, lease, this.now());
        const run = standing === 'live' ? await lockRun(tx, lease.runner.workspaceId, turn.run_id) : null;
        if (run) await failRun(tx, run, RunFailureCode.ArchiveTooLarge, null, this.now());
      });
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.ArchiveTooLarge,
        `The state archive is larger than ${MAX_STATE_ARCHIVE_BYTES} bytes`,
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    const turn = await this.liveTurn(lease);
    const key = stateArchiveKey(lease.runner.workspaceId, turn.run_id, turn.id, randomUUID());
    await this.archives.put(key, body);
    let replaced: string | null;
    try {
      replaced = await this.prisma.$transaction(async (tx) => {
        await fenceLiveTurn(tx, lease, this.now());
        const row = await tx.cloudAgentRunTurn.findUniqueOrThrow({
          where: { id: turn.id },
          select: { stateArchiveKey: true },
        });
        await tx.cloudAgentRunTurn.update({ where: { id: turn.id }, data: { stateArchiveKey: key } });
        return row.stateArchiveKey;
      });
    } catch (error) {
      await this.archives.delete(key).catch(() => undefined);
      throw error;
    }
    // An earlier upload of the same turn, which the run never adopted.
    if (replaced) await this.archives.delete(replaced).catch(() => undefined);
    return { stored: true };
  }

  /** The run's latest state archive, for the live lease only. */
  async download(lease: TurnLease): Promise<Buffer> {
    const turn = await this.liveTurn(lease);
    const run = await this.prisma.cloudAgentRun.findFirstOrThrow({
      where: { id: turn.run_id, workspaceId: lease.runner.workspaceId },
      select: { stateArchiveKey: true },
    });
    const archive = run.stateArchiveKey ? await this.archives.get(run.stateArchiveKey) : null;
    if (!archive) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.ArchiveNotFound,
        'This run has no state archive',
        HttpStatus.NOT_FOUND,
      );
    }
    return archive;
  }

  /**
   * An image a result's document shows, kept under the run and its content hash; a document version
   * adopts it by naming it. Nothing the runner says about it is taken on trust.
   */
  async uploadImage(lease: TurnLease, sha256: string, body: Buffer): Promise<{ stored: true }> {
    const contentType = documentImageType(body);
    const problem =
      body.length > MAX_DOCUMENT_IMAGE_BYTES
        ? `An image holds at most ${MAX_DOCUMENT_IMAGE_BYTES} bytes`
        : !contentType
          ? 'An image is a PNG, a JPEG or a WebP by its content'
          : createHash('sha256').update(body).digest('hex') !== sha256
            ? 'The image is not the content its hash names'
            : null;
    if (problem) throw cloudAgentRunError(CloudAgentRunErrorCode.InvalidReport, problem, HttpStatus.BAD_REQUEST);
    const turn = await this.liveTurn(lease);
    const key = documentImageKey(lease.runner.workspaceId, turn.run_id, sha256);
    // Held already, by a retried turn or an earlier submit: nothing is stored, so nothing is counted.
    if ((await this.archives.list(key)).includes(key)) return { stored: true };
    const over = await this.prisma.$transaction(async (tx) =>
      chargeReport(tx, await fenceLiveTurn(tx, lease, this.now()), { images: 1 }, this.caps, this.now()),
    );
    if (over) {
      throw cloudAgentRunError(
        CloudAgentRunErrorCode.InvalidReport,
        `A turn uploads at most ${this.caps.images} document images; the run has failed`,
        HttpStatus.BAD_REQUEST,
      );
    }
    try {
      await this.archives.putImage(key, body, contentType!);
    } catch (error) {
      // Nothing was stored, so the count is given back: a runner retrying through a storage outage must not fail the run.
      await this.prisma.cloudAgentRunTurn.update({
        where: { id: turn.id },
        data: { reportedImages: { decrement: 1 } },
      });
      throw error;
    }
    return { stored: true };
  }

  private liveTurn(lease: TurnLease): Promise<FencedTurn> {
    return this.prisma.$transaction((tx) => fenceLiveTurn(tx, lease, this.now()));
  }
}
