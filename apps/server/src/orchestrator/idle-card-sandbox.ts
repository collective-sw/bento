import { and, asc, eq, gte, inArray, isNotNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { agentRuns, sessions, repositories, sandboxes } from "@bento/db";
import { parseRepoUrl, type GitHubPublisher } from "@bento/github";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { githubConnectionFor } from "../github.js";
import { SandboxGone, requireSandbox } from "./sandbox-gone.js";
import { workBranch } from "./branch-rotation.js";
import { takeFollowUpBranch } from "./follow-up-branch.js";
import { sessionBranchLease, pushBranches, recordSessionPush } from "./publish.js";
import { destroyAndConfirm } from "./reap-sandbox.js";
import { driverForSandbox, SandboxDriverUnavailable } from "./sandbox-driver.js";
import { SandboxInUse } from "./sandbox-usage.js";
import { ACTIVE_RUN_STATUSES } from "./start-run.js";

/** A card's sandbox goes after this long with nothing happening on the card. */
export const CARD_SANDBOX_IDLE_MS = 5 * 24 * 60 * 60 * 1000;

export const IDLE_WORK_COMMIT_MESSAGE = "Save uncommitted work before Bento released this session's idle sandbox";

/** What a test puts in place of GitHub. Production passes nothing. */
export interface IdleCardPushOptions {
  publisher?: GitHubPublisher;
  remoteUrl?: (owner: string, repo: string) => string;
}

/** The branch could not be pushed, so the machine is its only copy and stays. */
export class CardBranchNotSaved extends Error {
  constructor(sessionId: string, reason: string) {
    super(`session ${sessionId}'s branch is not on GitHub: ${reason}`);
    this.name = "CardBranchNotSaved";
  }
}

/**
 * Releases the sandbox of every card idle past CARD_SANDBOX_IDLE_MS. The
 * query only nominates: each card is read again under its lock.
 */
export async function reapIdleCardSandboxes(
  ctx: AppContext,
  options: { now?: Date; push?: IdleCardPushOptions } = {},
): Promise<void> {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - CARD_SANDBOX_IDLE_MS);
  const candidates = await ctx.db
    .selectDistinct({ sessionId: sandboxes.sessionId })
    .from(sandboxes)
    .innerJoin(sessions, eq(sessions.id, sandboxes.sessionId))
    .where(
      and(
        ne(sandboxes.status, "destroyed"),
        // Done and cancelled cards are the finished card reaper's.
        notInArray(sessions.status, ["done", "cancelled"]),
        lt(sql`coalesce(${sandboxes.lastUsedAt}, ${sandboxes.updatedAt})`, cutoff),
      ),
    );
  for (const { sessionId } of candidates) {
    if (!sessionId) continue;
    try {
      await reapIdleCardSandbox(ctx, sessionId, options);
    } catch (err) {
      // A machine somebody started using in between is not a failure; the
      // next sweep asks again.
      if (err instanceof SandboxInUse) continue;
      console.warn(`could not release the idle sandbox of session ${sessionId}:`, err);
      ctx.analytics?.captureException(err, null, null, { feature_id: sessionId, source: "card_idle_reap" });
    }
  }
}

/**
 * Releases one idle card's sandbox and answers whether it went. On a clone
 * driver, uncommitted work is committed and the branch pushed under the
 * publish lease first; a card that cannot be saved keeps its machine. On a
 * host driver only the container goes.
 */
export async function reapIdleCardSandbox(
  ctx: AppContext,
  sessionId: string,
  options: { now?: Date; push?: IdleCardPushOptions } = {},
): Promise<boolean> {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - CARD_SANDBOX_IDLE_MS);
  if (!(await cardIdleSince(ctx.db, sessionId, cutoff))) return false;

  const rows = await liveCardSandboxes(ctx.db, sessionId);
  if (rows.length === 0) return false;
  try {
    await saveCardBranch(ctx, sessionId, rows, options.push ?? {});
  } catch (err) {
    if (!(err instanceof CardBranchNotSaved)) throw err;
    console.warn(`${err.message}; keeping its sandbox`);
    ctx.analytics?.captureException(err, null, null, { feature_id: sessionId, source: "card_idle_branch_unsaved" });
    return false;
  }

  /*
   * Under the card's lock (startRunIfIdle's). Card and rows are read again:
   * saving takes minutes and wakes a hibernated machine into a new
   * generation. A machine made since stays.
   */
  const asked = new Set(rows.map((row) => row.id));
  return ctx.db.transaction(async (tx) => {
    await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).for("update");
    if (!(await cardIdleSince(tx, sessionId, cutoff))) {
      console.log(`session ${sessionId} was used while its branch was being saved; keeping its sandbox`);
      return false;
    }
    const fresh = (await liveCardSandboxes(tx, sessionId)).filter((row) => asked.has(row.id));
    let released = false;
    for (const row of fresh) {
      if (!(await destroyAndConfirm(ctx, row, `idle session ${sessionId}`))) continue;
      await tx.update(sandboxes).set({ status: "destroyed" }).where(and(eq(sandboxes.id, row.id), eq(sandboxes.generation, row.generation)));
      console.log(`released sandbox ${row.externalId} of session ${sessionId}, idle since before ${cutoff.toISOString()}`);
      released = true;
    }
    return released;
  });
}

type Reader = Pick<AppContext["db"], "select">;

function liveCardSandboxes(db: Reader, sessionId: string) {
  return db
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.sessionId, sessionId), ne(sandboxes.status, "destroyed")));
}

/**
 * Whether nothing happened on the card since `cutoff`: no run, change, or
 * machine use.
 */
async function cardIdleSince(db: Reader, sessionId: string, cutoff: Date): Promise<boolean> {
  const [session] = await db
    .select({ status: sessions.status, updatedAt: sessions.updatedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!session || session.status === "done" || session.status === "cancelled") return false;
  if (session.updatedAt >= cutoff) return false;
  const [recent] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        or(
          inArray(agentRuns.status, ACTIVE_RUN_STATUSES),
          gte(agentRuns.queuedAt, cutoff),
          and(isNotNull(agentRuns.endedAt), gte(agentRuns.endedAt, cutoff)),
        ),
      ),
    )
    .limit(1);
  if (recent) return false;
  const [used] = await db
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.sessionId, sessionId),
        ne(sandboxes.status, "destroyed"),
        gte(sql`coalesce(${sandboxes.lastUsedAt}, ${sandboxes.updatedAt})`, cutoff),
      ),
    )
    .limit(1);
  return !used;
}

/** Pushes everything on a card's clone machines, or throws CardBranchNotSaved. */
async function saveCardBranch(
  ctx: AppContext,
  sessionId: string,
  rows: (typeof sandboxes.$inferSelect)[],
  push: IdleCardPushOptions,
): Promise<void> {
  const clones: { row: typeof sandboxes.$inferSelect; driver: SandboxDriver }[] = [];
  for (const row of rows) {
    let driver: SandboxDriver;
    try {
      driver = driverForSandbox(ctx.drivers, row, ctx);
    } catch (err) {
      // This process cannot reach the machine, so it cannot destroy it
      // either; the destroy below keeps the row.
      if (err instanceof SandboxDriverUnavailable) continue;
      throw err;
    }
    if (driver.workspace === "clone") clones.push({ row, driver });
  }
  if (clones.length === 0) return;

  let [session] = await ctx.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (!session) return;
  if (!session.branchName) throw new CardBranchNotSaved(sessionId, "the session has no branch name");
  const publisher = push.publisher ?? (await githubConnectionFor(ctx));
  if (!publisher) throw new CardBranchNotSaved(sessionId, "the organization has no GitHub connection");
  const repoRows = await ctx.db
    .select()
    .from(repositories)
    .where(eq(repositories.projectId, session.projectId))
    .orderBy(asc(repositories.position));
  const remoteless = repoRows.filter((repo) => !repo.repoUrl || !parseRepoUrl(repo.repoUrl));
  if (remoteless.length > 0) {
    throw new CardBranchNotSaved(sessionId, `${remoteless.map((repo) => repo.name).join(", ")} has no GitHub remote`);
  }
  // The agent the machine was made for, whose network a hibernated machine is
  // booted with.
  const [lastRun] = await ctx.db
    .select({ agentProfileId: agentRuns.agentProfileId })
    .from(agentRuns)
    .where(eq(agentRuns.sessionId, sessionId))
    .orderBy(sql`${agentRuns.queuedAt} desc`)
    .limit(1);

  for (const { row, driver } of clones) {
    if (!driver.exportRepository) throw new CardBranchNotSaved(sessionId, `${driver.provider} cannot export a branch`);
    try {
      await requireSandbox(row);
    } catch (err) {
      // Gone already, and the row now says so.
      if (err instanceof SandboxGone) continue;
      throw new CardBranchNotSaved(sessionId, `its sandbox could not be started: ${err instanceof Error ? err.message : String(err)}`);
    }
    const handle: SandboxHandle = { externalId: row.externalId, provider: driver.provider, workdir: row.workdir };
    for (const repo of repoRows) await commitLeftovers(sessionId, driver, handle, repo.name);
    const taken = await takeFollowUpBranch(ctx, ctx.db, { sessionId, driver, handle, repositories: repoRows });
    if (taken) session = { ...session, branchName: taken.branch, followUpBranch: null };
    const branch = workBranch(session);

    const outcome = await pushBranches(publisher, {
      branch,
      includeStageNotes: true,
      skipIfInBase: true,
      repositories: repoRows.map((repo) => {
        const githubRepoId = repo.githubRepoId ? Number(repo.githubRepoId) : undefined;
        return {
          id: repo.id,
          name: repo.name,
          repoUrl: repo.repoUrl,
          githubRepoId: Number.isSafeInteger(githubRepoId) ? githubRepoId! : null,
          defaultBranch: repo.defaultBranch,
          exportBundle: () => driver.exportRepository!(handle, repo.name, repo.defaultBranch),
        };
      }),
      lease: (repo) => sessionBranchLease(ctx.db, sessionId, branch, repo.repoUrl),
      record: (repo, headSha) => recordSessionPush(ctx.db, sessionId, branch, repo.repoUrl, headSha),
      ...(push.remoteUrl ? { remoteUrl: push.remoteUrl } : {}),
    });
    if (outcome.failures.length > 0) {
      throw new CardBranchNotSaved(sessionId, outcome.failures.map((f) => `${f.name}: ${f.reason}`).join("; "));
    }
  }
}

/**
 * Commits what the agent left uncommitted. Hooks are skipped: a failing hook
 * would keep the machine for good.
 */
async function commitLeftovers(
  sessionId: string,
  driver: SandboxDriver,
  handle: SandboxHandle,
  repoName: string,
): Promise<void> {
  const dir = `${handle.workdir}/${repoName}`;
  const script = [
    `cd ${shellQuote(dir)} 2>/dev/null || exit 0`,
    `[ -d .git ] || exit 0`,
    `if [ -n "$(git status --porcelain)" ]; then`,
    `  git add -A`,
    `  git -c user.name=Bento -c user.email=no-reply@usebento.ai commit --no-verify -q -m ${shellQuote(IDLE_WORK_COMMIT_MESSAGE)}`,
    `fi`,
  ].join("\n");
  const result = await collectExec(driver.exec(handle, ["sh", "-c", script], { timeoutMs: 120_000 }));
  if (result.exitCode !== 0) {
    const reason = result.stderr.trim().split("\n").at(-1) || `exit code ${result.exitCode}`;
    throw new CardBranchNotSaved(sessionId, `uncommitted files in ${repoName} could not be committed: ${reason}`);
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
