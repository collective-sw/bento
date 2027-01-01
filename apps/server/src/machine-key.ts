import { execFile } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** ssh reads its keys from the account's home, whatever HOME says. */
export function sshFolder(): string {
  return path.join(userInfo().homedir, ".ssh");
}

/**
 * This machine's own SSH public key, made when it has none, for a person to
 * add to their git host. An existing key is never replaced. Throws when git
 * could not use the key by itself: no OpenSSH, or a key with a passphrase.
 */
export async function machinePublicKey(folder = sshFolder()): Promise<string> {
  const key = path.join(folder, "id_ed25519");
  if (!(await exists(key))) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const user = userInfo().username;
    try {
      await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `${user}@${hostname()}`, "-f", key]);
    } catch (error) {
      // Another clone made it in the meantime.
      if (!(await exists(key))) throw error;
    }
  }
  const { stdout } = await run("ssh-keygen", ["-y", "-P", "", "-f", key]);
  const said = stdout.trim();
  if (!(await exists(`${key}.pub`))) await writeFile(`${key}.pub`, `${said}\n`, { mode: 0o644 });
  return said;
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}
