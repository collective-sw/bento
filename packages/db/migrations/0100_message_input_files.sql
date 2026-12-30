-- Files attached to a queued message wait in the artifact store until the
-- run carrying the message has a workspace to put them in.
ALTER TABLE feature_messages ADD COLUMN input_files jsonb;
