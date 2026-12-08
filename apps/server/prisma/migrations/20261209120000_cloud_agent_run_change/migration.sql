-- A change groups the runs of one piece of work. Every existing run starts as a change of its own.
ALTER TABLE "cloud_agent_runs" ADD COLUMN "change_id" UUID NOT NULL DEFAULT gen_random_uuid();

-- The runs of one issue are one change: that of the issue's first run.
UPDATE "cloud_agent_runs" AS run
SET "change_id" = issue."change_id"
FROM (
  SELECT "workspace_id", "jira_issue_id", (array_agg("change_id" ORDER BY "created_at", "id"))[1] AS "change_id"
  FROM "cloud_agent_runs"
  WHERE "jira_issue_id" IS NOT NULL
  GROUP BY "workspace_id", "jira_issue_id"
) AS issue
WHERE run."workspace_id" = issue."workspace_id" AND run."jira_issue_id" = issue."jira_issue_id";

-- A run without an issue joins the change of the run its chain of re-runs began with.
WITH RECURSIVE chain AS (
  SELECT "id" AS run_id, "id" AS ancestor_id, "previous_run_id"
  FROM "cloud_agent_runs"
  WHERE "jira_issue_id" IS NULL
  UNION ALL
  SELECT chain.run_id, previous."id", previous."previous_run_id"
  FROM chain
  JOIN "cloud_agent_runs" AS previous ON previous."id" = chain."previous_run_id"
)
UPDATE "cloud_agent_runs" AS run
SET "change_id" = root."change_id"
FROM chain
JOIN "cloud_agent_runs" AS root ON root."id" = chain.ancestor_id
WHERE chain."previous_run_id" IS NULL AND run."id" = chain.run_id;

CREATE INDEX "cloud_agent_runs_workspace_id_change_id_idx" ON "cloud_agent_runs"("workspace_id", "change_id");
