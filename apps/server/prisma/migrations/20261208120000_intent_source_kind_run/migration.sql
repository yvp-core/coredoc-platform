-- An agent run that proposed an item is recorded as one of its sources (ref = the run id).
-- Additive only; the value is inert on rollback.
ALTER TYPE "IntentSourceKind" ADD VALUE 'run';
