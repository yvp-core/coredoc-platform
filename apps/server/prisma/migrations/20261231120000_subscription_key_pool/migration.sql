-- Cloud agent runs: which subscription key a turn runs on, and Slack alerts on the usage of a runner's keys.
-- Additive only; rollback = drop the columns.

-- AlterTable
ALTER TABLE "agent_run_settings" ADD COLUMN     "key_alert_five_hour_percent" INTEGER NOT NULL DEFAULT 80,
ADD COLUMN     "key_alert_mode" VARCHAR(16) NOT NULL DEFAULT 'average',
ADD COLUMN     "key_alert_recipients" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "key_alert_seven_day_percent" INTEGER NOT NULL DEFAULT 80;

-- AlterTable
ALTER TABLE "agent_runner_seen" ADD COLUMN     "key_alerts" JSONB;

-- AlterTable
ALTER TABLE "cloud_agent_run_turns" ADD COLUMN     "subscription_key" VARCHAR(40);
