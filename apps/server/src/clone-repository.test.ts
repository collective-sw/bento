import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { type CloneJob, CloneJobs, cloneDirName, cloneFailureWords, sshAddress, validateCloneUrl } from "./clone-repository.js";
import { machinePublicKey } from "./machine-key.js";

test("a clone takes an https or ssh remote", () => {
  for (const url of [
    "https://github.com/acme/app.git",
    "https://github.com/acme/app",
    "https://gitlab.example.com:8443/group/sub/app.git",
    "ssh://git@github.com/acme/app.git",
    "ssh://git@git.example.com:2222/acme/app.git",
    "git@github.com:acme/app.git",
    "github.com:acme/app",
    "  git@github.com:acme/design.system.git  ",
  ]) {
    assert.ok("url" in validateCloneUrl(url), url);
  }
  assert.deepEqual(validateCloneUrl("  git@github.com:acme/app.git "), { url: "git@github.com:acme/app.git" });
});

test("a clone refuses anything git could read as an option, a local path or a transport helper", () => {
  for (const url of [
    "",
    "-uhttps://github.com/acme/app",
    "--upload-pack=touch /tmp/pwned",
    "file:///etc",
    "file://localhost/tmp/repo",
    "/tmp/repo",
    "./repo",
    "../repo",
    "~/repo",
    "ext::sh -c touch% /tmp/pwned",
    "ext::ssh -oProxyCommand=x host",
    "fd::17",
    "https::https://github.com/acme/app",
    "git://github.com/acme/app.git",
    "http://github.com/acme/app.git",
    "ftp://example.com/app.git",
    "ssh://-oProxyCommand=touch%20x/app",
    "ssh://git@-oProxyCommand=x/app",
    "-oProxyCommand=x:acme/app",
    "git@-host:acme/app",
    "ssh://git@github.com/-acme/app",
    "git@github.com:-acme/app",
    "git@github.com:--upload-pack=x",
    "https://github.com/acme/../../etc",
    "https://github.com",
    "https://github.com/",
    "git@github.com:",
    "https://github.com/acme/app\n--upload-pack=x",
    "https://github.com/acme/a pp",
    "https://github.com/acme/app;rm -rf /",
    "https://github.com/acme/$(id)",
    "https://github.com/acme/`id`",
    "ssh://git:hunter2@github.com/acme/app",
    "ssh://git@github.com:99999/acme/app",
    "https://github.com:0/acme/app",
    `https://github.com/acme/${"a".repeat(1000)}`,
    "C:\\repos\\app",
    "c:/repos/app",
  ]) {
    assert.ok("error" in validateCloneUrl(url), JSON.stringify(url));
  }
});

test("an https address with credentials is refused in words that say why", () => {
  const refused = validateCloneUrl("https://x-access-token:ghp_secret@github.com/acme/app.git");
  assert.ok("error" in refused && refused.error.includes("own git credentials"), JSON.stringify(refused));
  assert.ok("error" in validateCloneUrl("https://me@github.com/acme/app.git"));
});

test("a clone's folder is named after the repository, never a path out of the folder", () => {
  assert.equal(cloneDirName("git@github.com:acme/app.git"), "app");
  assert.equal(cloneDirName("https://github.com/acme/design.system/"), "design.system");
  assert.equal(cloneDirName("https://example.com/a/b%20c"), "b-20c");
  assert.equal(cloneDirName("https://github.com/acme/app", "web"), "web");
  assert.equal(cloneDirName("https://github.com/acme/app", ".."), "app");
  assert.equal(cloneDirName("https://github.com/acme/app", "../x"), "app");
  assert.equal(cloneDirName("https://example.com/.."), "repo");
});

test("git's common refusals are put in words a person can act on", () => {
  assert.match(cloneFailureWords("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), /has no git credentials/);
  assert.match(cloneFailureWords("git@github.com: Permission denied (publickey). fatal: Could not read from remote repository."), /has no git credentials/);
  assert.match(cloneFailureWords("remote: Repository not found. fatal: repository 'https://x/y.git/' not found"), /was not found/);
  assert.match(cloneFailureWords("fatal: unable to access 'https://x/': Could not resolve host: x"), /could not reach/);
  assert.equal(cloneFailureWords("fatal: something else"), "fatal: something else");
});

test("an https address has an ssh form a key can read, unless it names a port", () => {
  assert.equal(sshAddress("https://github.com/acme/app.git"), "git@github.com:acme/app.git");
  assert.equal(sshAddress("https://git.example.test:8443/acme/app.git"), null);
  assert.equal(sshAddress("git@github.com:acme/app.git"), null);
});

test("a changed host key is not read as a missing credential", () => {
  assert.match(cloneFailureWords("Host key verification failed. fatal: Could not read from remote repository."), /not the one this machine knows/);
});

test("the machine's key is made once, and an existing one is never replaced", async () => {
  const folder = path.join(await mkdtemp(path.join(tmpdir(), "bento-key-")), ".ssh");
  const made = await machinePublicKey(folder);
  assert.match(made, /^ssh-ed25519 \S+ \S+@\S+$/);
  assert.equal((await stat(path.join(folder, "id_ed25519"))).mode & 0o777, 0o600);
  await rm(path.join(folder, "id_ed25519.pub"));
  assert.equal(await machinePublicKey(folder), made);
  assert.equal((await readFile(path.join(folder, "id_ed25519.pub"), "utf8")).trim(), made);
});

test("a key with a passphrase is not offered, because git could not use it alone", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "bento-key-"));
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "secret words", "-f", path.join(folder, "id_ed25519")]);
  await assert.rejects(machinePublicKey(folder));
});

async function refusingSsh(): Promise<{ dir: string; restore: () => void }> {
  const dir = await mkdtemp(path.join(tmpdir(), "bento-refused-"));
  const ssh = path.join(dir, "ssh");
  await writeFile(ssh, "#!/bin/sh\necho 'git@host: Permission denied (publickey).' >&2\nexit 255\n", { mode: 0o755 });
  const before = process.env.GIT_SSH_COMMAND;
  process.env.GIT_SSH_COMMAND = ssh;
  return {
    dir,
    restore: () => {
      if (before === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = before;
    },
  };
}

async function finished(jobs: CloneJobs, url: string): Promise<CloneJob> {
  const job = await jobs.start(url);
  for (let i = 0; i < 200 && job.status === "cloning"; i++) await new Promise((r) => setTimeout(r, 25));
  return job;
}

test("a refused clone answers with the machine's key and the host to add it on", async () => {
  const { dir, restore } = await refusingSsh();
  try {
    const job = await finished(new CloneJobs(dir, { sshFolder: path.join(dir, ".ssh") }), "git@git.example.test:acme/app.git");
    assert.equal(job.status, "failed");
    assert.equal(job.access?.host, "git.example.test");
    assert.match(job.access?.publicKey ?? "", /^ssh-ed25519 /);
  } finally {
    restore();
  }
});

test("an https address the machine may not read is cloned over ssh, and origin says so", async () => {
  const { dir, restore } = await refusingSsh();
  try {
    const bare = path.join(dir, "app.git");
    execFileSync("git", ["init", "-q", "--bare", bare]);
    const jobs = new CloneJobs(path.join(dir, "data"), {
      sshFolder: path.join(dir, ".ssh"),
      gitConfig: [
        "url.ssh://git@refused.test/.insteadOf=https://git.example.test/",
        `url.file://${dir}/.insteadOf=git@git.example.test:acme/`,
        "protocol.file.allow=always",
      ],
    });
    const job = await finished(jobs, "https://git.example.test/acme/app.git");
    assert.equal(job.status, "done", job.error ?? "");
    const origin = execFileSync("git", ["-C", job.path!, "config", "remote.origin.url"], { encoding: "utf8" });
    assert.equal(origin.trim(), "git@git.example.test:acme/app.git");
    const again = await finished(jobs, "https://git.example.test/acme/app.git");
    assert.equal(again.reused, true);
  } finally {
    restore();
  }
});
