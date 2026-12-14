-- Cloud agent runs: the epic of the run's issue, so the runs of one epic's stories are found together.
-- Additive only; rollback = drop the index and the column.

-- AlterTable
ALTER TABLE "cloud_agent_runs" ADD COLUMN     "epic_key" VARCHAR(64);

-- CreateIndex
CREATE INDEX "cloud_agent_runs_workspace_id_epic_key_idx" ON "cloud_agent_runs"("workspace_id", "epic_key");
