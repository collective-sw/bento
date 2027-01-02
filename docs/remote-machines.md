# Connect Bento to a server

Run agents on a cloud VM or a second computer, and work with them from the Bento app. They keep going when your laptop sleeps.

You need a Mac or Linux server you can reach over SSH. It does not need Docker. Servers are a beta feature.

**Only you can connect.** Bento on the server is not open to the internet. The app logs in with your SSH key, and every request also needs an access token.

## Step 1: Log in to the server

On your computer, open a terminal. Log in with your SSH key, using your own user name and server address:

```bash
ssh you@devbox
```

Use an ordinary account, not root, because Claude Code refuses to run as root.

## Step 2: Install Bento on the server

```bash
curl -fsSL https://usebento.ai/install.sh | sh
```

If it prints a PATH instruction, follow it.

> **Verify:** `bento --version` prints a version, such as `v0.3.27`.

## Step 3: Sign in to your agents on the server

Install each agent you want to use there and sign in. For example, run `claude` or `codex` and follow its prompts. Sign ins are not copied from your computer.

> **Verify:** The agent answers a message in the server's terminal.

## Step 4: Start Bento on the server

```bash
bento remote setup
```

Copy the access token it prints. It starts with `bnt_` and is shown only once.

On a Mac, or Linux without systemd, `setup` also prints a command to start Bento. Run that command and leave it running.

> **Verify:** `bento remote status` lists your agents as "signed in".

## Step 5: Turn on beta features in the app

On your computer, open **Settings → Local Bento**, turn on **Try beta and experimental features**, and press **Restart**.

> **Verify:** **Settings → Server** now has a plus button.

## Step 6: Add the server in the app

In **Settings → Server**, press the plus. Enter the SSH address from step 1 and the token from step 4, then press the plus under the form.

![The Add a server form, with the SSH address and access token filled in](./images/server-add.png)

> **Verify:** The server says **Connected**, its heartbeat is moving, and your agents are listed.

![A connected server in Settings, with its heartbeat and its agents](./images/server-connected.png)

## Step 7: Start a session on the server

Start a new session, choose the server in the **Machine** menu, and send a message. The first time, Bento clones your project there.

If the app says the server can't read your repository, press **Add key to GitHub**, paste the key on the page that opens, then press **Try again**. You do this once per server.

> **Verify:** The agent answers, and the line under the message box names your server.

## Update the server

Update the server whenever you update the app, so both run the same version. Wait until its agents are idle, because this restarts Bento. On the server, run:

```bash
bento update
bento remote setup
```

If you gave `setup` options such as `--port` the first time, give them again. If you start Bento yourself, without systemd, stop it with `bento stop`, run `bento update`, and start it again.

> **Verify:** **Settings → Server** shows the new version with no warning under it.

## Fix a problem

| What you see | What to do |
|---|---|
| SSH asks for a password | Run `ssh-copy-id you@devbox` on your computer. The app needs SSH to connect without one. |
| No plus in Settings → Server | Turn on beta features (step 5). |
| "Bento is not answering on port 4400" | Run `bento status` on the server. If Bento is not running, run `bento remote setup`. |
| "Bento is already running" | A database takes one server at a time. Keep the one that is running, or stop it with `bento stop`. |
| "Token refused", or you lost the token | Run `bento remote token --rotate` on the server. Then press the pencil on the server in **Settings → Server** and paste the new token. |
| The server has a new address | Press the pencil on the server and change it. Its sessions stay. |
| An agent is not listed | Sign in to it on the server, then run `bento remote setup` again. |
| "Update the older one" | [Update the server](#update-the-server), or the app. |

## More options

- **Open pull requests from the server.** In **Settings → Server**, press the plus beside GitHub and paste a fine grained token with Contents and Pull requests write access. Without one, Bento pushes the branch and opens GitHub's page for you to finish.
- **Move a session.** Press **Move to machine** in a session's or workstream's header. The conversation, branch and uncommitted changes go with it. Keys, sign ins and files Git ignores, such as `.env`, do not. Swarms cannot move.
- **Connect without SSH.** Only on a private network, never on a server with a public address, run `bento serve --remote --host 0.0.0.0` on the server. In the app, choose **Connection string** and paste the `bento://` line it prints. This connection is not encrypted, and only the token protects it.
- **Isolate agents.** With Docker running on the server, each agent gets a container. Without it, agents run as your account with no sandbox. To sandbox them without Docker, run `bento remote setup --sandbox sandbox-runtime`. On Linux that needs `bubblewrap` and `socat`.
- **Use it from a terminal.** See the [CLI guide](./cli.md#serve-this-machine-to-another-one).
