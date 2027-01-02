import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { runMigrations } from "./migrate.js";

const ADMIN_URL = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";

test("a migration that fails says which one and why, not its SQL", async () => {
  const name = `bento_migrate_test_${process.pid}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: url.toString() });
  try {
    await client.connect();
    await runMigrations(url.toString());
    // As a database that already ran the last migration under another number.
    await client.query('delete from drizzle."__drizzle_migrations" where created_at = (select max(created_at) from drizzle."__drizzle_migrations")');
    await assert.rejects(runMigrations(url.toString()), (err: Error) => {
      assert.match(err.message, /^The database update \d{4}_\w+ failed: .+\. The database was left as it was\.$/);
      assert.doesNotMatch(err.message, /Failed query/);
      assert.ok(err.cause, "the statement is kept for a log");
      return true;
    });
  } finally {
    await client.end();
    await admin.query(`drop database ${name} with (force)`);
    await admin.end();
  }
});
