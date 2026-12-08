-- Cloud agent runs, per-turn report caps: the document images a turn uploaded, so a
-- runaway runner fails the run with report_limit_exceeded instead of filling object storage.
-- Additive only; rollback = drop the column.

-- AlterTable
ALTER TABLE "cloud_agent_run_turns" ADD COLUMN     "reported_images" INTEGER NOT NULL DEFAULT 0;
