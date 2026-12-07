-- The person who wrote a version by editing a proposal; null when the agent wrote it.
ALTER TABLE "cloud_agent_run_spec_versions" ADD COLUMN "authored_by" VARCHAR(256);
