import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import type { RunnerVersions } from '@coredoc/core/agent-runner';
import { isUuid } from '../../common/validators/uuid.js';
import { PrismaService } from '../../database/prisma.service.js';
import { type AgentRunSettings, Prisma } from '../../generated/prisma/client.js';
import { type SlackClient, SlackError } from '../../libs/slack/slack-client.js';
import { SLACK_NOTICES, type SlackNotices, slackFromEnv } from './cloud-agent-run-slack-notices.service.js';
import { CloudAgentRunSettingsService } from './cloud-agent-run-settings.service.js';
import { keyAlertsUrl } from './run-links.js';
import { CLOUD_AGENT_RUNS_CLOCK, type Clock, systemClock, type Tx } from './run-store.js';
import {
  advanceAlerts,
  alertText,
  isSilenced,
  type KeyAlerts,
  type PoolLimit,
  poolLimits,
  silenceAlerts,
} from './subscription-key-alerts.js';
import { keysInUse, withUse } from './subscription-key-use.js';

const keysOf = (row: { versions: unknown }) => (row.versions as RunnerVersions | null)?.subscriptionKeys ?? [];
const alertsOf = (row: { keyAlerts: unknown }) => row.keyAlerts as KeyAlerts | null;

/** Tells the configured people and channels in Slack that a runner's subscription keys are running out. */
@Injectable()
export class CloudAgentRunKeyAlerts {
  private readonly logger = new Logger(CloudAgentRunKeyAlerts.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: CloudAgentRunSettingsService,
    @Optional() @Inject(SLACK_NOTICES) private readonly slack: SlackNotices | null = slackFromEnv(),
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
  ) {}

  /** Never throws: the rest of the sweep does not depend on it. */
  async sendAlerts(): Promise<void> {
    if (!this.slack || !isUuid(this.slack.workspaceId)) return;
    const { client, workspaceId } = this.slack;
    try {
      const settings = await this.settings.get(workspaceId);
      if (!settings.enabled || settings.keyAlertRecipients.length === 0) {
        await this.prisma.agentRunnerSeen.updateMany({
          where: { workspaceId, keyAlerts: { not: Prisma.DbNull } },
          data: { keyAlerts: Prisma.DbNull },
        });
        return;
      }
      const runners = await this.prisma.agentRunnerSeen.findMany({
        where: { workspaceId },
        select: { serviceTokenId: true, serviceToken: { select: { name: true } } },
      });
      for (const { serviceTokenId, serviceToken } of runners) {
        await this.alertRunner(client, settings, serviceTokenId, serviceToken.name);
      }
    } catch (error) {
      this.logger.error(`Could not send subscription key alerts: ${(error as Error).message}`);
    }
  }

  private async alertRunner(
    client: SlackClient,
    settings: AgentRunSettings,
    tokenId: string,
    runner: string,
  ): Promise<void> {
    const at = this.now();
    // Counted as sent before it is, so of several processes sweeping at once one sends it.
    const claimed = await this.prisma.$transaction(async (tx) => {
      const row = await this.lockRunner(tx, settings.workspaceId, tokenId);
      if (!row) return null;
      const keys = keysOf(row);
      const { alerts, due } = advanceAlerts(alertsOf(row), poolLimits(keys, settings, at), at);
      if (!isDeepStrictEqual(alerts, alertsOf(row))) await this.store(tx, tokenId, alerts);
      return { keys, due };
    });
    if (!claimed || claimed.due.length === 0) return;

    const url = await keyAlertsUrl(this.prisma, settings.workspaceId);
    const text = alertText({ ...claimed, mode: settings.keyAlertMode, runner, url, at });
    const failures: string[] = [];
    for (const recipient of settings.keyAlertRecipients) {
      const failure = await this.send(client, settings.workspaceId, recipient, text);
      if (failure) failures.push(`${recipient}: ${failure}`);
    }
    if (failures.length > 0) this.logger.warn(`Subscription key alert not sent to ${failures.join('; ')}`);
    await this.prisma.$executeRaw`
      UPDATE agent_runner_seen
      SET key_alerts = key_alerts || jsonb_build_object('sendError', ${failures.join('; ') || null}::text)
      WHERE service_token_id = ${tokenId}::uuid AND key_alerts IS NOT NULL`;
  }

  /** Null when sent; else why not. The next repeat is the retry. */
  private async send(
    client: SlackClient,
    workspaceId: string,
    recipient: string,
    text: string,
  ): Promise<string | null> {
    try {
      if (!isEmail(recipient)) {
        await client.postMessage(recipient, text);
        return null;
      }
      const member = await this.prisma.workspaceMember.findFirst({
        where: { workspaceId, email: { equals: recipient, mode: 'insensitive' } },
        select: { slackEmail: true },
      });
      const userId = await client.lookupUserByEmail(member?.slackEmail ?? recipient);
      if (!userId) return 'Slack has no user with this email';
      await client.postMessage(userId, text);
      return null;
    } catch (error) {
      return error instanceof SlackError ? `Slack refused it (${error.code})` : 'Slack could not be reached';
    }
  }

  async view(workspaceId: string) {
    const at = this.now();
    const settings = await this.settings.get(workspaceId);
    const rows = await this.prisma.agentRunnerSeen.findMany({
      where: { workspaceId },
      include: { serviceToken: { select: { name: true, createdAt: true } } },
      orderBy: { serviceToken: { createdAt: 'asc' } },
    });
    const runners = rows.filter((row) => keysOf(row).length > 0);
    const [inUse, members] = await Promise.all([
      keysInUse(
        this.prisma,
        runners.map((row) => row.serviceTokenId),
        at,
      ),
      this.prisma.workspaceMember.findMany({
        where: {
          workspaceId,
          userId: {
            in: runners.flatMap((row) =>
              Object.values(alertsOf(row)?.limits ?? {}).flatMap((alert) => alert.acceptedBy ?? []),
            ),
          },
        },
        select: { userId: true, email: true },
      }),
    ]);
    const emails = new Map(members.map((member) => [member.userId, member.email]));
    return {
      sending: this.slack?.workspaceId === workspaceId && settings.enabled && settings.keyAlertRecipients.length > 0,
      mode: settings.keyAlertMode,
      runners: runners.map((row) => {
        const alerts = alertsOf(row);
        const keys = keysOf(row);
        return {
          tokenId: row.serviceTokenId,
          name: row.serviceToken.name,
          keys: withUse(keys, inUse.get(row.serviceTokenId)),
          limits: poolLimits(keys, settings, at).map((limit: PoolLimit) => {
            const alert = alerts?.limits[limit.id];
            const silenced = alert && isSilenced(alert, at);
            return {
              ...limit,
              // An alert the sweep has raised; `over` alone says nothing was sent yet, or alerts are off.
              alerting: Boolean(alert?.since),
              silencedUntil: silenced ? alert.silencedUntil : null,
              acceptedBy: silenced && alert.acceptedBy ? (emails.get(alert.acceptedBy) ?? alert.acceptedBy) : null,
            };
          }),
          sendError: alerts?.sendError ?? null,
        };
      }),
    };
  }

  async accept(workspaceId: string, tokenId: string, userId: string) {
    await this.prisma.$transaction(async (tx) => {
      const row = await this.lockRunner(tx, workspaceId, tokenId, true);
      if (!row) throw new NotFoundException('Runner not found');
      const alerts = alertsOf(row);
      if (alerts) await this.store(tx, tokenId, silenceAlerts(alerts, userId, this.now()));
    });
    return this.view(workspaceId);
  }

  /** Without `wait`, null also when another process holds the row: the next sweep comes in a minute. */
  private async lockRunner(tx: Tx, workspaceId: string, tokenId: string, wait = false) {
    const [locked] = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM agent_runner_seen
      WHERE service_token_id = ${tokenId}::uuid AND workspace_id = ${workspaceId}::uuid
      FOR UPDATE ${wait ? Prisma.empty : Prisma.sql`SKIP LOCKED`}`;
    return locked ? tx.agentRunnerSeen.findUnique({ where: { serviceTokenId: tokenId } }) : null;
  }

  private async store(tx: Tx, tokenId: string, alerts: KeyAlerts | null): Promise<void> {
    await tx.agentRunnerSeen.update({
      where: { serviceTokenId: tokenId },
      data: { keyAlerts: alerts ? (alerts as unknown as Prisma.InputJsonObject) : Prisma.DbNull },
    });
  }
}

/** A recipient is an email or a Slack channel, as the settings accept them. */
function isEmail(recipient: string): boolean {
  return recipient.includes('@');
}
