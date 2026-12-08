-- Existing data may hold several open runs in one change: a re-run beside the open run it repeats.
-- Each of them but the oldest starts a change of its own, and the other runs of its issue go with
-- it, as the runs of one issue are one change. No run is closed.
WITH moved AS MATERIALIZED (
  SELECT "id", "workspace_id", "jira_issue_id", gen_random_uuid() AS "change_id"
  FROM (
    SELECT "id", "workspace_id", "jira_issue_id",
      row_number() OVER (PARTITION BY "workspace_id", "change_id" ORDER BY "created_at", "id") AS place
    FROM "cloud_agent_runs"
    WHERE "status" NOT IN ('done', 'failed', 'cancelled')
  ) AS open
  WHERE place > 1
)
UPDATE "cloud_agent_runs" AS run
SET "change_id" = moved."change_id"
FROM moved
WHERE run."id" = moved."id"
  OR (run."workspace_id" = moved."workspace_id" AND run."jira_issue_id" = moved."jira_issue_id");

-- Hand-written partial unique index (not representable in schema.prisma; guarded by
-- migration-invariants.test.ts). At most one non-terminal run per workspace and change (ACTIVE_RUN_EXISTS).
CREATE UNIQUE INDEX "cloud_agent_runs_one_open_run_per_change"
  ON "cloud_agent_runs"("workspace_id", "change_id")
  WHERE "status" NOT IN ('done', 'failed', 'cancelled');
