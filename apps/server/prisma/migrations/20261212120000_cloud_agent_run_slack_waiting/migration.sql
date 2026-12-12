-- Cloud agent runs: the Slack message that tells the member who started a run that it waits
-- for them, with its send state. Each wait replaces the last one's entry.
-- Additive only; rollback = drop the column.

-- AlterTable
ALTER TABLE "cloud_agent_runs" ADD COLUMN     "slack_waiting" JSONB;
