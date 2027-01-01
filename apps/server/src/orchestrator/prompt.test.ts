import { REPLY_DIAGRAM_LINE } from "../views/teach.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SESSION_TITLE_MAX, sessionTitle } from "@bento/core";
import { openingPrompt } from "./first-run.js";
import { buildConflictResolutionPrompt, buildSessionPrompt, PUBLISHING_REMINDER } from "./prompt.js";

const pullRequest = { template: "## What changes does this PR add?\n\n## How can we test the changes?", file: "/workspace/pull-request.md" };

test("the prompt tells the agent how to check its work", () => {
  const prompt = buildSessionPrompt([
    { name: "api", mountPath: "/workspace/api", testCommand: "pnpm test" },
  ]);
  assert.match(prompt, /Check your work by running: pnpm test/);
  assert.match(prompt, /must pass before you finish/);
});

test("each repository's own check is named with its path", () => {
  const prompt = buildSessionPrompt([
    { name: "api", mountPath: "/workspace/api", testCommand: "go test ./..." },
    { name: "web", mountPath: "/workspace/web", testCommand: "npm test" },
  ]);
  assert.match(prompt, /- in \/workspace\/api: go test \.\/\.\.\./);
  assert.match(prompt, /- in \/workspace\/web: npm test/);
});

test("a repository without a check adds nothing to the prompt", () => {
  const prompt = buildSessionPrompt([
    { name: "api", mountPath: "/workspace/api", testCommand: null },
  ]);
  assert.doesNotMatch(prompt, /Check your work/);
});

test("a repository whose check is only whitespace is treated as having none", () => {
  const prompt = buildSessionPrompt([
    { name: "api", mountPath: "/workspace/api", testCommand: "   " },
  ]);
  assert.doesNotMatch(prompt, /Check your work/);
});

/** "git fetch origin main and develop" fails on the word "and". */
test("the conflict prompt names every base branch as a refspec", () => {
  const prompt = buildConflictResolutionPrompt("feature/x", [
    { name: "acme/web", number: 7, defaultBranch: "main" },
    { name: "acme/api", number: 9, defaultBranch: "develop" },
  ]);
  assert.match(prompt, /git fetch origin main develop/);
  assert.doesNotMatch(prompt, /main and develop/);
  assert.match(prompt, /#7/);
  assert.match(prompt, /#9/);
});

test("the conflict prompt forbids pushing and repeats no base branch", () => {
  const prompt = buildConflictResolutionPrompt("feature/x", [
    { name: "acme/web", number: 7, defaultBranch: "main" },
    { name: "acme/api", number: 9, defaultBranch: "main" },
  ]);
  assert.match(prompt, /git fetch origin main\./);
  assert.match(prompt, /Do not push/);
  assert.match(prompt, /rebase/);
});

test("an agent with the session tools is asked to set the pull request text", () => {
  const prompt = buildSessionPrompt([], undefined, undefined, true, null, pullRequest);
  assert.match(prompt, /set_pull_request/);
  assert.match(prompt, /add_pull_request_comment/);
  assert.match(prompt, /keeps them until the branch is published/);
});

test("an agent without the tools is never asked to set the pull request text", () => {
  // A tool that is not there must not be named.
  const prompt = buildSessionPrompt();
  assert.doesNotMatch(prompt, /set_pull_request/);
  assert.doesNotMatch(prompt, /add_pull_request_comment/);
});

test("a run without the session tools writes the description, in the team's template, to the workspace file", () => {
  const prompt = buildSessionPrompt([], undefined, undefined, false, null, pullRequest);
  assert.match(prompt, /If you committed code changes, write a description to \/workspace\/pull-request\.md/);
  assert.match(prompt, /never committed/);
  assert.match(prompt, /## What changes does this PR add\?\n\n## How can we test the changes\?/);
  assert.doesNotMatch(prompt, /set_pull_request tool/);
});

test("a run with the session tools fills the same template through set_pull_request", () => {
  const prompt = buildSessionPrompt([], undefined, undefined, true, null, pullRequest);
  assert.match(prompt, /If you committed code changes, call the set_pull_request tool/);
  assert.match(prompt, /## How can we test the changes\?/);
  assert.doesNotMatch(prompt, /pull-request\.md/);
});

test("a resumed session is told the current publishing rule, in place of the one it started with", () => {
  assert.match(PUBLISHING_REMINDER, /in place of anything said about it earlier/);
  assert.match(PUBLISHING_REMINDER, /If the person asks you to push, push this branch/);
  assert.match(PUBLISHING_REMINDER, /it pushes nothing by itself between publishes/);
  assert.doesNotMatch(PUBLISHING_REMINDER, /do not run git push/);
});

test("a session's prompt names no stage and promises no automatic pull request", () => {
  const prompt = buildSessionPrompt(
    [{ name: "api", mountPath: "/workspace/api", testCommand: "pnpm test" }],
    { name: "Claude Code (claude-sonnet-5)", skill: null },
    "/workspace/artifacts",
  );
  assert.doesNotMatch(prompt, /stage/i);
  assert.doesNotMatch(prompt, /docs\/bento/);
  assert.match(prompt, /Nothing from this conversation is published until the person opens a pull request/);
  assert.match(prompt, /The repository is checked out at \/workspace\/api/);
  assert.match(prompt, /Check your work by running: pnpm test/);
  assert.match(prompt, /Never merge into main or master/);
  // The fake agent reads these words as instructions.
  assert.doesNotMatch(prompt, /FAIL|SLOW|ARTIFACT|LIVE|VERDICT/);
});

test("a session is titled by the first line of its message, cut at a word", () => {
  assert.equal(sessionTitle("  \n Why does login loop?\nMore detail here"), "Why does login loop?");
  const long = sessionTitle("word ".repeat(40));
  assert.ok(long.length <= SESSION_TITLE_MAX, long);
  assert.ok(long.endsWith("…"));
  assert.doesNotMatch(long, /wor…$/);
});

test("a session is told a mermaid block draws", () => {
  assert.ok(buildSessionPrompt([], undefined, undefined, false, null, pullRequest).includes(REPLY_DIAGRAM_LINE));
});

test("a session nobody started opens with what it was filed with, then the message", () => {
  const filed = { title: "Login loops", description: "Steps: sign in twice." };
  assert.equal(openingPrompt(filed, "Start with the cookie"), "Login loops\n\nSteps: sign in twice.\n\nStart with the cookie");
  assert.equal(openingPrompt({ title: "Login loops", description: "" }), "Login loops");
});
