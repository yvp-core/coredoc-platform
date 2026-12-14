/**
 * Workspace-role gating for the UI. Mirrors the server's ROLE_HIERARCHY
 * (member < admin < owner, apps/server/src/auth/workspace-role.guard.ts):
 * every admin-gated route (`@WorkspaceRole('admin')`) accepts both admin
 * and owner. Role values come from `me.workspaces[].role`
 * (WorkspaceMemberRole enum, 'owner' | 'admin' | 'product' | 'member' |
 * 'support' | 'consultant'; `product` ranks with `member`).
 *
 * UI gating only — the server re-checks the role on every request; a stale
 * or spoofed client-side role never grants anything.
 */
export function hasAdminAccess(role: string): boolean {
  return role === 'admin' || role === 'owner';
}

/** Who gets the intent controls (review, structure, delivery): admins, owners and `product`. */
export function hasIntentAccess(role: string): boolean {
  return hasAdminAccess(role) || role === 'product';
}

/** A consultant sees only the consultant page; every other workspace page is refused to them. */
export function isConsultant(role: string): boolean {
  return role === 'consultant';
}

/** Who previews what consultants see: admins, owners and `product`, as the server's `consultant-runs.read`. */
export function canPreviewConsultantView(role: string): boolean {
  return hasAdminAccess(role) || role === 'product';
}

/** Consultants, and the team roles previewing what consultants see. */
export function canOpenConsultantView(role: string): boolean {
  return isConsultant(role) || canPreviewConsultantView(role);
}
