import { and, asc, eq, isNull } from "drizzle-orm";
import { pullRequestUpdates, type Db } from "@bento/db";
import { viewsAsMarkdown } from "../views/check.js";

/**
 * Publishing with no GitHub token: this machine's own git pushes the branch,
 * and GitHub's page opens the pull request, since only its API can do that.
 */

/** Where the machine's git may push. An SSH key needs nothing installed, so it is asked first. */
export function machineRemotes(owner: string, repo: string): string[] {
  return [`git@github.com:${owner}/${repo}.git`, `https://github.com/${owner}/${repo}.git`];
}

/** GitHub and its proxies refuse a long address, and an agent has to repeat this one. */
const MAX_PREFILLED_BODY = 1500;

/** GitHub's page for a new pull request, filled in. It shows the open one when there is one. */
export function newPullRequestUrl(at: { owner: string; repo: string; base: string; branch: string; title: string; body?: string | undefined }): string {
  const branchPath = (name: string) => name.split("/").map(encodeURIComponent).join("/");
  const query = new URLSearchParams({ expand: "1", title: at.title });
  const body = at.body?.trim();
  if (body && encodeURIComponent(body).length <= MAX_PREFILLED_BODY) query.set("body", body);
  return `https://github.com/${at.owner}/${at.repo}/compare/${branchPath(at.base)}...${branchPath(at.branch)}?${query}`;
}

/** The title and description an agent asked for, by repository name, not applied to a pull request yet. */
export async function pendingPullRequestText(db: Db, featureId: string, branch: string): Promise<Map<string, { title?: string; body?: string }>> {
  const rows = await db
    .select()
    .from(pullRequestUpdates)
    .where(
      and(
        eq(pullRequestUpdates.featureId, featureId),
        eq(pullRequestUpdates.branch, branch),
        eq(pullRequestUpdates.kind, "description"),
        isNull(pullRequestUpdates.appliedAt),
      ),
    )
    .orderBy(asc(pullRequestUpdates.createdAt));
  const asked = new Map<string, { title?: string; body?: string }>();
  for (const row of rows) {
    if (row.repository === null) continue;
    const text = asked.get(row.repository) ?? {};
    if (row.title) text.title = row.title;
    if (row.body) text.body = viewsAsMarkdown(row.body);
    asked.set(row.repository, text);
  }
  return asked;
}

const REFUSED =
  /Permission denied|Permission to .+ denied|marked as read only|repository not found|repository '.+' not found|repository was not found|Authentication failed|could not read Username|terminal prompts disabled|rejected the credentials|write access to repository not granted|returned error: 40[134]/i;
const UNREACHABLE = /Host key verification failed|connect to host|Failed to connect to|Could not connect to server|Could not resolve host|Connection (?:timed out|refused|reset)/i;

/** Why this machine's git was kept out, so another address may still let it in. Null for any other failure. */
export function keptOut(err: unknown): "refused" | "unreachable" | null {
  const text = (e: unknown) => (e instanceof Error ? `${(e as { stderr?: unknown }).stderr ?? ""}\n${e.message}` : String(e));
  const said = `${text(err)}\n${err instanceof Error && err.cause !== undefined ? text(err.cause) : ""}`;
  return REFUSED.test(said) ? "refused" : UNREACHABLE.test(said) ? "unreachable" : null;
}

export function keptOutWords(why: "refused" | "unreachable", owner: string, repo: string): string {
  return why === "refused"
    ? `this machine's git may not push to ${owner}/${repo}. Give its SSH key write access on GitHub, or connect GitHub here, then try again.`
    : "this machine's git could not reach GitHub. Check its network, then try again.";
}
