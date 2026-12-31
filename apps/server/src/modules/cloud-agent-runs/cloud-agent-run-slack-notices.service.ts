import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { configFromEnv } from '../../config/app-config.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { CloudAgentRun } from '../../generated/prisma/client.js';
import { SlackClient, SlackError } from '../../libs/slack/slack-client.js';
import { JiraApiError, JiraAuthError, type JiraIssue, JiraNotFoundError } from '../delivery/jira-client.js';
import { recordedPullRequests } from './cloud-agent-run-delivery.service.js';
import { CloudAgentRunJiraConnector } from './cloud-agent-run-jira-connector.js';
import { consultantIndexes, openSlotsOutside } from './cloud-agent-run-questions.service.js';
import { releaseScopeOf } from './release-scope.js';
import { runPageUrl } from './run-links.js';
import {
  isTerminalRunStatus,
  QuestionKind,
  QuestionState,
  RunEventCode,
  RunStatus,
  ServerEventType,
  STATUS_TRIGGERS,
} from './run-states.js';
import { appendRunEvents, CLOUD_AGENT_RUNS_CLOCK, type Clock, systemClock } from './run-store.js';
import { informedStories, lockRun } from './run-transitions.js';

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
  /** A run a Jira status started: the reminders its reporter got in this wait, after the first message. */
  reminders?: number;
  /** A run a Jira status started: the covered stories whose assignees were dealt with, kept across its waits. */
  informed?: string[];
}

const REMIND_MS = 48 * 60 * 60_000;
const MAX_REMINDERS = 3;

/** For the reporter of the issue of a run a Jira status started. */
const ISSUE_TEXTS: Record<string, string> = {
  [RunStatus.AwaitingAnswer]: 'A Coredoc agent run on an issue you reported has questions and waits for answers:',
  [RunStatus.AwaitingScopeAcceptance]:
    'A Coredoc agent run on an issue you reported has a proposal and waits for a reviewer to accept it or send it back:',
};
/** For the assignee of a story such a run covers. */
const INFORMED_TEXT = 'For your information: a Coredoc agent run reviews the release of an issue assigned to you:';

/** The email Jira returns for a person, when it does: it withholds one the person keeps private. */
function emailOf(person: unknown): string | null {
  const email = (person as { emailAddress?: unknown } | null)?.emailAddress;
  return typeof email === 'string' && email.includes('@') ? email : null;
}

const TEXTS: Record<string, string> = {
  [RunStatus.AwaitingAnswer]: 'A Coredoc agent run you started has questions and waits for your answers:',
  [RunStatus.AwaitingScopeAcceptance]:
    'A Coredoc agent run you started has a proposal and waits for you to accept it or send it back:',
  [RunStatus.Done]: 'A Coredoc agent run you started is done:',
  [RunStatus.Failed]: 'A Coredoc agent run you started has failed:',
};
const STATUSES = Object.keys(TEXTS);

export function slackFromEnv(): SlackNotices | null {
  const slack = configFromEnv().connectors.slack;
  return slack ? { client: new SlackClient(slack.botToken), workspaceId: slack.workspaceId } : null;
}

/**
 * Tells the member who started a run, in a Slack direct message, that it waits for them or that it
 * ended. Only server-owned facts go out: a fixed sentence, the issue key, the run link and the links
 * of the pull requests the server recorded for an ended run. Slack keeps no marker
 * to read back, so a send whose result was lost is repeated once its claim expires.
 */
/**
 * A refusal that concerns one story or one person: it is counted in the run's warning and the rest
 * goes on. Everything else (a timeout, a rate limit, a server error) may pass, so the whole notice
 * is tried again and nobody is marked as told who was not.
 */
function aboutOneRecipient(error: unknown): boolean {
  if (error instanceof SlackError) return !error.transient;
  // The issue's own read worked just before, so a refused read is about this story, not the connector.
  if (error instanceof JiraAuthError) return true;
  return error instanceof JiraApiError && error.status >= 400 && error.status < 500;
}

@Injectable()
export class CloudAgentRunSlackNotices {
  private readonly logger = new Logger(CloudAgentRunSlackNotices.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jira: CloudAgentRunJiraConnector,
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
    const waiting = run && noticeOf(run);
    if (!run || waiting?.state !== 'pending' || waiting.nextAttemptAt !== claim) return;
    if (run.startedBy) {
      const text = TEXTS[run.status];
      if (text) await this.settle(run, claim, await this.attempt(client, run, text));
      return;
    }
    if (!STATUS_TRIGGERS.includes(run.trigger) || run.jiraIssueId === null) return;
    const text = ISSUE_TEXTS[run.status];
    // The run ended with a reminder still due: there is no wait left to remind of.
    if (!text) return this.settle(run, claim, { state: 'sent' });
    const { patch, warnings } = await this.tellIssuePeople(client, run, run.jiraIssueId, text, waiting);
    await this.settle(run, claim, patch, warnings);
  }

  /**
   * A run a Jira status started has no member to tell: the issue's reporter is asked to act, again
   * every two days of the same wait, and the assignee of each covered story hears of the run once.
   * Each is found in Slack by the email Jira gives for them. The reporter is told last, so a retry
   * after a failure repeats no message.
   */
  private async tellIssuePeople(
    client: SlackClient,
    run: CloudAgentRun,
    jiraIssueId: string,
    text: string,
    notice: SlackNotice,
  ): Promise<{ patch: Partial<SlackNotice>; warnings: string[] }> {
    const informed = informedStories(run);
    let unresolved = 0;
    const warnings = () =>
      unresolved
        ? [
            `The Slack message about this run was not sent to the assignee of ${unresolved} covered ${unresolved === 1 ? 'story' : 'stories'}: Jira gave no email for them, Slack has no user with it, or the message could not be sent.`,
          ]
        : [];
    try {
      const state = await this.jira.state(run.workspaceId);
      if (state.status !== 'active') throw new Error('jira_connector_inactive');
      const jira = this.jira.client(state.connector);
      const runUrl = await runPageUrl(this.prisma, run.workspaceId, run.id);
      const person = (issue: JiraIssue, field: 'reporter' | 'assignee') =>
        (issue.fields as Record<string, unknown> | undefined)?.[field] ?? null;
      const reporter = emailOf(person(await jira.getIssue(jiraIssueId, ['reporter']), 'reporter'));
      // The assignees are read first and each is told once, of all their stories: a retry after a
      // failure then finds those stories dealt with, and repeats no message.
      const storiesOf = new Map<string, string[]>();
      for (const key of (releaseScopeOf(run)?.issueKeys ?? []).filter((story) => !informed.includes(story))) {
        let assignee: unknown;
        try {
          assignee = await jira
            .getIssue(key, ['assignee'])
            .then((story) => person(story, 'assignee'))
            .catch((error) => {
              // A story deleted since the run was created has nobody to tell.
              if (error instanceof JiraNotFoundError) return null;
              throw error;
            });
        } catch (error) {
          if (!aboutOneRecipient(error)) throw error;
          unresolved += 1;
          informed.push(key);
          continue;
        }
        const email = emailOf(assignee);
        if (email && email !== reporter) storiesOf.set(email, [...(storiesOf.get(email) ?? []), key]);
        else {
          if (assignee && !email) unresolved += 1;
          informed.push(key);
        }
      }
      for (const [email, stories] of storiesOf) {
        try {
          const userId = await client.lookupUserByEmail(email);
          if (userId) {
            await client.postMessage(userId, [INFORMED_TEXT, stories.join(', '), runUrl].filter(Boolean).join(' '));
          } else unresolved += stories.length;
        } catch (error) {
          if (!aboutOneRecipient(error)) throw error;
          // Slack's refusal may be the app's own (a revoked token, a missing scope) and pass by the
          // run's next wait, so these stories are not marked: their assignee is tried again then.
          unresolved += stories.length;
          continue;
        }
        informed.push(...stories);
      }
      const userId = reporter ? await client.lookupUserByEmail(reporter) : null;
      if (!userId) {
        const reason = 'Jira gave no email for the reporter of the issue, or Slack has no user with it.';
        return { patch: { state: 'not_sent', informed, reason }, warnings: warnings() };
      }
      const questions = run.status === RunStatus.AwaitingAnswer ? await this.questionsWaiting(run) : null;
      await client.postMessage(
        userId,
        [[text, run.issueKey, runUrl].filter(Boolean).join(' '), ...(questions ? [questions] : [])].join('\n'),
      );
      const reminders = (notice.reminders ?? -1) + 1;
      const patch: Partial<SlackNotice> =
        reminders < MAX_REMINDERS
          ? {
              state: 'pending',
              attempts: 0,
              reminders,
              nextAttemptAt: new Date(this.now().getTime() + REMIND_MS).toISOString(),
            }
          : { state: 'sent', reminders };
      return { patch: { ...patch, informed }, warnings: warnings() };
    } catch (error) {
      return {
        patch: { ...this.failed(run, error, 'Jira or Slack could not be reached.'), informed },
        warnings: warnings(),
      };
    }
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
      return this.failed(run, error, 'Slack could not be reached.');
    }
  }

  /** Tried again in a minute, five times at most; a refusal by Slack is final. */
  private failed(run: CloudAgentRun, error: unknown, unreachable: string): Partial<SlackNotice> {
    const attempts = (noticeOf(run)?.attempts ?? 0) + 1;
    const slack = error instanceof SlackError ? error : null;
    // Server-written apart from Slack's own error code, which the client restricts to [a-z_].
    const reason = slack && !slack.transient ? `Slack refused it (${slack.code}).` : unreachable;
    if ((slack && !slack.transient) || attempts >= MAX_ATTEMPTS) return { state: 'not_sent', attempts, reason };
    return { attempts, reason, nextAttemptAt: new Date(this.now().getTime() + RETRY_MS).toISOString() };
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
  private async settle(
    run: CloudAgentRun,
    claim: string,
    patch: Partial<SlackNotice>,
    warnings: string[] = [],
  ): Promise<void> {
    const at = this.now();
    await this.prisma.$transaction(async (tx) => {
      const locked = await lockRun(tx, run.workspaceId, run.id);
      const current = locked && noticeOf(locked);
      if (!locked || !current) return;
      if (current.state !== 'pending' || current.nextAttemptAt !== claim) {
        // The wait changed while the messages went out. The stories already told stay told, or the
        // notice of the new wait would tell their assignees again.
        if (patch.informed?.length) {
          const informed = [...new Set([...(current.informed ?? []), ...patch.informed])];
          await tx.cloudAgentRun.update({ where: { id: locked.id }, data: { slackNotice: { ...current, informed } } });
        }
        // Those stories are not tried again, so what went wrong with them is said now or never.
        if (warnings.length) {
          await appendRunEvents(
            tx,
            { workspaceId: locked.workspaceId, runId: locked.id },
            warnings.map((text) => ({ type: ServerEventType.RunEvent, payload: { code: RunEventCode.Warning, text } })),
            at,
          );
        }
        return;
      }
      const waiting: SlackNotice = { ...current, nextAttemptAt: null, ...patch };
      await tx.cloudAgentRun.update({ where: { id: locked.id }, data: { slackNotice: { ...waiting } } });
      const texts = [
        ...warnings,
        ...(waiting.state === 'not_sent' ? [`The Slack message about this run was not sent: ${waiting.reason}`] : []),
      ];
      if (texts.length) {
        await appendRunEvents(
          tx,
          { workspaceId: locked.workspaceId, runId: locked.id },
          texts.map((text) => ({ type: ServerEventType.RunEvent, payload: { code: RunEventCode.Warning, text } })),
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
