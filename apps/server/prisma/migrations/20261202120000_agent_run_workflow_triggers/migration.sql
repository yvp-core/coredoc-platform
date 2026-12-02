-- Workflow id to the Jira status and issue types that start its runs; an absent id starts nothing by status.
ALTER TABLE "agent_run_settings" ADD COLUMN "workflow_triggers" JSONB NOT NULL DEFAULT '{}';
