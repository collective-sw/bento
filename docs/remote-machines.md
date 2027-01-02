# Remote machines

A second computer, such as a desktop at home or a cloud VM, can run Bento for you. It keeps its own database, sandboxes, checkouts and agent sign ins, and agents keep working there while your laptop sleeps. The Bento app or a terminal on your laptop reaches it and shows its sessions beside your own.

There is no separate daemon: the remote is `bento serve` with remote access turned on, which puts an access token in front of every request.

## Set up the machine

Any Mac or Linux computer works. On that machine:

1. **Install Bento.** It brings its own Node.js, so the machine needs only `curl` and `tar`. It installs git too when that is missing and it can do so without a password.

   ```bash
   curl -fsSL https://usebento.ai/install.sh | sh
   ```

   If it prints a PATH instruction, follow it. Then check that `bento --version` answers.

   On a new server, an ordinary account is better than root: Claude Code refuses to run agents as root.

2. **Sign in to the agents you want there.** Install each CLI and sign in once, for example by running `claude` or `codex`. Your sign ins stay on your own computer and are never copied, so the machine needs its own.

3. **Give git access to your repositories.** You can leave this until Bento asks. The first time the machine may not read a repository, the app shows that machine's SSH public key: copy it, add it to your GitHub account, and press Try again. You do this once per machine. The machine makes the key itself (`~/.ssh/id_ed25519`, never replacing one that is there), and the private half never leaves it. A repository whose address on your computer is `https://` is then cloned over SSH. If the machine's git can already read your repositories, for example through `gh auth login` and `gh auth setup-git`, nothing is asked.

4. **Start Bento there.**

   ```bash
   bento remote setup
   ```

This creates an access token, installs `bento serve --remote` as a systemd user service on `127.0.0.1:4400`, starts it, waits until it answers, and prints the token once. If the server does not start, `setup` shows what it said. Keep the token: only its sha256 hash is stored, in `remote-access.json` in the data directory, readable by you alone. Without systemd, `setup` prints the command to keep running yourself (under tmux, launchd, or your own service manager). The service keeps running after you log out. If the account may not turn that on, `setup` prints the command that does.

Agents there use the sign ins you made on that machine, or API keys. To keep agents on API keys only, start the server with `BENTO_SHARE_AGENT_AUTH=false`. `bento remote status` says how each agent stands.

`bento serve --remote` does the same thing in the foreground, and `--port` changes the port. You need only one of the two: with the service running, `bento serve --remote` says Bento is already running and changes nothing. That holds on another `--port` too: a database takes one server at a time, and with Docker every `--data-dir` shares one database.

The machine does not need Docker. When Docker is not running, `bento serve` keeps its data in a Postgres it runs itself from the data directory (nothing to install), and agents run as ordinary processes under your account, in a git worktree each, with no sandbox around them. It says so when it starts. `--sandbox sandbox-runtime` puts the operating system's sandbox around them instead (Linux needs bubblewrap and socat). That suits a machine that is yours alone. With Docker running, agents get a container each, and `--sandbox docker` refuses to start without it. A database the server once made in the data directory stays its database if you install Docker later. Postgres does not run as root, so a server started by root gives it an account of its own, `bento-postgres`, and keeps its files in `/var/lib/bento`.

Remote machines are a beta feature. Serving with `--remote` turns beta features on for that machine. In the app on your own computer, turn them on yourself: Settings, Local Bento, "Try beta and experimental features".

| Command | What it does |
|---|---|
| `bento remote setup` | Creates a token if there is none, installs and starts the service. |
| `bento remote token` | Creates a token if there is none. It never prints an existing one. |
| `bento remote token --rotate` | Replaces the token. The running server takes the new one at once and refuses the old one. |
| `bento remote status` | Asks the running server what it is: version, migrations, sandbox, free disk, and which agents are installed and signed in. |

## Update the machine

Keep the machine on the same Bento version as the app. A release can change how the two talk to each other, and a session moves only when their databases match. Updating the app does not update the machine, so do both together. When they differ, the machine's entry in Settings, Server says which version each one runs.

Wait until no agent there is in the middle of a turn, because the server restarts. Then, on the machine:

```bash
bento update
bento remote setup
```

`bento update` installs the latest release, and `bento remote setup` restarts the service on it. Your token, sessions and settings are kept, and the server updates its database as it starts. If you first ran `setup` with options such as `--port`, `--data-dir` or `--sandbox`, give the same ones again, because it writes the service anew.

- **Without systemd,** stop the running `bento serve --remote`, run `bento update`, and start it again the way you did before.
- **With Docker,** rebuild the agent image too. `bento update` prints the command.
- **If `bento update` cannot write to the installation,** run the install command from step 1 again, from the account that installed Bento.

`bento remote status` then shows the new version, and the app reconnects by itself.

## Connect over SSH (the default)

The server listens on loopback only, so nothing on the network can reach it, and SSH carries every request. Your SSH keys and config are used as they are: if `ssh you@devbox` works in Terminal without a password, the app can connect.

**Bento app.** Turn on beta features, then open Settings, Server and press the plus. Type the SSH address (`you@devbox`, or `you@devbox:2222` for another SSH port), the Bento port if it is not 4400, and the token. The app opens `ssh -N -L` to the machine on a free local port, reconnects with backoff when the connection drops, and stops trying when the host key changed or the machine refused your keys, because only you can fix those. A first connection to a host trusts its key the way answering "yes" in Terminal would. Each server on the page has a heartbeat that follows a check every 15 seconds: it beats while the server answers and goes flat when it does not.

To change a server, press the pencil on its card: its address, port, name and access token can all change, and it keeps its sessions. Leave the token empty to keep the saved one. After `bento remote token --rotate`, this is where the new token goes. Use it when the same server has a new address; add a different server with the plus instead.

**GitHub (optional).** With git access alone, the machine pushes a session's branch and Bento gives you GitHub's page to open the pull request yourself. To let Bento and its agents open pull requests there, press the plus beside GitHub on the machine's card in Settings, Server, and paste a fine grained token with Contents and Pull requests write access. The token is kept encrypted on that machine. The one saved under Settings, GitHub is for this computer only and is not copied.

**Terminal.**

```bash
ssh -N -L 4400:127.0.0.1:4400 you@devbox &
bento login --server http://127.0.0.1:4400 --token bnt_...
bento sessions --server http://127.0.0.1:4400
```

## Connect directly on a private network

On a home network or a private VPN such as Tailscale, the server can listen on the network itself:

```bash
bento serve --remote --host 0.0.0.0
```

It prints a connection string such as `bento://devbox:4400#bnt_...`; put the machine's private address in place of its name when your Mac cannot resolve it. Paste it into the Bento app (Settings, Server, the plus, then Connection string) or `bento login --server 'bento://10.0.0.5:4400#bnt_...'`.

This connection is plain HTTP, so the token and everything else travel unencrypted. Both the app and the CLI refuse a connection string with a public address and say to use SSH instead. Loopback, the private ranges (10/8, 172.16/12, 192.168/16), link local, 100.64/10 (Tailscale), private IPv6 and `.local` names are accepted.

## What the token protects

With remote access on, every route under `/api`, the event streams included, answers 401 without the token. These keep their own authentication: `/api/health` (no data), webhooks (signed by their sender), the routes agents call with their run's grant (the model proxy, the MCP gateway, the project tools, the browser tools and commit signing). The folder picker is closed, because through a tunnel every request looks like it comes from the machine itself.

A server that listens off loopback without remote access refuses to start, because Bento has no sign in.

## Start work on a machine

Once a machine is added, the new session composer, New session on the board and a new workstream each have a Machine picker beside the agent and model. It starts on This Mac and remembers your choice per project. A machine that cannot take the work stays in the list, disabled, with the reason under its name: unreachable, the agent not installed there, or the agent not signed in there (sign in on the machine, then try again).

The first time you pick a machine for a project it does not have yet, the app puts the project there before it starts the work, and the composer says what it is doing ("Cloning app on devbox: receiving objects 45%"):

1. The machine clones each of the project's repositories into `repos/<name>` in its data directory, from the same remote this Mac's checkout uses, with the machine's own git credentials (its credential helper, or its SSH key, which is tried for an `https://` address too). Nothing from this Mac is sent: no keys, no tokens, no sign ins. Git never prompts: when the machine may not read a repository, the app shows its public key to add to your git host.
2. It creates the project there with the same repository names and default branches.
3. It gives the new project this project's lanes, and adds your agents (harness, model, skill) that the machine does not have. An agent it already has under the same name is left as it is.

If a step fails, the composer keeps your message and shows the failure in git's words. A failed clone leaves no folder behind, and the next try finds a clone or a project that was already made rather than making it twice. A repository with no git remote cannot go to another machine, and the picker says so.

Only `https://` and SSH (`git@host:owner/repo.git`, `ssh://`) addresses are cloned. An address with a user name and token in it is refused, and so is anything git would read as an option, a local path, `file://`, or a transport helper.

## One project on every machine

A project on this Mac and a project on a machine are the same project when they have the same repositories, named by their remote (`github.com/acme/app`, whatever the scheme, user, port or `.git`). Names and ids are not compared: each server makes its own ids, and every id goes to the server it came from. The server works the keys out (`GET /api/projects/identities`), so the app never parses a remote itself.

For a project that is on both, the app shows one project:

- **Sessions** lists the machine's conversations among this Mac's, newest first, each marked with where it runs. A machine's project that this Mac does not have keeps a group of its own, labelled with the machine.
- **Board** puts the machine's sessions in this Mac's lanes, matched by name, each marked with its machine. A lane only the machine has is shown on its own, labelled "Only on devbox". Opening a session, filing it under a lane, messaging, stopping, answering its questions, its artifacts and its pull requests all go to the session's own machine, and the lane picker offers that machine's lanes.
- **Workstreams** lists every machine's workstreams with a mark. Opening one routes its chat, threads, settings and pull requests to that machine.

## Move a session to another machine

A session can move to another machine and come back: the button with an arrow out of a box in its header, or in its drawer on the board ("Move to machine", or "Move to this Mac" for one that is on a machine). It is a move, not a copy. Afterwards the session lives on the other machine, and the machine it left keeps a pointer that refuses new work and says where it went.

The sheet names what moves, says what the move carries, and lists where it can go, each place that cannot take it with the reason. Before anything moves the chosen machine is asked whether it can take it, and the sheet shows only what stops the move: another branch of the same name with other commits, an agent that is not installed or signed in there, Bento versions or databases that do not match, or no room.

A machine that does not have the project yet says "Clones the project there first". The move then starts by cloning each repository there with the machine's own git credentials and creating the project, the same way starting a session on that machine does. If the clone fails, nothing is moved: the session stays where it was, and the sheet says why, or shows the machine's SSH key when that is what is missing.

Where the machine lacks the commit the branch starts from, even after a fetch, the whole history travels. The agent's own session travels too where it can (Claude Code on the local process driver, on both sides); otherwise the agent starts a new session there, given the conversation so far. A session whose lane the machine does not have arrives without one.

One click moves it. The steps are Cloning (when the project is not there), Saving work, Sending, and Setting up on the machine, and Cancel works until the machine has everything. While the agent is in the middle of a turn the sheet says "Moves when this turn ends" and waits, or "Stop and move now" stops the turn first. An agent held open between turns is let go, and keeps its session. A failure leaves the session where it was, working as before, and offers Retry.

What travels: the session, its conversation (every run, event, message, question and artifact, with the same ids), its pull request records, and its repositories. The branch goes as a git bundle; work the agent did not commit is carried in a temporary commit that never touches the branch, and arrives as it was: changed files still changed, new files still untracked. What never travels: keys of any kind, sign ins, MCP credentials, run tokens, and the sandbox. The archive goes from one machine to the other through the app, which never holds it in memory.

Files git ignores (a `.env`, `node_modules`, build output) stay where they were, so set up again what the work needs on the other machine. They are still in place when the session comes back within the five days the old checkout is kept. Keys belong in Settings on each machine, not in the checkout.

If Bento quits or loses a machine in the last moment of a move, after the other machine has the session and before the first one was told, nothing is lost: the next time both machines are connected the app finishes the move by itself and says so. A move that had not arrived yet is undone the same way, and the session stays where it was.

Once moved, the row in Sessions or on the board stays where it was with the other machine's mark, and an open conversation follows it. The machine it left keeps the old checkout for five days, then removes it.

Swarms do not move yet, and neither does a session on a runner. A thread moves only with its workstream.

## Move a workstream to another machine

A workstream (a chat, its coordinator, and every thread it started) moves as one: the Move button at the end of its row on Workstreams, or in the open workstream's header. The sheet is the same one a session uses. It lists the threads that go with the chat and which of them are working. The chosen machine also checks:

- How many threads move, and how many of them are finished.
- The coordinator's agent and the agent of every thread still open, installed and signed in there.
- The project's goal, instructions, memory and files. A machine whose project has none yet takes them; one that has its own keeps them, and the workstream uses those there. Files go by name, and a file of the same name already there is kept.

While the coordinator or any thread is in the middle of a turn the sheet waits, naming which agent is working, and "Stop and move now" stops that agent. Every branch goes in one bundle per repository, each thread's uncommitted work with it, and the transcripts keep their ids, so the coordinator is not told again about threads it already heard from. The coordinator's agent session travels as any session's does; where it cannot, the next message starts a new session given the conversation so far.

The machine it left keeps a pointer row ("Moved to devbox. It continues there.") that opens the workstream where it went; its chat, threads and the coordinator's commands all refuse new work. If the workstream was used where it was before the move finished, the move stops there: the copy just made on the other machine is turned into a pointer back, and the sheet says so. Moving it back replaces the pointer.

## What is not there yet

- Swarms, Artifacts and Analytics show this Mac only.
- No TLS. Use SSH anywhere that is not a private network.
- The Bento app does not install or update Bento on the machine. When the versions differ, Settings, Server says so, and you [update it there](#update-the-machine).
