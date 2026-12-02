import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DEFAULT_WORKFLOW_ID } from '@coredoc/core/agent-runner';
import { PrismaService } from '../../database/prisma.service.js';
import type { AgentRunSettings } from '../../generated/prisma/client.js';
import type { JiraClient } from '../delivery/jira-client.js';
import { CloudAgentRunAvailability } from './cloud-agent-run-availability.service.js';
import { jqlString } from './cloud-agent-run-issue-reader.js';
import { CloudAgentRunJiraConnector } from './cloud-agent-run-jira-connector.js';
import { CloudAgentRunSettingsService } from './cloud-agent-run-settings.service.js';
import { CloudAgentRunService, type TriggeredIssue } from './cloud-agent-run.service.js';
import { RunTrigger } from './run-states.js';
import { CLOUD_AGENT_RUNS_CLOCK, type Clock, systemClock } from './run-store.js';
import { type StoredWorkflowTrigger, workflowTriggersOf } from './run-workflow.js';

/** `id` and `key` come with every search result. */
const TRIGGER_FIELDS = ['summary', 'labels', 'issuetype', 'status', 'updated'];
/** A trigger's search is read in batches of at most this many 100-issue pages. */
const TRIGGER_MAX_PAGES = 5;
/** Batches one tick reads for one trigger; past them the rest waits, and the log says so. */
const TRIGGER_MAX_BATCHES = 4;

/** Never issued without the project clause. */
function inProjects(projectKeys: readonly string[]): string {
  if (projectKeys.length === 0) throw new Error('trigger search needs a project key');
  return `project in (${projectKeys.map(jqlString).join(', ')})`;
}

export function triggerJql(projectKeys: readonly string[], label: string): string {
  return `${inProjects(projectKeys)} AND labels = ${jqlString(label)} AND updated >= "-1d" ORDER BY created ASC`;
}

const MINUTES_PER_DAY = 24 * 60;
/**
 * How far back a status trigger looks for issues that entered its status. Longer than a run stays
 * open under the default limits: an issue whose run could not be created (another workflow's run
 * was open on it) is still found when that run has ended.
 */
const STATUS_TRIGGER_MAX_DAYS = 30;

/**
 * Issues that entered the status since the trigger was saved, newest first, so the page cap never
 * hides one that just arrived. Never further back than that: saving a trigger starts no runs for
 * issues already sitting in the status.
 */
export function statusTriggerJql(projectKeys: readonly string[], trigger: StoredWorkflowTrigger, now: Date): string {
  const types = trigger.issueTypes.map(jqlString).join(', ');
  const status = jqlString(trigger.status);
  const saved = trigger.since ? Date.parse(trigger.since) : Number.NaN;
  const minutes = Number.isFinite(saved)
    ? Math.min(STATUS_TRIGGER_MAX_DAYS * MINUTES_PER_DAY, Math.max(1, Math.ceil((now.getTime() - saved) / 60_000)))
    : MINUTES_PER_DAY;
  return `${inProjects(projectKeys)} AND issuetype in (${types}) AND status = ${status} AND status CHANGED TO ${status} AFTER "-${minutes}m" ORDER BY updated DESC`;
}

function asTriggeredIssue(item: Record<string, unknown>): TriggeredIssue | null {
  const fields = (item.fields ?? {}) as { summary?: unknown; labels?: unknown };
  if (typeof item.id !== 'string' || typeof item.key !== 'string') return null;
  const labels = Array.isArray(fields.labels) ? fields.labels.filter((l): l is string => typeof l === 'string') : [];
  const summary = typeof fields.summary === 'string' && fields.summary !== '' ? fields.summary : null;
  return { id: item.id, key: item.key, summary, labels };
}

@Injectable()
export class CloudAgentRunTrigger {
  private readonly logger = new Logger(CloudAgentRunTrigger.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: CloudAgentRunSettingsService,
    private readonly availability: CloudAgentRunAvailability,
    private readonly jira: CloudAgentRunJiraConnector,
    private readonly runs: CloudAgentRunService,
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
  ) {}

  async tick(workspaceId: string): Promise<void> {
    const settings = await this.settings.get(workspaceId);
    if (!settings.enabled) return;
    const availability = await this.availability.check(workspaceId, settings);
    // Queued runs stay queued while unavailable; settings and the list page show why.
    if (!availability.available) return;
    await this.runs.promote(workspaceId, settings);

    const runOwnerId = settings.runOwnerId;
    if (!availability.trigger.ready || !runOwnerId) return;
    const jira = await this.jira.state(workspaceId);
    if (jira.status !== 'active' || jira.projectKeys.length === 0) return;

    const owned = { ...settings, runOwnerId };
    const client = this.jira.client(jira.connector);
    const start = (jql: string, workflowId: string, trigger: RunTrigger.JiraLabel | RunTrigger.JiraStatus) =>
      this.startFound(workspaceId, owned, jira.connector.id, client, jql, workflowId, trigger);

    await start(triggerJql(jira.projectKeys, settings.triggerLabel), DEFAULT_WORKFLOW_ID, RunTrigger.JiraLabel);
    for (const [workflowId, trigger] of Object.entries(workflowTriggersOf(settings))) {
      // A status or issue type Jira does not know fails this trigger's search on every tick; the
      // other workflows' triggers still run.
      try {
        await start(statusTriggerJql(jira.projectKeys, trigger, this.now()), workflowId, RunTrigger.JiraStatus);
      } catch (error) {
        this.logger.error(
          `The status trigger of workflow "${workflowId}" failed in workspace ${workspaceId}: ${(error as Error).message}`,
        );
      }
    }
  }

  private async startFound(
    workspaceId: string,
    settings: AgentRunSettings & { runOwnerId: string },
    connectorId: string,
    client: JiraClient,
    jql: string,
    workflowId: string,
    trigger: RunTrigger.JiraLabel | RunTrigger.JiraStatus,
  ): Promise<void> {
    // A search starts at its first match on every tick, so an issue behind more matches than one
    // tick reads would never be reached: the tick reads on, batch by batch, while Jira has more.
    let nextPageToken: string | null = null;
    for (let batch = 0; batch < TRIGGER_MAX_BATCHES; batch++) {
      const found = await client.searchIssues(jql, TRIGGER_FIELDS, {
        expandChangelog: false,
        maxPages: TRIGGER_MAX_PAGES,
        ...(nextPageToken ? { nextPageToken } : {}),
      });
      nextPageToken = found.nextPageToken;
      const issues = found.items.map(asTriggeredIssue).filter((issue): issue is TriggeredIssue => issue !== null);

      // The label or the status stays on an issue after its run, so most hits already had one;
      // skip those before the per-issue work. Creation re-checks under the lock.
      const known = new Set(
        issues.length === 0
          ? []
          : (
              await this.prisma.cloudAgentRun.findMany({
                where: { workspaceId, workflow: workflowId, jiraIssueId: { in: issues.map((issue) => issue.id) } },
                select: { jiraIssueId: true },
              })
            ).map((run) => run.jiraIssueId),
      );
      for (const issue of issues) {
        if (known.has(issue.id)) continue;
        await this.runs.createFromJira(workspaceId, settings, connectorId, issue, workflowId, trigger);
      }
      if (!nextPageToken) return;
    }
    this.logger.warn(
      `The trigger of workflow "${workflowId}" in workspace ${workspaceId} matches more than ${TRIGGER_MAX_BATCHES * TRIGGER_MAX_PAGES * 100} issues; the ones past that were not read in this tick.`,
    );
  }
}
