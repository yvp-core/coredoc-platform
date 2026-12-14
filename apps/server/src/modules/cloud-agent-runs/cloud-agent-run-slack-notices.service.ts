import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { configFromEnv } from '../../config/app-config.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { CloudAgentRun } from '../../generated/prisma/client.js';
import { SlackClient, SlackError } from '../../libs/slack/slack-client.js';
import { runPageUrl } from './run-links.js';
import { RunEventCode, RunStatus, ServerEventType } from './run-states.js';
import { appendRunEvents, CLOUD_AGENT_RUNS_CLOCK, type Clock, systemClock } from './run-store.js';
import { lockRun } from './run-transitions.js';

export const SLACK_NOTICES = 'SLACK_NOTICES';

/** The client, and the one workspace whose runs it may send messages for. */
export interface SlackNotices {
  client: SlackClient;
  workspaceId: string;
}

const BATCH = 20;
/** A claimed message is re-claimable after this. Longer than a full batch can take: two Slack calls of 10 s per run. */
const CLAIM_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
const RETRY_MS = 60_000;

interface SlackWaiting {
  state: 'pending' | 'sent' | 'not_sent';
  attempts: number;
  nextAttemptAt: string | null;
  reason?: string;
}

const TEXTS: Record<string, string> = {
  [RunStatus.AwaitingAnswer]: 'A Coredoc agent run you started has questions and waits for your answers:',
  [RunStatus.AwaitingScopeAcceptance]:
    'A Coredoc agent run you started has a proposal and waits for you to accept it or send it back:',
};

function slackFromEnv(): SlackNotices | null {
  const slack = configFromEnv().connectors.slack;
  return slack ? { client: new SlackClient(slack.botToken), workspaceId: slack.workspaceId } : null;
}

/**
 * Tells the member who started a run, in a Slack direct message, that it waits for them. Only
 * server-owned facts go out: a fixed sentence, the issue key and the run link. Slack keeps no marker
 * to read back, so a send whose result was lost is repeated once its claim expires.
 */
@Injectable()
export class CloudAgentRunSlackNotices {
  private readonly logger = new Logger(CloudAgentRunSlackNotices.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(SLACK_NOTICES) private readonly slack: SlackNotices | null = slackFromEnv(),
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
  ) {}

  /** Never changes the run's status. */
  async sendWaiting(): Promise<void> {
    if (!this.slack) return;
    const { client, workspaceId } = this.slack;
    const at = this.now();
    const claim = new Date(at.getTime() + CLAIM_MS).toISOString();
    const due = await this.prisma.$queryRaw<Array<{ id: string; workspace_id: string }>>`
      WITH due AS (
        SELECT id FROM cloud_agent_runs
        WHERE status IN (${RunStatus.AwaitingAnswer}, ${RunStatus.AwaitingScopeAcceptance})
          AND workspace_id::text = ${workspaceId}
          AND slack_waiting->>'state' = 'pending'
          AND (slack_waiting->>'nextAttemptAt')::timestamptz <= ${at}
        ORDER BY created_at, id
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE cloud_agent_runs r
      SET slack_waiting = jsonb_set(r.slack_waiting, '{nextAttemptAt}',
                                    to_jsonb(${claim}::text))
      FROM due WHERE r.id = due.id
      RETURNING r.id, r.workspace_id`;
    for (const row of due) {
      try {
        await this.send(client, row.workspace_id, row.id, claim);
      } catch (error) {
        this.logger.error(`Could not settle the Slack message of run ${row.id}: ${(error as Error).message}`);
      }
    }
  }

  /** `claim` is this sweep's own: a wait that began since has another claim, and whoever holds that one sends it. */
  private async send(client: SlackClient, workspaceId: string, runId: string, claim: string): Promise<void> {
    const run = await this.prisma.cloudAgentRun.findFirst({ where: { id: runId, workspaceId } });
    const text = run && TEXTS[run.status];
    const waiting = run && waitingOf(run);
    if (!run?.waitingSince || !run.startedBy || !text) return;
    if (waiting?.state !== 'pending' || waiting.nextAttemptAt !== claim) return;
    await this.settle(run, await this.attempt(client, run, text));
  }

  private async attempt(client: SlackClient, run: CloudAgentRun, text: string): Promise<Partial<SlackWaiting>> {
    const member = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: run.workspaceId, userId: run.startedBy! } },
      select: { email: true },
    });
    if (!member) return { state: 'not_sent', reason: 'The member who started it is no longer in the workspace.' };
    const runUrl = await runPageUrl(this.prisma, run.workspaceId, run.id);
    try {
      const userId = await client.lookupUserByEmail(member.email);
      if (!userId)
        return { state: 'not_sent', reason: 'Slack has no user with the email of the member who started it.' };
      await client.postMessage(userId, [text, run.issueKey, runUrl].filter(Boolean).join(' '));
      return { state: 'sent' };
    } catch (error) {
      const attempts = (waitingOf(run)?.attempts ?? 0) + 1;
      const slack = error instanceof SlackError ? error : null;
      // Server-written apart from Slack's own error code, which the client restricts to [a-z_].
      const reason = slack && !slack.transient ? `Slack refused it (${slack.code}).` : 'Slack could not be reached.';
      if ((slack && !slack.transient) || attempts >= MAX_ATTEMPTS) return { state: 'not_sent', attempts, reason };
      return { attempts, reason, nextAttemptAt: new Date(this.now().getTime() + RETRY_MS).toISOString() };
    }
  }

  /** Dropped when the run stopped waiting, or waits again, since it was read: that wait has its own message. */
  private async settle(run: CloudAgentRun, patch: Partial<SlackWaiting>): Promise<void> {
    const at = this.now();
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockRun(tx, run.workspaceId, run.id);
      const current = locked && waitingOf(locked);
      if (!locked || current?.state !== 'pending') return;
      if (locked.waitingSince?.getTime() !== run.waitingSince?.getTime()) return;
      const waiting: SlackWaiting = { ...current, nextAttemptAt: null, ...patch };
      await tx.cloudAgentRun.update({ where: { id: locked.id }, data: { slackWaiting: { ...waiting } } });
      if (waiting.state === 'not_sent') {
        const text = `The Slack message that says this run waits was not sent: ${waiting.reason}`;
        await appendRunEvents(
          tx,
          { workspaceId: locked.workspaceId, runId: locked.id },
          [{ type: ServerEventType.RunEvent, payload: { code: RunEventCode.Warning, text } }],
          at,
        );
      }
    });
  }
}

function waitingOf(run: Pick<CloudAgentRun, 'slackWaiting'>): SlackWaiting | null {
  const value = run.slackWaiting;
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as unknown as SlackWaiting) : null;
}
