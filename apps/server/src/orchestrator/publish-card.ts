import { and, asc, desc, eq, ne } from "drizzle-orm";
import { features, repositories, sandboxes, type Db } from "@bento/db";
import { uncommittedChanges, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { githubConnectionFor } from "../github.js";
import { pullRequestTemplateFor } from "../settings.js";
import { driverForSandbox } from "./sandbox-driver.js";
import { takeFollowUpBranch } from "./follow-up-branch.js";
import { publishFeatureBranches, type PublishableRepository } from "./publish.js";
import { applyPendingPullRequestUpdates } from "./pull-request-updates.js";
import { recoverAncestryPublishFailures, type RebaseTarget, type RecoverAncestryPublishResult } from "./rebase-run.js";
import { linkGitHubRemotes } from "./repo-remote.js";

/** What every door without a GitHub connection says, kept in one place. */
export const GITHUB_NOT_CONNECTED =
  "no GitHub connection is configured. Save a GitHub token under Settings, GitHub, or install the GitHub App, then try again.";

type Feature = typeof features.$inferSelect;

/**
 * Publishes a card's branch and opens or updates its pull requests. The
 * server pushes, never the agent: a push credential must not enter a sandbox.
 * A host driver reads worktrees and a clone driver exports bundles.
 */
export async function publishCard(ctx: AppContext, tx: Db, card: Feature, by: string, defer: (task: () => void) => void) {
  let feature = card;
  if (!feature.branchName) {
    return { refused: "this session has no branch yet; send it a message to start an agent first" };
  }
  const publisher = (await githubConnectionFor(ctx)) ?? null;
  const selected = await tx
    .select()
    .from(repositories)
    .where(eq(repositories.projectId, feature.projectId))
    .orderBy(asc(repositories.position));
  if (selected.length === 0) {
    return { refused: "the project has no repositories, so there is nothing to publish" };
  }
  // Repositories added by path before their remote was read have no URL,
  // so it is read here.
  const repoRows = await linkGitHubRemotes(tx, selected);
  const template = await pullRequestTemplateFor(ctx);

  // The row picks the driver: a clone driver exports bundles, a host
  // driver reads its worktrees.
  const [sandbox] = await tx
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.featureId, feature.id), ne(sandboxes.status, "destroyed")))
    .orderBy(desc(sandboxes.createdAt))
    .limit(1);
  let publishDriver: SandboxDriver;
  try {
    publishDriver = sandbox ? driverForSandbox(ctx.drivers, sandbox, ctx) : ctx.drivers.default;
  } catch (err) {
    return { refused: err instanceof Error ? err.message : "no driver configured on this server" };
  }
  if (feature.followUpBranch) {
    // Not on `tx`: the push below records itself on this row over another
    // connection, and would wait on a transaction that is waiting on it.
    const taken = await takeFollowUpBranch(ctx, ctx.db, {
      featureId: feature.id,
      driver: publishDriver,
      handle: sandbox ? { externalId: sandbox.externalId, provider: publishDriver.provider, workdir: sandbox.workdir } : undefined,
      repositories: repoRows,
    });
    const [fresh] = await ctx.db.select().from(features).where(eq(features.id, feature.id)).limit(1);
    if (fresh) feature = fresh;
    if (!taken && feature.followUpBranch) {
      return { refused: "this session's pull request was already merged and nothing has been committed since, so there is nothing to publish" };
    }
  }
  const branch = feature.branchName!;
  const exportRepository = publishDriver.exportRepository?.bind(publishDriver);
  let publishable: PublishableRepository[];
  if (exportRepository) {
    // The sandbox outlives the run that made it, so the latest row not
    // destroyed is the one to read. A card with none has never run.
    if (!sandbox) {
      return { refused: "this session has no sandbox yet; send it a message to start an agent first, then publish" };
    }
    const handle: SandboxHandle = {
      externalId: sandbox.externalId,
      provider: publishDriver.provider,
      workdir: sandbox.workdir,
    };
    publishable = repoRows.map((row) => {
      const githubRepoId = row.githubRepoId ? Number(row.githubRepoId) : undefined;
      return {
        id: row.id,
        name: row.name,
        repoUrl: row.repoUrl,
        githubRepoId: Number.isSafeInteger(githubRepoId) ? githubRepoId! : null,
        defaultBranch: row.defaultBranch,
        exportBundle: () => exportRepository(handle, row.name, row.defaultBranch),
      };
    });
  } else {
    // Ensured, not assumed: worktrees are cleaned up over time, and a
    // fresh one at the branch still answers correctly.
    const prepared = await ctx.worktrees.ensureAll(
      repoRows.map((r) => ({ name: r.name, localPath: r.localPath, defaultBranch: r.defaultBranch })),
      feature.id,
      branch,
    );
    publishable = repoRows.map((row) => {
      const preparedRepo = prepared.find((p) => p.name === row.name);
      const githubRepoId = row.githubRepoId ? Number(row.githubRepoId) : undefined;
      return {
        id: row.id,
        name: row.name,
        repoUrl: row.repoUrl,
        githubRepoId: Number.isSafeInteger(githubRepoId) ? githubRepoId! : null,
        defaultBranch: row.defaultBranch,
        ...(preparedRepo ? { worktreePath: preparedRepo.worktreePath } : {}),
      };
    });
  }
  const { published, pushed, failures } = await publishFeatureBranches(ctx.db, publisher, {
    featureId: feature.id,
    featureTitle: feature.title,
    branch,
    repositories: publishable,
    template,
  });
  const rebaseTargets: RebaseTarget[] = failures.map((f) => ({
    name: f.name,
    defaultBranch: publishable.find((r) => r.name === f.name)?.defaultBranch ?? "main",
  }));
  const recovery: RecoverAncestryPublishResult = publisher ? await recoverAncestryPublishFailures(
    ctx,
    tx,
    feature,
    failures,
    rebaseTargets,
    {
      publisher,
      branch,
      repositories: publishable,
      template,
    },
    by,
    defer,
  ) : { draftPublished: [], draftFailures: [] };
  const ancestryNames = new Set(
    failures.filter((f) => recovery.draftPublished.some((p) => p.name === f.name)).map((f) => f.name),
  );
  const allPublished = [...published, ...recovery.draftPublished];
  // As in a run's publish: what an agent asked the pull request to say,
  // and no publish applied yet, lands now.
  if (publisher && allPublished.length > 0) {
    await applyPendingPullRequestUpdates(ctx.db, publisher, {
      featureId: feature.id,
      branch,
      targets: allPublished,
    });
  }
  const remainingFailures = [
    ...failures.filter((f) => !ancestryNames.has(f.name)),
    ...recovery.draftFailures,
  ];
  const rebaseRun = recovery.rebaseRun;
  if (allPublished.length > 0) {
    ctx.bus.emitBoardEvent({
      type: "feature_updated",
      projectId: feature.projectId,
      featureId: feature.id,
      status: feature.status,
      currentStageId: feature.currentStageId,
    });
  }
  if (rebaseRun) {
    ctx.bus.emitBoardEvent({
      type: "run_updated",
      projectId: feature.projectId,
      featureId: feature.id,
      runId: rebaseRun.id,
      status: "queued",
    });
  }
  const nothing = allPublished.length === 0 && pushed.length === 0 && remainingFailures.length === 0 && !rebaseRun;
  return {
    published: allPublished,
    pushed,
    failures: remainingFailures,
    rebaseRun: rebaseRun ?? null,
    uncommitted: nothing ? await uncommittedRepositories(publishable) : [],
  };
}

/** The repositories whose checkout holds edits nobody committed, which a publish cannot push. */
async function uncommittedRepositories(repositories: PublishableRepository[]): Promise<string[]> {
  const names: string[] = [];
  for (const repo of repositories) {
    if (repo.worktreePath && (await uncommittedChanges(repo.worktreePath).catch(() => ""))) names.push(repo.name);
  }
  return names;
}
