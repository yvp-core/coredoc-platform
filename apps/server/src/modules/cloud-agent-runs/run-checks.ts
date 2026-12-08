import { roleAllows } from '../../auth/iam.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { CloudAgentRun } from '../../generated/prisma/client.js';
import { activeGithubConnectors } from '../../libs/github/github-repository-resolver.service.js';
import { RunCheckFailure } from './cloud-agent-run-implement.service.js';
import { RunFailureCode } from './run-states.js';
import { usesRepositories } from './run-workflow.js';

/**
 * Why a workflow that uses repositories cannot run in the workspace, or null. GitHub serves
 * repositories and their pull requests only: a workflow without repositories runs without it.
 */
export async function githubUnavailable(
  prisma: Pick<PrismaService, 'deliveryConnector'>,
  workspaceId: string,
): Promise<{ code: string; message: string } | null> {
  const connectors = await prisma.deliveryConnector.findMany({
    where: { workspaceId, provider: 'github' },
    select: { status: true },
  });
  if (connectors.length === 0) {
    return { code: 'github_connector_missing', message: 'No GitHub connector is configured.' };
  }
  return connectors.some((connector) => connector.status === 'active')
    ? null
    : { code: 'github_connector_inactive', message: 'The GitHub connector is paused.' };
}

/**
 * Why a workflow whose runs need an issue cannot run in the workspace; empty when it can. Jira, and
 * the delivery analytics its connector is managed in, serve the issue only: a workflow that declares
 * `issue: false` runs without them.
 */
export async function issueUnavailable(
  prisma: Pick<PrismaService, 'workspace' | 'deliveryConnector'>,
  workspaceId: string,
): Promise<Array<{ code: string; message: string }>> {
  const [workspace, connectors] = await Promise.all([
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { deliveryEnabled: true } }),
    prisma.deliveryConnector.findMany({ where: { workspaceId, provider: 'jira' }, select: { status: true } }),
  ]);
  const reasons: Array<{ code: string; message: string }> = [];
  if (!workspace?.deliveryEnabled) {
    reasons.push({
      code: 'delivery_disabled',
      message: 'Delivery analytics is not enabled; the Jira connector is managed there.',
    });
  }
  if (connectors.length === 0) {
    reasons.push({ code: 'jira_connector_missing', message: 'No Jira connector is configured.' });
  } else if (!connectors.some((connector) => connector.status === 'active')) {
    reasons.push({ code: 'jira_connector_inactive', message: 'The Jira connector is paused.' });
  }
  return reasons;
}

/** A member's pending flag and workspace role (its binding on the workspace). */
export const RUN_OWNER_FIELDS = {
  pending: true,
  bindings: { where: { resourceType: 'workspace' }, select: { role: true } },
} as const;

export function runOwnerOf(member: { pending: boolean; bindings: { role: string }[] } | null) {
  return member && { pending: member.pending, role: member.bindings[0]?.role };
}

/**
 * A run acts as its owner, MCP included: a current member whose role reads the workspace.
 * Anyone else, a consultant among them, counts as a removed owner.
 */
export function canActAsRunOwner(member: { pending: boolean; role?: string } | null | undefined): boolean {
  return Boolean(member && !member.pending && roleAllows(member.role, 'workspace.read'));
}

export async function checkRunOwnerAndConnectors(prisma: PrismaService, run: CloudAgentRun): Promise<void> {
  const [owner, github] = await Promise.all([
    prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: run.workspaceId, userId: run.runOwnerId } },
      select: RUN_OWNER_FIELDS,
    }),
    // Asked only of a run that uses repositories; nothing else in a turn reaches GitHub.
    usesRepositories(run) ? prisma.deliveryConnector.count({ where: activeGithubConnectors(run.workspaceId) }) : null,
  ]);
  if (!canActAsRunOwner(runOwnerOf(owner))) {
    throw new RunCheckFailure(
      RunFailureCode.RunOwnerRemoved,
      'The member this run acts as left the workspace or can no longer read it.',
    );
  }
  if (github === 0) {
    throw new RunCheckFailure(RunFailureCode.ConnectorInactive, 'The workspace has no active GitHub connector.');
  }
}
