import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { configFromEnv } from '../../config/app-config.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { CloudAgentRun } from '../../generated/prisma/client.js';
import { SlackClient, SlackError } from '../../libs/slack/slack-client.js';
import { recordedPullRequests } from './cloud-agent-run-delivery.service.js';
import { consultantIndexes, openSlotsOutside } from './cloud-agent-run-questions.service.js';
import { runPageUrl } from './run-links.js';
import {
  isTerminalRunStatus,
  QuestionKind,
  QuestionState,
  RunEventCode,
  RunStatus,
  ServerEventType,
} from './run-states.js';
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
/** A message nobody tried to send for this long is old news: Slack was set up after the run waited or ended. */
const STALE_MS = 24 * 60 * 60_000;

interface SlackNotice {
  state: 'pending' | 'sent' | 'not_sent';
  attempts: number;
  nextAttemptAt: string | null;
  reason?: string;
}

const TEXTS: Record<string, string> = {
  [RunStatus.AwaitingAnswer]: 'A Coredoc agent run you started has questions and waits for your answers:',
  [RunStatus.AwaitingScopeAcceptance]:
    'A Coredoc agent run you started has a proposal and waits for you to accept it or send it back:',
  [RunStatus.Done]: 'A Coredoc agent run you started is done:',
  [RunStatus.Failed]: 'A Coredoc agent run you started has failed:',
};
const STATUSES = Object.keys(TEXTS);

function slackFromEnv(): SlackNotices | null {
  const slack = configFromEnv().connectors.slack;
  return slack ? { client: new SlackClient(slack.botToken), workspaceId: slack.workspaceId } : null;
}

/**
 * Tells the member who started a run, in a Slack direct message, that it waits for them or that it
 * ended. Only server-owned facts go out: a fixed sentence, the issue key, the run link and the links
 * of the pull requests the server recorded for an ended run. Slack keeps no marker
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
  async sendNotices(): Promise<void> {
    if (!this.slack) return;
    const { client, workspaceId } = this.slack;
    const at = this.now();
    const claim = new Date(at.getTime() + CLAIM_MS).toISOString();
    const due = await this.prisma.$queryRaw<Array<{ id: string; workspace_id: string; created_at: Date }>>`
      WITH due AS (
        SELECT id FROM cloud_agent_runs
        WHERE status = ANY(${STATUSES}::text[])
          AND workspace_id::text = ${workspaceId}
          AND slack_notice->>'state' = 'pending'
          AND (slack_notice->>'nextAttemptAt')::timestamptz BETWEEN ${new Date(at.getTime() - STALE_MS)} AND ${at}
        ORDER BY created_at, id
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE cloud_agent_runs r
      SET slack_notice = jsonb_set(r.slack_notice, '{nextAttemptAt}',
                                    to_jsonb(${claim}::text))
      FROM due WHERE r.id = due.id
      RETURNING r.id, r.workspace_id, r.created_at`;
    // RETURNING follows the join, not the order the runs were chosen in.
    due.sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : 1));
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
    const waiting = run && noticeOf(run);
    if (!run?.startedBy || !text) return;
    if (waiting?.state !== 'pending' || waiting.nextAttemptAt !== claim) return;
    await this.settle(run, claim, await this.attempt(client, run, text));
  }

  private async attempt(client: SlackClient, run: CloudAgentRun, text: string): Promise<Partial<SlackNotice>> {
    const member = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: run.workspaceId, userId: run.startedBy! } },
      select: { email: true, slackEmail: true },
    });
    if (!member) return { state: 'not_sent', reason: 'The member who started it is no longer in the workspace.' };
    const runUrl = await runPageUrl(this.prisma, run.workspaceId, run.id);
    try {
      const userId = await client.lookupUserByEmail(member.slackEmail ?? member.email);
      if (!userId)
        return { state: 'not_sent', reason: 'Slack has no user with the email of the member who started it.' };
      const pulls = isTerminalRunStatus(run.status) ? recordedPullRequests(run).map((pull) => pull.url) : [];
      const waiting = run.status === RunStatus.AwaitingAnswer ? await this.questionsWaiting(run) : null;
      const lines = [
        [text, run.issueKey, runUrl].filter(Boolean).join(' '),
        ...(waiting ? [waiting] : []),
        ...pulls.map((url) => `Pull request: ${url}`),
      ];
      await client.postMessage(userId, lines.join('\n'));
      return { state: 'sent' };
    } catch (error) {
      const attempts = (noticeOf(run)?.attempts ?? 0) + 1;
      const slack = error instanceof SlackError ? error : null;
      // Server-written apart from Slack's own error code, which the client restricts to [a-z_].
      const reason = slack && !slack.transient ? `Slack refused it (${slack.code}).` : 'Slack could not be reached.';
      if ((slack && !slack.transient) || attempts >= MAX_ATTEMPTS) return { state: 'not_sent', attempts, reason };
      return { attempts, reason, nextAttemptAt: new Date(this.now().getTime() + RETRY_MS).toISOString() };
    }
  }

  /** Counts only: how many questions have no saved answer, by who answers them. Null when none is left. */
  private async questionsWaiting(run: CloudAgentRun): Promise<string | null> {
    const open = await this.prisma.cloudAgentRunQuestion.findMany({
      where: {
        workspaceId: run.workspaceId,
        runId: run.id,
        state: QuestionState.Open,
        kind: QuestionKind.Clarification,
      },
    });
    return questionsWaitingLine(
      open.map((row) => {
        const consultant = consultantIndexes(row);
        const all = openSlotsOutside(row, []);
        const team = openSlotsOutside(row, consultant);
        return { team, consultant: all - team };
      }),
    );
  }

  /** Dropped when the run waited or ended anew since the claim: that wrote a notice of its own, without this claim. */
  private async settle(run: CloudAgentRun, claim: string, patch: Partial<SlackNotice>): Promise<void> {
    const at = this.now();
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockRun(tx, run.workspaceId, run.id);
      const current = locked && noticeOf(locked);
      if (!locked || current?.state !== 'pending' || current.nextAttemptAt !== claim) return;
      const waiting: SlackNotice = { ...current, nextAttemptAt: null, ...patch };
      await tx.cloudAgentRun.update({ where: { id: locked.id }, data: { slackNotice: { ...waiting } } });
      if (waiting.state === 'not_sent') {
        const text = `The Slack message about this run was not sent: ${waiting.reason}`;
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

export function questionsWaitingLine(open: ReadonlyArray<{ team: number; consultant: number }>): string | null {
  const team = open.reduce((sum, row) => sum + row.team, 0);
  const consultant = open.reduce((sum, row) => sum + row.consultant, 0);
  if (team + consultant === 0) return null;
  return consultant > 0
    ? `Questions waiting: ${team + consultant} (consultant ${consultant}, team ${team}).`
    : `Questions waiting: ${team}.`;
}

function noticeOf(run: Pick<CloudAgentRun, 'slackNotice'>): SlackNotice | null {
  const value = run.slackNotice;
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as unknown as SlackNotice) : null;
}
