<h1 align="center">Bento CLI guide</h1>

The `bento` command runs a Bento server, or a server's agents, on a machine you own, and manages a project from scripts. It has no interface of its own: you work with agents in the [Bento app](https://usebento.ai/download).

## Install

Requirements: `curl`, `tar`, and **macOS or glibc Linux** (x64/ARM64). The release brings its own Node.js. Windows users can use [WSL 2](#windows-wsl-2); Alpine/musl is unsupported. Docker is optional: [without it](#run-a-server) a server runs its own database, and agents run as ordinary processes. A [runner](#run-agents-for-another-server) needs Docker unless you choose another `--sandbox`.

### Release installation

Install with

```sh
curl -fsSL https://usebento.ai/install.sh | sh
```

Alternatively, you can [install from source](#install-from-source).

Follow the installer's PATH instruction, adding it to `~/.zshrc` or `~/.bashrc`, then run `bento --version`. It prints the release tag, such as `v0.1.2`. A source checkout also shows its commit and dirty state when it differs from the tag. For a specific version, use its installer link from [GitHub Releases](https://github.com/collective-sw/bento/releases).

The [desktop app](../apps/desktop/scripts/README.md) uses the same Bento release version. One Git tag builds and publishes both.

To update to the latest stable release, stop any running `bento serve` or `bento runner` and run:

```sh
bento update
```

Updates preserve your install location and Bento data. If agents run in Docker, rebuild the local sandbox image afterward. A server that `bento remote setup` keeps running has [its own steps](./remote-machines.md#update-the-server). Source installations use Git instead.

To uninstall a release installation, run:

```sh
bento uninstall
```

The command shows the installation directory and command it will remove. Type `Y` and press Enter to confirm. Any other answer cancels. Your projects, settings, credentials, and local Docker data are kept. Source checkouts must be removed manually.

The installer uses `/usr/local/lib/bento` when writable, otherwise `~/.local/lib/bento`. It prints the selected paths. The examples below use the home directory; substitute `/usr/local/lib/bento` if installed there.

### Windows (WSL 2)

Bento runs inside Ubuntu on WSL 2. Native PowerShell and Command Prompt installations are not supported.

1. In **PowerShell as Administrator**, install Ubuntu on WSL 2. Restart if prompted, then open Ubuntu and create your Linux user. See [Microsoft's WSL setup](https://learn.microsoft.com/en-us/windows/wsl/install).
  ```powershell
   wsl --install -d Ubuntu
  ```
   After restart, open Ubuntu (run `wsl`), finish the first-run username and password prompts, then confirm WSL 2 in PowerShell:
   The `VERSION` column for Ubuntu should be `2`.

2. Inside **Ubuntu**, install Git and `curl`:
  ```sh
  sudo apt-get install git curl
  ```

3. To run local agents in containers, install [Docker Desktop on Windows](https://docs.docker.com/desktop/setup/install/windows-install/), enable **Use the WSL 2 based engine**, then enable **Settings → Resources → WSL Integration → Ubuntu**. See [Docker's WSL guide](https://docs.docker.com/desktop/features/wsl/). Or install Docker via PowerShell:
  ```powershell
   winget install Docker.DockerDesktop
  ```
   After Docker Desktop starts and WSL integration is on, run `docker info` inside **Ubuntu to confirm setup is complete.**

4. Install Bento inside **Ubuntu**, then follow the setup for your mode.
  Release install:

```powershell
curl -fsSL https://usebento.ai/install.sh | sh
```

   Then:

- **A server on this machine:** follow [Run a server](#run-a-server).
- **A runner for another server:** follow [Run agents for another server](#run-agents-for-another-server).

Keep repositories under `~/projects` inside Ubuntu for better filesystem performance. Use Linux paths in Bento, such as `/home/you/projects/app`. See [Docker's filesystem guidance](https://docs.docker.com/desktop/features/wsl/best-practices/).

Run `bento` commands from Ubuntu. For local sign-in sharing, install and sign into the agent CLI inside Ubuntu too.

### Install from source

With Git, Node.js 22.19+, pnpm 9.15.4, and Docker installed:

```sh
git clone https://github.com/collective-sw/bento.git
cd bento
pnpm install
docker build -t bento-sandbox:dev infra/sandbox-image
pnpm build:cli
alias bento="node $PWD/apps/cli/dist/cli.js"
bento serve
```

The alias lasts for that terminal. After pulling updates, run `pnpm install` and `pnpm build:cli` again, then restart.

## Run a server

With Docker running, build the bundled agent image first, so each agent gets a container:

```sh
docker build -t bento-sandbox:dev "$HOME/.local/lib/bento/sandbox"
```

Then start the server:

```sh
bento serve --port 4400
```

Bento starts its API and PostgreSQL on this machine and prints the address. It listens on this machine only. Stop it with Ctrl+C, which waits for the sandboxes to close. If you use Docker, rebuild the sandbox image after upgrading.

State and worktrees live in `~/.bento`. Use `--data-dir <path>` to change this, or `--db <url>` for existing PostgreSQL. Without `--port`, Bento picks a free one.

Agents in Docker sandboxes reach their model through Bento's model proxy, so the container contains a proxy token rather than your provider key. To give sandboxes the raw keys instead, start Bento with `BENTO_MODEL_PROXY=false` in its environment. On Linux, Docker sandboxes usually cannot reach a server on `127.0.0.1`, and those runs keep the raw keys with a note in the transcript. See [security.md](./security.md#model-keys-stay-encrypted-in-bento).

Without Docker, `bento serve` runs its own Postgres from the data directory, and agents run as ordinary processes under your account with no sandbox around them. It says so when it starts. `--sandbox sandbox-runtime` (on `bento serve` and `bento runner`) runs each agent on the machine itself inside the operating system's sandbox: Seatbelt on macOS, bubblewrap on Linux, which needs the `bubblewrap` and `socat` packages. An agent can write only its worktree and its own tool folders, and cannot read your SSH keys or cloud credentials. It runs as your own CLI with your own logins, so there is no model proxy, as with `--sandbox local-process`.

To let agents use the Claude, Codex, Cursor, opencode, pi or Muse Code login already on this machine instead of an API key, add `--share-agent-auth`. Share credentials only with trusted repositories; agents can read them.

## See and stop a server

`bento status` says whether Bento is running on this machine, however it was started: in a terminal, as the service `bento remote setup` installs, or by the Bento app.

```text
$ bento status
Bento is running on http://127.0.0.1:4400
  Started by     systemd, as the user service bento.service
  Process        25116, up 2 hours
  Version        v0.3.27
  Remote access  on, every request needs the access token
  Agents run     as ordinary processes, with no sandbox
  Database       Bento's own Postgres, in the data folder
  Data folder    /home/you/.bento
  Log            journalctl --user-unit=bento.service -n 20
```

It exits 1 when nothing is running, so a script can ask it. To stop the server:

```sh
bento stop
```

It waits until the server has closed its database, and interrupts agents that are working. With several servers running, `--port <number>` picks one and `--all` stops every one. The service comes back when the machine restarts, unless you turn it off with `systemctl --user disable bento.service`. To stop the server of the Bento app, quit the app.

## Serve this machine to another one

A VM or a second computer can run Bento for you: its own database, sandboxes and agent logins, reached from this machine. On that machine:

```sh
bento remote setup
```

It makes an access token, turns beta features on for that server, keeps `bento serve --remote` running as a systemd user service on `127.0.0.1:4400`, and prints the token once. Without systemd it prints the command to keep running yourself. Add the machine in the Bento app's Settings, Server, or use it from scripts by forwarding the port over SSH and saving the token:

```sh
ssh -N -L 4400:127.0.0.1:4400 you@vm &
bento login --server http://127.0.0.1:4400 --token bnt_...
bento sessions --server http://127.0.0.1:4400
```

`bento remote token --rotate` replaces the token, and `bento remote status` shows what the server reports. For each step, and how to update the server, see [Connect Bento to a server](./remote-machines.md).

## Run agents for another server

A runner executes the agent runs a remote Bento server holds for this machine. The server keeps the conversations; agents work in Docker on this machine against your local checkouts, so your code and agent keys stay here.

```sh
bento runner --server https://bento.example.com
```

Set `BENTO_URL` to avoid repeating `--server`. Work waits when your runner is offline. The remote server cannot publish local worktrees.

## Manage a project from a script

These commands act on the server on this machine, or on the one named by `--server`. Add `--project "My project"` when there is more than one project.

```sh
bento repos add ../api --setup "npm ci" --test "npm test"
bento agents add Reviewer --tool claude-code --model claude-sonnet-5
bento agents export agents.yaml
bento agents import agents.yaml --project "Another project"
bento mcp add docs --url https://mcp.example.com
bento sessions
bento spend
```

Sandboxes include Git and agent CLIs, but no project language runtime. A repository's `--setup` command installs the runtime and dependencies once per sandbox, and its `--test` command is what the agent runs to check its work.

Run `bento --help` for all commands and options.

## Troubleshooting


| Problem                             | Fix                                                                  |
| ----------------------------------- | -------------------------------------------------------------------- |
| Installer URL returns 404           | Use [source installation](#install-from-source) instead.             |
| `bento: command not found`          | Add `~/.local/bin` to PATH and reopen your shell.                    |
| Docker connection or missing image  | Start Docker and build the sandbox image.                            |
| Missing API key despite local login | Start the server or runner with `--share-agent-auth`.                |
| Update is not visible               | Stop the server or runner, run `bento update`, and start it again.   |
