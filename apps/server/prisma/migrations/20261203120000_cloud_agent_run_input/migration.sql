-- A run of a workflow that declares an input starts without an issue and keeps the input's values;
-- its first phase attaches the issue. Runs created before keep both issue columns set.
ALTER TABLE "cloud_agent_runs"
  ALTER COLUMN "jira_issue_id" DROP NOT NULL,
  ALTER COLUMN "issue_key" DROP NOT NULL,
  ADD COLUMN "input" JSONB;
