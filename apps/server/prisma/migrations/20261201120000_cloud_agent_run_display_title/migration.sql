-- A person may name a run; runs created before stay null.
ALTER TABLE "cloud_agent_runs" ADD COLUMN "display_title" VARCHAR(255);
