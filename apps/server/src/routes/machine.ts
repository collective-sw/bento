import os from "node:os";
import { Hono } from "hono";
import { MODEL_GUIDANCE, agentCli } from "@bento/core";
import { migrationStatus } from "@bento/db";
import { agentSignIn, savedAccess } from "../agent-sign-in.js";
import type { AppContext } from "../context.js";
import { readHostFree } from "../disk-space.js";
import { remoteAccessEnabled } from "../env.js";
import { githubConnectionFor } from "../github.js";
import { toolAvailability } from "../tool-availability.js";

/**
 * `GET /api/machine`: what a client needs to know about the computer a local
 * server runs on, to show it beside the others it is connected to.
 */
export function machineRoutes(ctx: AppContext) {
  return new Hono().get("/", async (c) => {
    const driver = ctx.drivers.default;
    const tools = MODEL_GUIDANCE.filter((tool) => tool.cli !== "fake");
    const [migrations, freeBytes, github, installed, logins] = await Promise.all([
      migrationStatus(ctx.pool).catch(() => null),
      readHostFree(ctx.env.BENTO_DATA_DIR).catch(() => null),
      githubConnectionFor(ctx).catch(() => null),
      toolAvailability(ctx, driver, tools.map((tool) => tool.binary)),
      savedAccess(ctx).then((saved) =>
        Promise.all(
          tools.map((tool) => {
            const cli = agentCli.safeParse(tool.cli);
            return cli.success ? agentSignIn(cli.data, saved) : null;
          }),
        ),
      ),
    ]);
    return c.json({
      version: ctx.version ?? null,
      migrations,
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      sandboxDriver: driver.provider,
      mode: ctx.env.BENTO_MODE,
      remoteAccess: remoteAccessEnabled(ctx.env),
      canPublish: Boolean(github),
      dataDirFreeBytes: freeBytes,
      agents: tools.map((tool, i) => ({
        cli: tool.cli,
        label: tool.label,
        // Null when the sandbox could not be asked, which is not "missing".
        installed: installed ? (installed[tool.binary] ?? false) : null,
        // Null when nothing here can tell, which is not "signed out".
        signedIn: logins[i]?.signedIn ?? null,
        needs: logins[i]?.needs ?? null,
      })),
    });
  });
}
