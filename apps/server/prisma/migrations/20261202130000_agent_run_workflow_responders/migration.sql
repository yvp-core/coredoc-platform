-- Workflow id to who may answer a run's questions and accept or send back its proposals, in the shape
-- of workflow_access; an absent id means anyone who can open the run, as before.
ALTER TABLE "agent_run_settings" ADD COLUMN "workflow_responders" JSONB NOT NULL DEFAULT '{}';
