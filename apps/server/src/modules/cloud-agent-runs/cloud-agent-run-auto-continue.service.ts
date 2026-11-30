import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { decideAutoContinue, readAutoContinue } from './auto-continue.js';
import { CloudAgentRunDeliveryService } from './cloud-agent-run-delivery.service.js';
import { CloudAgentRunSettingsService } from './cloud-agent-run-settings.service.js';
import { CloudAgentRunService } from './cloud-agent-run.service.js';
import { RunStatus } from './run-states.js';
import { CLOUD_AGENT_RUNS_CLOCK, type Clock, systemClock } from './run-store.js';

/** A pull request nobody touched for this long is no longer polled. */
const WATCH_MS = 14 * 86_400_000;
/** One tick's GitHub reads are bounded: three per pull request of each run. */
const BATCH = 25;

/**
 * Polls the pull requests of delivered runs, as the Jira trigger polls issues: a server behind a firewall
 * receives no webhooks. A failed watched check or a review that requests changes puts the run back in its
 * final phase, at most `maxAutoContinuations` times.
 */
@Injectable()
export class CloudAgentRunAutoContinue {
  private readonly logger = new Logger(CloudAgentRunAutoContinue.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: CloudAgentRunSettingsService,
    private readonly delivery: CloudAgentRunDeliveryService,
    private readonly runs: CloudAgentRunService,
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
  ) {}

  async tick(workspaceId: string): Promise<void> {
    const settings = await this.settings.get(workspaceId);
    if (!settings.enabled) return;
    if (!settings.autoContinueOnReview && settings.autoContinueChecks.length === 0) return;
    const now = this.now();
    // Least recently checked first, so a batch of runs with nothing to do never hides the others.
    const due = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM cloud_agent_runs
      WHERE workspace_id = ${workspaceId}::uuid
        AND status = ${RunStatus.Done}
        AND finished_at >= ${new Date(now.getTime() - WATCH_MS)}
        AND pull_requests <> '[]'::jsonb
        AND COALESCE(auto_continue->>'stopped', 'false') <> 'true'
        AND COALESCE((auto_continue->>'count')::int, 0) < ${settings.maxAutoContinuations}
      ORDER BY auto_continue->>'checkedAt' NULLS FIRST, finished_at DESC
      LIMIT ${BATCH}`;
    const ids = due.map(({ id }) => id);
    if (!ids.length) return;
    // Stamped before GitHub is read, so a run that keeps failing to read does not stay first.
    await this.prisma.$executeRaw`
      UPDATE cloud_agent_runs
      SET auto_continue = jsonb_set(auto_continue, '{checkedAt}', to_jsonb(${now.toISOString()}::text))
      WHERE id = ANY(${ids}::uuid[]) AND status = ${RunStatus.Done}`;
    const delivered = await this.prisma.cloudAgentRun.findMany({ where: { id: { in: ids }, status: RunStatus.Done } });
    for (const run of delivered) {
      const state = readAutoContinue(run.autoContinue);
      if (state.stopped || state.count >= settings.maxAutoContinuations || !run.finishedAt) continue;
      try {
        const decision = decideAutoContinue({
          pulls: await this.delivery.pullSignals(run),
          checkPatterns: settings.autoContinueChecks,
          onReview: settings.autoContinueOnReview,
          state,
          deliveredAt: run.finishedAt,
          now,
        });
        if (decision.kind === 'stop') {
          await this.prisma.cloudAgentRun.updateMany({
            where: { id: run.id, status: RunStatus.Done, continuations: run.continuations },
            data: { autoContinue: { ...state, stopped: true } as unknown as Prisma.InputJsonObject },
          });
        } else if (decision.kind === 'continue') {
          await this.runs.continueAutomatically(run, decision.text, decision.state);
        }
      } catch (error) {
        this.logger.warn(`Could not check the pull requests of run ${run.id}: ${(error as Error).message}`);
      }
    }
  }
}
