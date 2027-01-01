import { and, asc, desc, eq } from "drizzle-orm";
import { sessionPullRequests, projects, repositories, type Db } from "@bento/db";
import { parseRepoUrl } from "@bento/github";
import { cardBranch } from "./orchestrator/branch-rotation.js";

export interface SessionPullRequestTarget {
  repoUrl: string;
  number: number;
  url: string;
  /** Null when the repository left the project, or for a hand-linked number. */
  name: string | null;
  defaultBranch: string | null;
}

/**
 * The pull requests of the branch the card is on now: a gate must not pass on
 * a merged pull request from a branch the card left. A hand-linked number
 * falls back to the project's repoUrl. The gate evaluator and the
 * merge-status and resolve-conflicts routes all read this list.
 */
export async function sessionPullRequestTargets(
  db: Db,
  session: { id: string; projectId: string; prNumber: number | null; branchName: string | null },
): Promise<SessionPullRequestTarget[]> {
  const rows = await db
    .select({
      repoUrl: sessionPullRequests.repoUrl,
      number: sessionPullRequests.number,
      url: sessionPullRequests.url,
      name: repositories.name,
      defaultBranch: repositories.defaultBranch,
    })
    .from(sessionPullRequests)
    .leftJoin(repositories, eq(repositories.id, sessionPullRequests.repositoryId))
    // The derived branch name, not only the stored one: a card can publish
    // before anything names its branch.
    .where(and(eq(sessionPullRequests.sessionId, session.id), eq(sessionPullRequests.branch, cardBranch(session))))
    .orderBy(asc(sessionPullRequests.createdAt));
  if (rows.length > 0) return rows;
  if (!session.prNumber) return [];

  const [project] = await db.select().from(projects).where(eq(projects.id, session.projectId));
  if (!project?.repoUrl) return [];
  const parsed = parseRepoUrl(project.repoUrl);
  if (!parsed) return [];
  // The project mirrors its first repository, whose row carries the base
  // branch.
  const [first] = await db
    .select({ name: repositories.name, defaultBranch: repositories.defaultBranch })
    .from(repositories)
    .where(eq(repositories.projectId, session.projectId))
    .orderBy(asc(repositories.position))
    .limit(1);
  return [
    {
      repoUrl: project.repoUrl,
      number: session.prNumber,
      url: `https://github.com/${parsed.owner}/${parsed.repo}/pull/${session.prNumber}`,
      name: first?.name ?? null,
      defaultBranch: first?.defaultBranch ?? null,
    },
  ];
}

export interface SessionPullRequestRecord extends SessionPullRequestTarget {
  state: string;
  branch: string;
  /** True for the pull requests of the branch the card is on now. */
  current: boolean;
}

/**
 * Every pull request the card has opened, newest first, read without touching
 * GitHub. The hand-linked fallback is excluded: the card did not open it.
 */
export async function sessionPullRequestHistory(
  db: Db,
  session: { id: string; branchName: string | null },
): Promise<SessionPullRequestRecord[]> {
  const rows = await db
    .select({
      repoUrl: sessionPullRequests.repoUrl,
      number: sessionPullRequests.number,
      url: sessionPullRequests.url,
      branch: sessionPullRequests.branch,
      state: sessionPullRequests.state,
      name: repositories.name,
      defaultBranch: repositories.defaultBranch,
    })
    .from(sessionPullRequests)
    .leftJoin(repositories, eq(repositories.id, sessionPullRequests.repositoryId))
    .where(eq(sessionPullRequests.sessionId, session.id))
    .orderBy(desc(sessionPullRequests.createdAt))
    /** Bounded because the drawer asks GitHub about each row on every settled run. */
    .limit(50);
  const live = cardBranch(session);
  return rows.map((row) => ({ ...row, current: row.branch === live }));
}

/**
 * "merged" only on the merged flag: a pull request closed without merging is
 * also state "closed".
 */
export function pullRequestStateOf(pr: { state: string; merged: boolean }): "merged" | "open" | "closed" {
  if (pr.merged) return "merged";
  return pr.state === "open" ? "open" : "closed";
}
