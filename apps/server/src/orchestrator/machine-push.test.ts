import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { keptOut, newPullRequestUrl } from "./machine-push.js";
import { publishFeatureBranches } from "./publish.js";

const run = promisify(execFile);
const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@bento.dev", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@bento.dev" };
const git = async (...args: string[]) => (await run("git", args, { env: { ...process.env, ...who } })).stdout.trim();

test("the page for a new pull request is filled in, and never too long to open", () => {
  const at = { owner: "acme", repo: "app", base: "main", branch: "feature/add search" };
  assert.equal(
    newPullRequestUrl({ ...at, title: "Add search & filters", body: "## What\nA box." }),
    "https://github.com/acme/app/compare/main...feature/add%20search?expand=1&title=Add+search+%26+filters&body=%23%23+What%0AA+box.",
  );
  const long = newPullRequestUrl({ ...at, title: "Add search", body: "x".repeat(5000) });
  assert.equal(new URL(long).searchParams.get("body"), null);
});

test("being kept out is told apart from a push that failed for its own reason", () => {
  for (const said of [
    "git@github.com: Permission denied (publickey).",
    "ERROR: Permission to acme/app.git denied to daniel.",
    "ERROR: The key you are authenticating with has been marked as read only.",
    "ERROR: Repository not found.",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
  ]) {
    assert.equal(keptOut(Object.assign(new Error("git failed"), { stderr: said })), "refused", said);
  }
  assert.equal(keptOut(new Error("ssh: connect to host github.com port 22: Connection timed out")), "unreachable");
  assert.ok(keptOut(new Error("could not be cloned", { cause: new Error("ERROR: Repository not found.") })));
  assert.equal(keptOut(new Error("the branch moved on GitHub since Bento last pushed it")), null);
});

test("without a GitHub token the machine's own SSH access pushes, and a person opens the pull request", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bento-machine-push-"));
  const bare = path.join(root, "github", "acme", "app.git");
  const work = path.join(root, "work");
  await mkdir(path.dirname(bare), { recursive: true });
  await git("init", "-q", "--bare", "-b", "main", bare);
  await git("clone", "-q", bare, work);
  await git("-C", work, "checkout", "-q", "-b", "main");
  await git("-C", work, "commit", "-q", "--allow-empty", "-m", "base");
  await git("-C", work, "push", "-q", "origin", "main");
  await git("-C", work, "checkout", "-q", "-b", "feature/search");
  await writeFile(path.join(work, "search.txt"), "box\n");
  await git("-C", work, "add", ".");
  await git("-C", work, "commit", "-q", "-m", "Add search");

  // Stands in for ssh: serves GitHub's repositories from a folder, or refuses a write.
  const ssh = path.join(root, "ssh");
  await writeFile(
    ssh,
    `#!/bin/sh\nfor last; do :; done\ncase "$last" in *receive-pack*) if [ -e '${root}/readonly' ]; then echo 'ERROR: The key you are authenticating with has been marked as read only.' >&2; exit 1; fi;; esac\ncd '${root}/github' && exec sh -c "$last"\n`,
  );
  await chmod(ssh, 0o755);
  const ours = {
    GIT_SSH_COMMAND: ssh,
    HTTPS_PROXY: "http://127.0.0.1:1",
    // Whoever runs the tests may rewrite GitHub's addresses.
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
  };
  await writeFile(ours.GIT_CONFIG_GLOBAL, "");
  const before = Object.fromEntries(Object.keys(ours).map((name) => [name, process.env[name]]));
  Object.assign(process.env, ours);

  const pushedHeads: unknown[] = [];
  const asked = [{ kind: "description", repository: "app", title: "Add a search box", body: "## Why\nTo find things." }];
  const rows = (found: unknown[]) => Object.assign(Promise.resolve(found), { limit: async () => [], orderBy: async () => asked });
  const db = {
    select: () => ({ from: () => ({ where: () => rows([]) }) }),
    update: () => ({ set: (value: unknown) => ({ where: async () => void pushedHeads.push(value) }) }),
    insert: () => assert.fail("no pull request is recorded"),
  } as never;
  const plan = {
    featureId: "f1",
    featureTitle: "Search",
    branch: "feature/search",
    repositories: [{ id: "r1", name: "app", repoUrl: "https://github.com/acme/app", defaultBranch: "main", worktreePath: work }],
  };
  try {
    const outcome = await publishFeatureBranches(db, null, plan);
    assert.deepEqual(outcome.failures, []);
    assert.deepEqual(outcome.published, []);
    assert.equal(outcome.pushed.length, 1);
    const url = new URL(outcome.pushed[0]!.url);
    assert.equal(url.pathname, "/acme/app/compare/main...feature/search");
    assert.equal(url.searchParams.get("title"), "Add a search box");
    assert.equal(url.searchParams.get("body"), "## Why\nTo find things.");
    assert.equal(await git("-C", bare, "rev-parse", "feature/search"), await git("-C", work, "rev-parse", "HEAD"));
    assert.equal(pushedHeads.length, 1, "the pushed commit is the next push's lease");

    await writeFile(path.join(root, "readonly"), "");
    await git("-C", work, "commit", "-q", "--allow-empty", "-m", "more");
    const refused = await publishFeatureBranches(db, null, plan);
    assert.deepEqual(refused.pushed, []);
    assert.match(refused.failures[0]!.reason, /may not push to acme\/app\. Give its SSH key write access on GitHub, or connect GitHub/);
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
