-- Cloud agent runs: the Slack message that tells the member who started a run that it waits
-- for them, or that it ended, with its send state. Each wait, and the end, replaces the last entry.
-- Additive only; rollback = drop the column.

-- AlterTable
ALTER TABLE "cloud_agent_runs" ADD COLUMN     "slack_notice" JSONB;
