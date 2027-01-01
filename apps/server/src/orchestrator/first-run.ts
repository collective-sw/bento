import { and, asc, desc, eq, isNull, ne } from "drizzle-orm";
import { agentRuns, features, stages, type Db } from "@bento/db";
import { defaultFeatureBranch } from "./feature-lifecycle.js";
import { NOT_COORDINATOR } from "./project-chat.js";

type Feature = typeof features.$inferSelect;

export const NO_AGENT_TO_START =
  "No agent has worked in this project yet, so Bento does not know which one should answer. Start a new session first, then message this one.";

/** The lane a run names: the one the session is filed under, else the first. */
export async function laneForRun(db: Db, feature: Feature): Promise<string | null> {
  if (feature.boardStageId) return feature.boardStageId;
  const [first] = await db
    .select({ id: stages.id })
    .from(stages)
    .where(eq(stages.pipelineId, feature.pipelineId))
    .orderBy(asc(stages.position))
    .limit(1);
  return first?.id ?? null;
}

/** The agent of the project's newest session, which a session with no agent yet starts on. */
export async function latestProjectAgent(db: Db, projectId: string): Promise<string | null> {
  const [run] = await db
    .select({ id: agentRuns.agentProfileId })
    .from(agentRuns)
    .innerJoin(features, eq(features.id, agentRuns.featureId))
    .where(and(eq(features.projectId, projectId), NOT_COORDINATOR, ne(agentRuns.role, "judge")))
    .orderBy(desc(agentRuns.queuedAt))
    .limit(1);
  return run?.id ?? null;
}

/** What a session filed before any agent worked it asks for, then what the person wrote. */
export function openingPrompt(feature: Pick<Feature, "title" | "description">, message = ""): string {
  return [feature.title, feature.description, message].map((part) => part.trim()).filter(Boolean).join("\n\n");
}

/** Publishing reads the session's branch, so its first run names it. */
export async function nameBranch(db: Db, feature: Feature): Promise<void> {
  if (feature.branchName) return;
  await db
    .update(features)
    .set({ branchName: defaultFeatureBranch(feature) })
    .where(and(eq(features.id, feature.id), isNull(features.branchName)));
}
