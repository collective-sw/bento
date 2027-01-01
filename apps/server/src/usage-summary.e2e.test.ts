import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import pg from "pg";
import {
  agentProfiles,
  agentRuns,
  createDb,
  createPool,
  sessions,
  pipelines,
  projects,
  projectSessions,
  runMigrations,
  stages,
  type Db,
} from "@bento/db";
import { resolveUsageWindow, usageSummary } from "./usage-summary.js";

const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const testDbName = "usage_summary_test";
const testUrl = adminUrl.replace(/\/[^/]+$/, `/${testDbName}`);

let pool: ReturnType<typeof createPool>;
let db: Db;

const now = new Date("2026-12-19T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000);

before(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${testDbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${testDbName}`);
  await admin.end();
  await runMigrations(testUrl);
  pool = createPool(testUrl);
  db = createDb(pool);
  await pool.query(`insert into identity."user" (id,name,email) values ('u1','Una','una@x.test'), ('u2','Ola','ola@x.test')`);

  for (const owner of ["u1", "u2"]) {
    const [project] = await db.insert(projects).values({ ownerId: owner, name: `${owner} project` }).returning();
    const [pipeline] = await db.insert(pipelines).values({ projectId: project!.id, name: "Default", isDefault: true }).returning();
    const [stage] = await db.insert(stages).values({ pipelineId: pipeline!.id, position: 0, name: "Build", slug: "build" }).returning();
    const [claude] = await db.insert(agentProfiles).values({ ownerId: owner, name: "Claude", cli: "claude-code", model: "claude-opus-5-5" }).returning();
    const [codex] = await db.insert(agentProfiles).values({ ownerId: owner, name: "Codex", cli: "codex", model: "gpt-5.5" }).returning();
    const card = (values: Partial<typeof sessions.$inferInsert>) =>
      db
        .insert(sessions)
        .values({ projectId: project!.id, pipelineId: pipeline!.id, title: "secret title", createdAt: hoursAgo(2), ...values })
        .returning()
        .then((r) => r[0]!);

    const board = await card({});
    const older = await card({ createdAt: hoursAgo(48) });
    // Filed and never started, as an imported Linear issue is.
    await card({});
    const session = await card({});
    const coordinator = await card({ kind: "coordinator" });
    const [chat] = await db.insert(projectSessions).values({ projectId: project!.id, sessionId: coordinator.id, createdAt: hoursAgo(1) }).returning();
    await card({ projectSessionId: chat!.id });

    const run = (sessionId: string, profile: string, status: "succeeded" | "failed" | "cancelled", at: Date) =>
      db.insert(agentRuns).values({ sessionId, stageId: stage!.id, agentProfileId: profile, type: "pipeline", prompt: "secret prompt", status, queuedAt: at });
    const filedEarlier = await card({ createdAt: hoursAgo(72) });
    await run(filedEarlier.id, codex!.id, "cancelled", hoursAgo(2));
    await run(board.id, claude!.id, "succeeded", hoursAgo(1));
    await run(session.id, claude!.id, "failed", hoursAgo(1));
    await run(session.id, codex!.id, "succeeded", hoursAgo(3));
    await run(older.id, claude!.id, "succeeded", hoursAgo(47));
    await run(coordinator.id, claude!.id, "succeeded", hoursAgo(30));
  }
});

after(async () => {
  await pool?.end();
});

test("a day of usage counts what was started in it, only in the caller's projects", async () => {
  const window = resolveUsageWindow({}, now);
  assert.ok(!("error" in window));
  const summary = await usageSummary(db, eq(projects.ownerId, "u1"), window.from, window.to);
  assert.deepEqual(
    { projects: summary.projects, sessions: summary.sessions, threads: summary.threads, workstreams: summary.workstreams, swarms: summary.swarms },
    { projects: 1, sessions: 3, threads: 1, workstreams: 1, swarms: 0 },
    "a coordinator is no session, nor is one nobody started, one filed earlier counts when it starts, and the one from two days ago is outside",
  );
  assert.deepEqual(summary.runs, [
    { cli: "claude-code", model: "claude-opus-5-5", role: "stage", runs: 2, succeeded: 1, failed: 1, cancelled: 0 },
    { cli: "codex", model: "gpt-5.5", role: "stage", runs: 2, succeeded: 1, failed: 0, cancelled: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(summary), /secret/, "no titles or prompts leave the server");
});

test("a window is refused when it is not one", () => {
  assert.deepEqual(resolveUsageWindow({ from: "nope" }, now), { error: "from and to must be ISO times" });
  assert.deepEqual(resolveUsageWindow({ from: now.toISOString(), to: hoursAgo(1).toISOString() }, now), { error: "from must be before to" });
  assert.match(String((resolveUsageWindow({ from: "2026-01-01T00:00:00Z" }, now) as { error: string }).error), /31 days/);
});
