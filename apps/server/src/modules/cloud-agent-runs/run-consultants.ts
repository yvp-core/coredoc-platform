/**
 * Consultants assigned to a run: `access_bindings` rows with role `consultant` on the
 * `agent_run` resource (resourceId = run id). A consultant sees only the runs it is bound to;
 * the team roles admitted to the consultant view (auth/iam.ts) see every run.
 */
import { roleAllows } from '../../auth/iam.js';
import type { Tx } from './run-store.js';

export const RUN_RESOURCE = 'agent_run';
export const CONSULTANT_ROLE = 'consultant';

/** Who reads the consultant routes: the user and its workspace role (undefined for a service token). */
export interface ConsultantViewer {
  id: string;
  role: string | undefined;
}

type BindingReader = Pick<Tx, 'accessBinding'>;

/** Null when the viewer sees every run; otherwise the ids of the runs it is bound to. */
export async function visibleRunIds(
  prisma: BindingReader,
  workspaceId: string,
  viewer: ConsultantViewer,
): Promise<string[] | null> {
  // A team member the consultant routes admitted, previewing; a consultant reads nothing of the workspace.
  if (roleAllows(viewer.role, 'workspace.read')) return null;
  const bindings = await prisma.accessBinding.findMany({
    where: { workspaceId, userId: viewer.id, resourceType: RUN_RESOURCE, role: CONSULTANT_ROLE },
    select: { resourceId: true },
  });
  return bindings.map((binding) => binding.resourceId);
}

/** The run's assigned consultants, ordered by email; removing a member deletes its bindings (FK cascade). */
export async function assignedConsultants(prisma: BindingReader, workspaceId: string, runId: string) {
  const bindings = await prisma.accessBinding.findMany({
    where: { workspaceId, resourceType: RUN_RESOURCE, resourceId: runId, role: CONSULTANT_ROLE, userId: { not: null } },
    select: { member: { select: { userId: true, email: true } } },
  });
  return bindings
    .flatMap(({ member }) => (member ? [{ userId: member.userId, email: member.email }] : []))
    .sort((a, b) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
}
