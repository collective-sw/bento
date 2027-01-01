ALTER TABLE "features" RENAME TO "sessions";--> statement-breakpoint
ALTER TABLE "feature_events" RENAME TO "session_events";--> statement-breakpoint
ALTER TABLE "feature_messages" RENAME TO "session_messages";--> statement-breakpoint
ALTER TABLE "feature_pull_requests" RENAME TO "session_pull_requests";--> statement-breakpoint
ALTER TABLE "session_messages" RENAME COLUMN "source_feature_id" TO "source_session_id";--> statement-breakpoint
ALTER TABLE "agent_runs" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "gate_checks" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "linear_issue_links" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "project_sessions" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "pull_request_updates" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "run_artifacts" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "sandboxes" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "session_events" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "session_messages" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "session_pull_requests" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "skill_proposals" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
ALTER TABLE "slack_thread_links" RENAME COLUMN "feature_id" TO "session_id";--> statement-breakpoint
-- Names that carry the old word: constraints, then the indexes no constraint owns, then policies.
DO $$
DECLARE item record;
BEGIN
  FOR item IN SELECT conrelid::regclass AS tbl, conname AS name FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace AND conname LIKE '%feature%'
  LOOP
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I', item.tbl, item.name, replace(item.name, 'feature', 'session'));
  END LOOP;
  FOR item IN SELECT relname AS name FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind = 'i' AND relname LIKE '%feature%'
  LOOP
    EXECUTE format('ALTER INDEX public.%I RENAME TO %I', item.name, replace(item.name, 'feature', 'session'));
  END LOOP;
  FOR item IN SELECT polrelid::regclass AS tbl, polname AS name FROM pg_policy
    WHERE polname LIKE '%feature%'
  LOOP
    EXECUTE format('ALTER POLICY %I ON %s RENAME TO %I', item.name, item.tbl, replace(item.name, 'feature', 'session'));
  END LOOP;
END
$$;--> statement-breakpoint
-- Triggers name the table and column they read in their arguments, and a function body is text, so
-- neither follows a rename: both are made again from their own definitions.
DO $$
DECLARE item record;
BEGIN
  FOR item IN SELECT tgrelid::regclass AS tbl, tgname AS name, pg_get_triggerdef(t.oid) AS def
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT tgisinternal AND c.relnamespace = 'public'::regnamespace AND pg_get_triggerdef(t.oid) LIKE '%feature%'
  LOOP
    EXECUTE format('DROP TRIGGER %I ON %s', item.name, item.tbl);
    EXECUTE replace(item.def, 'feature', 'session');
  END LOOP;
  FOR item IN SELECT pg_get_functiondef(oid) AS def FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' AND proname LIKE 'bento\_%' AND prosrc LIKE '%feature%'
  LOOP
    EXECUTE replace(item.def, 'feature', 'session');
  END LOOP;
END
$$;--> statement-breakpoint
-- Jobs queued before the upgrade name their session by the old key.
DO $$
BEGIN
  IF to_regclass('pgboss.job') IS NOT NULL THEN
    UPDATE pgboss.job SET data = (data - 'featureId') || jsonb_build_object('sessionId', data -> 'featureId')
      WHERE state IN ('created', 'retry', 'active') AND jsonb_typeof(data) = 'object' AND data ? 'featureId';
  END IF;
END
$$;
