-- A delivered run can continue by itself when its pull requests' checks fail or a review requests changes.
-- Off by default: no check patterns and no review trigger.
ALTER TABLE "agent_run_settings"
  ADD COLUMN "auto_continue_checks" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "auto_continue_on_review" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "max_auto_continuations" INTEGER NOT NULL DEFAULT 3;

ALTER TABLE "cloud_agent_runs" ADD COLUMN "auto_continue" JSONB NOT NULL DEFAULT '{}';
