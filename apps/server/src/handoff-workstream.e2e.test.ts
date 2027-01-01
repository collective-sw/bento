import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { serve, type ServerType } from "@hono/node-server";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  agentProfiles,
  agentRuns,
  createDb,
  createPool,
  sessionMessages,
  sessions,
  projectCoordinators,
  projectSessions,
  repositories,
  runEvents,
  runMigrations,
  stages,
} from "@bento/db";
import { LocalProcessDriver, WorktreeManager } from "@bento/sandbox";
import PgBoss from "pg-boss";
import pg from "pg";
import { createApp } from "./app.js";
import { DiskArtifactStore } from "./artifact-store.js";
import { ensureLocalUser, type AppContext } from "./context.js";
import { EventBus } from "./events.js";
import { loadEnv } from "./env.js";
import { exists } from "./handoff/export.js";
import { tellAllCoordinators } from "./orchestrator/project-chat.js";
import { registerJobs } from "./orchestrator/run-executor.js";
import { singleDriver } from "./orchestrator/sandbox-driver.js";
import { SecretBox } from "./secrets.js";

/** A workstream (a project chat, its coordinator and its threads) moving between two local servers. */

const git = promisify(execFile);
const baseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const REMOTE = "ssh://git.invalid/acme/workstream.git";

interface Server {
  name: string;
  ctx: AppContext;
  app: ReturnType<typeof createApp>;
  http: ServerType;
  repo: string;
  projectId: string;
}

let a: Server;
let b: Server;

async function makeServer(name: string, repo: string): Promise<Server> {
  const dbName = `handoff_ws_e2e_${name}`;
  const url = baseUrl.replace(/\/[^/]+$/, `/${dbName}`);
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  await runMigrations(url);

  const dataDir = await mkdtemp(path.join(tmpdir(), `bento-ws-${name}-`));
  const env = loadEnv({
    BENTO_MODE: "local",
    DATABASE_URL: url,
    BENTO_DATA_DIR: dataDir,
    BENTO_SANDBOX_DRIVER: "local-process",
    BENTO_LIVE_IDLE_SEC: "0",
    BENTO_BETA_FEATURES: "true",
  } as NodeJS.ProcessEnv);
  const pool = createPool(url);
  const db = createDb(pool);
  const boss = new PgBoss({ connectionString: url, schema: "pgboss" });
  boss.on("error", () => {});
  await boss.start();
  const ctx: AppContext = {
    env,
    db,
    pool,
    boss,
    bus: new EventBus(),
    drivers: singleDriver(new LocalProcessDriver()),
    worktrees: new WorktreeManager(dataDir),
    secretBox: new SecretBox("test-encryption-key-at-least-32-chars"),
    artifacts: new DiskArtifactStore(dataDir),
    running: new Map(),
    liveInputs: new Map(),
    draining: false,
    userId: await ensureLocalUser(db),
  };
  await registerJobs(ctx);
  const app = createApp(ctx);
  let http!: ServerType;
  const url_ = await new Promise<string>((resolve) => {
    http = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(`http://127.0.0.1:${info.port}`));
  });
  ctx.env.BENTO_MCP_GATEWAY_URL = url_;
  const server: Server = { name, ctx, app, http, repo, projectId: "" };
  const project = await json<{ id: string }>(await post(server, "/api/projects", { name: "Workstreams", localPath: repo }));
  server.projectId = project.id;
  const settings = await post(
    server,
    `/api/projects/${project.id}/chat`,
    { coordinator: { cli: "fake", model: "fake-coordinator" }, thread: { cli: "fake", model: "fake-thread" }, maxThreads: 3 },
    "PATCH",
  );
  assert.equal(settings.status, 200, await settings.clone().text());
  return server;
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) assert.fail(`unexpected status ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

function post(server: Server, url: string, body: unknown, method = "POST"): Promise<Response> {
  return server.app.request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function waitFor<T>(what: string, read: () => Promise<T | null | undefined | false>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** No run of the project active for a while, and every report delivered. */
async function quiet(server: Server): Promise<void> {
  let calm = 0;
  await waitFor(`${server.name} to go quiet`, async () => {
    const active = await server.ctx.db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .innerJoin(sessions, eq(sessions.id, agentRuns.sessionId))
      .where(and(eq(sessions.projectId, server.projectId), inArray(agentRuns.status, ["queued", "starting", "running"])));
    calm = active.length ? 0 : calm + 1;
    return calm >= 8;
  });
}

async function cardsOf(server: Server, chatId: string) {
  const [chat] = await server.ctx.db.select().from(projectSessions).where(eq(projectSessions.id, chatId));
  const threads = await server.ctx.db.select().from(sessions).where(eq(sessions.projectSessionId, chatId)).orderBy(asc(sessions.createdAt));
  return { chat: chat!, threads };
}

async function transcript(server: Server, sessionIds: string[]) {
  const runs = await server.ctx.db
    .select({ id: agentRuns.id, sessionId: agentRuns.sessionId, status: agentRuns.status, prompt: agentRuns.prompt })
    .from(agentRuns)
    .where(inArray(agentRuns.sessionId, sessionIds))
    .orderBy(asc(agentRuns.queuedAt), asc(agentRuns.id));
  const events = runs.length
    ? await server.ctx.db
        .select({ runId: runEvents.runId, seq: runEvents.seq, payload: runEvents.payload })
        .from(runEvents)
        .where(inArray(runEvents.runId, runs.map((r) => r.id)))
        .orderBy(asc(runEvents.runId), asc(runEvents.seq))
    : [];
  const messages = await server.ctx.db
    .select({ id: sessionMessages.id, sessionId: sessionMessages.sessionId, source: sessionMessages.source, text: sessionMessages.text })
    .from(sessionMessages)
    .where(inArray(sessionMessages.sessionId, sessionIds))
    .orderBy(asc(sessionMessages.createdAt), asc(sessionMessages.id));
  return { runs, events, messages };
}

async function worktreeOf(server: Server, sessionId: string): Promise<string> {
  const [repo] = await server.ctx.db.select().from(repositories).where(eq(repositories.projectId, server.projectId));
  return server.ctx.worktrees.worktreePath(sessionId, repo!.name);
}

async function status(dir: string): Promise<string[]> {
  const { stdout } = await git("git", ["-C", dir, "status", "--porcelain=v1", "--untracked-files=all"]);
  return stdout.split("\n").filter(Boolean).filter((l) => !l.endsWith(".bento-fake-output")).sort();
}

async function head(repo: string, branch: string): Promise<string> {
  return (await git("git", ["-C", repo, "rev-parse", `refs/heads/${branch}`])).stdout.trim();
}

const base = (server: Server, chatId: string) => `/api/projects/${server.projectId}/chat/sessions/${chatId}/handoff`;

async function plan(from: Server, chatId: string) {
  return json<Record<string, unknown> & { refusal: string | null; agentWorking: boolean }>(await from.app.request(base(from, chatId)));
}

/** Plan, check, export, import and complete, as the Mac app relays it. */
async function move(from: Server, to: Server, chatId: string) {
  const p = await plan(from, chatId);
  assert.equal(p.refusal, null, "the workstream can move");
  const check = await json<{ ok: boolean; fullBundle: string[]; replacesPointer: boolean; items: { kind: string; status: string; message: string }[] }>(
    await post(to, "/api/handoff/check", { plan: p, source: from.name, destination: to.name }),
  );
  assert.ok(check.ok, `the destination takes it: ${JSON.stringify(check.items)}`);
  const handoffId = randomUUID();
  const exported = await post(from, `${base(from, chatId)}/export`, { handoffId, destination: to.name, fullBundle: check.fullBundle });
  assert.equal(exported.status, 200, `the export streams: ${exported.status === 200 ? "" : await exported.clone().text()}`);
  const archive = Buffer.from(await exported.arrayBuffer());
  const imported = await to.app.request("/api/handoff/import", { method: "POST", body: archive });
  assert.equal(imported.status, 201, `the import lands: ${await imported.clone().text()}`);
  const result = (await imported.json()) as { kind: string; chatId: string; threads: number };
  assert.equal(result.kind, "workstream");
  assert.equal(result.chatId, chatId);
  await json(await post(from, `${base(from, chatId)}/complete`, { handoffId, destination: to.name }));
  return { archive, handoffId, check };
}

async function startChat(server: Server, prompt: string): Promise<{ sessionId: string; chatId: string }> {
  const started = await json<{ sessionId: string; chatId: string }>(await post(server, `/api/projects/${server.projectId}/chat/start`, { prompt }));
  await quiet(server);
  return started;
}

before(async () => {
  const repoA = await mkdtemp(path.join(tmpdir(), "bento-ws-repo-a-"));
  await git("git", ["-C", repoA, "init", "-q", "-b", "main"]);
  await writeFile(path.join(repoA, "README.md"), "fixture\n");
  await git("git", ["-C", repoA, "add", "-A"]);
  await git("git", ["-C", repoA, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "init"]);
  const parent = await mkdtemp(path.join(tmpdir(), "bento-ws-repo-b-"));
  const repoB = path.join(parent, path.basename(repoA));
  await git("git", ["clone", "-q", repoA, repoB]);
  await git("git", ["-C", repoA, "remote", "add", "origin", REMOTE]);
  await git("git", ["-C", repoB, "remote", "set-url", "origin", REMOTE]);
  a = await makeServer("a", repoA);
  b = await makeServer("b", repoB);
});

after(async () => {
  for (const server of [a, b]) {
    if (!server) continue;
    server.http.close();
    await server.ctx.boss.stop({ close: true, timeout: 1000 });
    await server.ctx.pool.end();
  }
});

test("a workstream moves with its threads, works on the other machine, and comes back", { timeout: 300_000 }, async () => {
  await post(a, `/api/projects/${a.projectId}/chat`, { goal: "Ship the fake work", memory: "- the word is PELICAN" }, "PATCH");
  const chat = await startChat(a, "Please SPAWN_THREAD for the fake work");
  await json(await post(a, `/api/sessions/${chat.sessionId}/message`, { text: "SPAWN_THREAD once more" }));
  await quiet(a);
  const { threads } = await cardsOf(a, chat.chatId);
  assert.equal(threads.length, 2, "two threads");
  const [finished, open] = threads as [typeof threads[number], typeof threads[number]];

  // One thread finished with no worktree left, the other with uncommitted work.
  await a.ctx.db.update(sessions).set({ status: "done" }).where(eq(sessions.id, finished.id));
  const [repo] = await a.ctx.db.select().from(repositories).where(eq(repositories.projectId, a.projectId));
  await a.ctx.worktrees.removeWorkspace([{ name: repo!.name, localPath: repo!.localPath }], finished.id);
  const worktree = await worktreeOf(a, open.id);
  await writeFile(path.join(worktree, "thread.txt"), "committed\n");
  await git("git", ["-C", worktree, "add", "thread.txt"]);
  await git("git", ["-C", worktree, "-c", "user.email=t@t.test", "-c", "user.name=t", "commit", "-qm", "thread work"]);
  await writeFile(path.join(worktree, "README.md"), "fixture\nnot committed\n");
  await writeFile(path.join(worktree, "scratch.txt"), "untracked\n");
  const statusA = await status(worktree);
  // Filed in a lane, with a branch waiting for the work after its merge.
  const laneA = (await a.ctx.db.select().from(stages).where(eq(stages.pipelineId, finished.pipelineId)).orderBy(asc(stages.position))).at(-1)!;
  await a.ctx.db.update(sessions).set({ boardStageId: laneA.id, followUpBranch: `${finished.branchName}-2` }).where(eq(sessions.id, finished.id));
  const headA = await head(a.repo, open.branchName!);

  const ids = [chat.sessionId, finished.id, open.id];
  const before = await transcript(a, ids);
  const toldBefore = threads.map((t) => t.coordinatorTold);
  assert.ok(toldBefore.every((t) => t.eventId), "both threads were reported");

  const p = await plan(a, chat.chatId);
  assert.equal((p.threads as unknown[]).length, 2);
  const { archive, check } = await move(a, b, chat.chatId);
  assert.ok(check.items.some((i) => i.kind === "context" && /come along/.test(i.message)), "b had no project context, so a's comes along");

  // On b: the chat, both threads and every line, ids included.
  const onB = await cardsOf(b, chat.chatId);
  assert.equal(onB.chat.movedTo, null);
  assert.equal(onB.threads.length, 2);
  assert.deepEqual(await transcript(b, ids), before, "the transcript is identical");
  const finishedB = onB.threads.find((t) => t.id === finished.id)!;
  const [laneB] = await b.ctx.db.select().from(stages).where(eq(stages.id, finishedB.boardStageId!));
  assert.equal(laneB!.name, laneA.name, "a thread keeps its lane by name");
  assert.equal(finishedB.followUpBranch, `${finished.branchName}-2`);
  const [chatB] = await b.ctx.db.select().from(sessions).where(eq(sessions.id, chat.sessionId));
  assert.equal(chatB!.kind, "coordinator");
  const [sharedB] = await b.ctx.db.select().from(projectCoordinators).where(eq(projectCoordinators.projectId, b.projectId));
  assert.equal(sharedB!.goal, "Ship the fake work");
  assert.match(sharedB!.memory ?? "", /PELICAN/);
  for (const t of onB.threads) assert.equal(t.coordinatorId, sharedB!.id, "a thread belongs to b's project coordinator");
  assert.equal(await head(b.repo, open.branchName!), headA);
  assert.deepEqual(await status(await worktreeOf(b, open.id)), statusA, "the thread's work is still uncommitted");
  assert.equal(await exists(await worktreeOf(b, finished.id)), false, "the finished thread came as history only");

  // Nothing already told is told again.
  await tellAllCoordinators(b.ctx);
  assert.deepEqual((await transcript(b, ids)).messages, before.messages, "no report is repeated");

  // The same archive again is a no-op.
  const again = await b.app.request("/api/handoff/import", { method: "POST", body: archive });
  assert.equal(again.status, 200);

  // a keeps pointers that refuse work, and its chat list says where the workstream went.
  for (const id of ids) {
    const refused = await post(a, `/api/sessions/${id}/message`, { text: "still here?" });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /moved to b/);
  }
  const viewA = await json<{ sessions: { id: string; movedTo: string | null }[]; threads: { id: string }[] }>(
    await a.app.request(`/api/projects/${a.projectId}/chat`),
  );
  assert.equal(viewA.sessions.find((s) => s.id === chat.chatId)?.movedTo, "b");
  assert.deepEqual(viewA.threads, [], "moved threads leave a's thread list");
  const [profile] = await a.ctx.db.select().from(agentProfiles).limit(1);
  const byPerson = await post(a, `/api/projects/${a.projectId}/chat/threads`, { session: chat.chatId, agentProfileId: profile!.id, prompt: "one more" });
  assert.equal(byPerson.status, 409, "a pointer starts no thread");
  const agentSwitch = await post(a, `/api/projects/${a.projectId}/chat`, { session: chat.chatId, coordinator: { cli: "fake", model: "fake-2" } }, "PATCH");
  assert.equal(agentSwitch.status, 409);
  const messagesA = (await transcript(a, ids)).messages.length;
  await tellAllCoordinators(a.ctx);
  assert.equal((await transcript(a, ids)).messages.length, messagesA, "a pointer is never told anything");

  // b carries on: the chat starts a third thread there, and the open thread takes a turn.
  await json(await post(b, `/api/sessions/${chat.sessionId}/message`, { text: "SPAWN_THREAD on b" }));
  await quiet(b);
  await json(await post(b, `/api/sessions/${open.id}/message`, { text: "keep going on b" }));
  await quiet(b);
  const afterB = await cardsOf(b, chat.chatId);
  assert.equal(afterB.threads.length, 3, "a thread started on b");
  const lastOpen = await b.ctx.db.select().from(agentRuns).where(eq(agentRuns.sessionId, open.id)).orderBy(asc(agentRuns.queuedAt));
  assert.equal(lastOpen.at(-1)!.status, "succeeded");
  const viewB = await json<{ threads: { id: string }[] }>(await b.app.request(`/api/projects/${b.projectId}/chat`));
  assert.equal(viewB.threads.length, 3);

  // And back to a, which replaces its pointers.
  const allIds = [chat.sessionId, ...afterB.threads.map((t) => t.id)];
  const beforeBack = await transcript(b, allIds);
  const back = await move(b, a, chat.chatId);
  assert.ok(back.check.replacesPointer);
  assert.deepEqual(await transcript(a, allIds), beforeBack, "a has every run, b's included");
  const onA = await cardsOf(a, chat.chatId);
  assert.equal(onA.chat.movedTo, null);
  assert.equal(onA.threads.length, 3);
  assert.ok(onA.threads.every((t) => !t.movedTo));
  const onBNow = await cardsOf(b, chat.chatId);
  assert.equal(onBNow.chat.movedTo, "a");
  await json(await post(a, `/api/sessions/${chat.sessionId}/message`, { text: "home again" }));
  await quiet(a);
  const homeRuns = await a.ctx.db.select().from(agentRuns).where(eq(agentRuns.sessionId, chat.sessionId)).orderBy(asc(agentRuns.queuedAt));
  assert.equal(homeRuns.at(-1)!.status, "succeeded");
});

test("a cut archive is refused and a cancelled move leaves the workstream working", { timeout: 120_000 }, async () => {
  const chat = await startChat(a, "Hello.");
  const p = await plan(a, chat.chatId);
  const check = await json<{ fullBundle: string[] }>(await post(b, "/api/handoff/check", { plan: p }));
  const handoffId = randomUUID();
  const exported = await post(a, `${base(a, chat.chatId)}/export`, { handoffId, destination: "b", fullBundle: check.fullBundle });
  assert.equal(exported.status, 200);
  const archive = Buffer.from(await exported.arrayBuffer());

  const busy = await post(a, `/api/sessions/${chat.sessionId}/message`, { text: "now?" });
  assert.equal(busy.status, 409, "a moving chat takes no message");

  const cut = await b.app.request("/api/handoff/import", { method: "POST", body: archive.subarray(0, archive.length - 40) });
  assert.equal(cut.status, 400);
  const [none] = await b.ctx.db.select().from(projectSessions).where(eq(projectSessions.id, chat.chatId));
  assert.equal(none, undefined, "nothing of it was written on b");

  await json(await post(a, `${base(a, chat.chatId)}/cancel`, { handoffId }));
  await json(await post(a, `/api/sessions/${chat.sessionId}/message`, { text: "still mine" }));
  await quiet(a);
  const late = await post(a, `${base(a, chat.chatId)}/complete`, { handoffId, destination: "b" });
  assert.equal(late.status, 409);
  const { chat: row } = await cardsOf(a, chat.chatId);
  assert.equal(row.movedTo, null);
});

test("a lapsed move of a workstream used again is stale, and the destination gives its copy back", { timeout: 120_000 }, async () => {
  const chat = await startChat(a, "Lapse.");
  const p = await plan(a, chat.chatId);
  const check = await json<{ fullBundle: string[] }>(await post(b, "/api/handoff/check", { plan: p, source: "a" }));
  const handoffId = randomUUID();
  const exported = await post(a, `${base(a, chat.chatId)}/export`, { handoffId, destination: "b", fullBundle: check.fullBundle });
  const imported = await b.app.request("/api/handoff/import", { method: "POST", body: Buffer.from(await exported.arrayBuffer()) });
  assert.equal(imported.status, 201);

  await a.ctx.db.update(sessions).set({ movingSince: new Date(Date.now() - 11 * 60_000) }).where(eq(sessions.id, chat.sessionId));
  assert.equal((await post(a, `${base(a, chat.chatId)}/keep`, { handoffId })).status, 409, "a lapsed lock is not taken back");
  await json(await post(a, `/api/sessions/${chat.sessionId}/message`, { text: "used again" }));
  await quiet(a);

  const done = await post(a, `${base(a, chat.chatId)}/complete`, { handoffId, destination: "b" });
  assert.equal(done.status, 409);
  assert.equal(((await done.json()) as { code: string }).code, "HANDOFF_STALE");
  const { chat: row } = await cardsOf(a, chat.chatId);
  assert.equal(row.movedTo, null);

  await json(await post(b, "/api/handoff/discard", { kind: "workstream", chatId: chat.chatId, handoffId, source: "a" }));
  const onB = await cardsOf(b, chat.chatId);
  assert.equal(onB.chat.movedTo, "a", "b's copy became a pointer");
  const refused = await post(b, `/api/sessions/${chat.sessionId}/message`, { text: "here?" });
  assert.equal(refused.status, 409);

  // The pointer does not stand in the way of a later move.
  await move(a, b, chat.chatId);
  const moved = await cardsOf(b, chat.chatId);
  assert.equal(moved.chat.movedTo, null);
});
