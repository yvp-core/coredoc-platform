-- Workspace members: the email a member has in Slack, when it differs from their Coredoc email.
-- Additive only; rollback = drop the column.

-- AlterTable
ALTER TABLE "workspace_members" ADD COLUMN     "slack_email" TEXT;
