import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { and, asc, eq } from "drizzle-orm";
import { sessionPullRequests, sessions, type Db } from "@bento/db";
import { collectExec, repositoryPathIn, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { cardBranch, mergedSentence } from "./branch-rotation.js";

const run = promisify(execFile);

const CHECK_TIMEOUT_MS = 30_000;

/**
 * Exit 0 when the checkout holds work: a commit the base lacks, or an edit to
 * a tracked file. Untracked files do not count, because an earlier run may
 * have left them. Neither does a checkout still on the merged branch ($2),
 * whose commits a squash merge leaves outside the base.
 */
const HAS_WORK = [
  `git rev-parse --git-dir >/dev/null 2>&1 || exit 1`,
  `[ "$(git symbolic-ref --short -q HEAD)" != "$2" ] || exit 1`,
  `[ -z "$(git status --porcelain --untracked-files=no)" ] || exit 0`,
  `base="origin/$1"`,
  `git rev-parse --verify --quiet "$base^{commit}" >/dev/null || base="$1"`,
  `[ "$(git rev-list --count "$base..HEAD")" -gt 0 ]`,
].join("\n");

export interface Workspace {
  sessionId: string;
  driver: SandboxDriver;
  /** Needed only by a clone driver, whose checkouts are inside its machine. */
  handle?: SandboxHandle | undefined;
  repositories: { name: string; defaultBranch: string }[];
}

/**
 * Moves the card onto its follow-up branch once a checkout holds work, and
 * returns the line that says so. Null when no branch is waiting or nothing
 * changed. Called wherever work may have appeared: a turn's end, a run's end,
 * a publish, the start of the next run, and an idle card's save.
 */
export async function takeFollowUpBranch(ctx: AppContext, db: Db, workspace: Workspace): Promise<{ branch: string; note: string } | null> {
  const [session] = await db.select().from(sessions).where(eq(sessions.id, workspace.sessionId)).limit(1);
  const branch = session?.followUpBranch;
  if (!session || !branch) return null;
  if (!(await anyHasWork(ctx, workspace, cardBranch(session)))) return null;

  // Its pull request rows stay as the card's record, under the branch that merged.
  const [taken] = await db
    .update(sessions)
    .set({ branchName: branch, followUpBranch: null, prNumber: null })
    .where(and(eq(sessions.id, session.id), eq(sessions.followUpBranch, branch)))
    .returning({ id: sessions.id });
  if (!taken) return null;

  const merged = await db
    .select({ number: sessionPullRequests.number })
    .from(sessionPullRequests)
    .where(and(eq(sessionPullRequests.sessionId, session.id), eq(sessionPullRequests.branch, cardBranch(session))))
    .orderBy(asc(sessionPullRequests.createdAt));
  ctx.bus.emitBoardEvent({
    type: "session_updated",
    projectId: session.projectId,
    sessionId: session.id,
    status: session.status,
    currentStageId: session.currentStageId,
  });
  return {
    branch,
    note: `${mergedSentence(merged)}, so these changes are on a new branch, ${branch}. The next publish opens a new pull request.`,
  };
}

async function anyHasWork(ctx: AppContext, workspace: Workspace, mergedBranch: string): Promise<boolean> {
  const answers = await Promise.all(
    workspace.repositories.map(async (repo) => {
      const argv = ["-c", HAS_WORK, "sh", repo.defaultBranch, mergedBranch];
      try {
        if (workspace.driver.workspace === "host") {
          await run("sh", argv, { cwd: ctx.worktrees.worktreePath(workspace.sessionId, repo.name), timeout: CHECK_TIMEOUT_MS });
          return true;
        }
        if (!workspace.handle) return false;
        const cwd = repositoryPathIn(workspace.handle.workdir, repo.name);
        const result = await collectExec(workspace.driver.exec(workspace.handle, ["sh", ...argv], { cwd, timeoutMs: CHECK_TIMEOUT_MS }));
        return result.exitCode === 0;
      } catch {
        // Unanswered reads as unchanged: the branch still waits, and the next turn or run asks again.
        return false;
      }
    }),
  );
  return answers.some(Boolean);
}
