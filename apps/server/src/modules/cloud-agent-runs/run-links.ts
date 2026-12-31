import { serverUrl } from '../../auth/oauth/server-url.js';
import type { PrismaService } from '../../database/prisma.service.js';

export async function runPageUrl(
  prisma: Pick<PrismaService, 'workspace'>,
  workspaceId: string,
  runId: string,
): Promise<string> {
  return `${await workspaceUrl(prisma, workspaceId)}/agent-runs/${runId}`;
}

/** Where an alert about the subscription keys is accepted. */
export async function keyAlertsUrl(prisma: Pick<PrismaService, 'workspace'>, workspaceId: string): Promise<string> {
  return `${await workspaceUrl(prisma, workspaceId)}/key-alerts`;
}

async function workspaceUrl(prisma: Pick<PrismaService, 'workspace'>, workspaceId: string): Promise<string> {
  const workspace = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { slug: true } });
  return `${serverUrl()}/w/${encodeURIComponent(workspace.slug)}`;
}
