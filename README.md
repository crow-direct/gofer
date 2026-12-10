# Odin, Crow's ops agent

Odin is Crow's own engineering and operations agent in Slack. This page calls it the agent. A listed member gives it a task in `#ops`. It works in one GitHub repository and ends with a draft pull request or a short answer. When a task needs something bought, it asks Crow in `#procurement`, like any outside agent would. It holds no money key: Crow's runner, rules and vault decide and pay, in test tokens.

The agent is a separate bot and app from Crow (Rafa, 2026-12-02). The only link between them is one Slack message and one allowlist entry in Crow's app.

**State.** Built to Crow's spec of 2026-12-02, which lives in Crow's private planning repository. It has run on its own server since 2026-12-02. The tests pass against stand-ins, with no network and no token.

## The name

Rafa renamed the agent from Gofer to Odin on 2026-12-10. The name is one setting, `name` in the config: 2 to 20 plain letters, the first a capital, and never Crow. Messages, prompts, pull request text and command output take it from there.

To rename the agent:

1. Set `name` in the live config and deploy.
2. Rename the Slack app and the GitHub App. Nothing checks a name: Slack and Crow match the agent by its bot ID, and GitHub by the App's client ID, so this step can come before or after the deploy. Until both are done, messages tell people to type a name that Slack does not know yet.
3. In this repository, change `DEFAULT_NAME` in `src/config.ts`, `config.example.json`, `manifest.json` and this README. `test/name.test.ts` fails until the first three and this page's title agree.

Everything inside is called `ops-agent`, whatever the display name: the environment variables, the units, the system user, the paths and the tool server.

## What it can and cannot do

- **Each task gets** a fresh git worktree of the base branch, made from a warm mirror of the repository that the agent fetches before every task (`~/ops-agent/mirrors/`). The mirror sits outside anything the model can write. Measured on `crow`: 0.8 s per task, against 2.4 s and 56 MB for a fresh shallow clone.
- **The model gets** five file tools inside that worktree (Read, Glob, Grep, Edit, Write) and five of the agent's own: `repo_diff`, `open_pr`, `read_repo_file`, `ask_crow_to_buy` and `ask_crow`.
- **Reading other repositories.** `read_repo_file` reads one file, read-only, from the base branch of a configured repository, under the same rules as Read: no key or environment files, no `.git`. A task on a public repository never reads a private one.
- **`ask_crow`** posts the model's one-line request for something other than a purchase, such as a vault change, to Crow in `#procurement` as `<@Crow> <request>. Ref <task>.`, and waits for Crow's answer in that thread. Crow decides and acts; for a vault change it asks the owner for approval. The agent approves nothing. The request must be plain ASCII words with no mention, link, domain, IP address, token, amount, purchase word or approval word. Only a listed member's task gets it, only while `buy.askCrow` is true. At most `buy.maxAsksPerDay` asks a day (5 by default); asks never use the purchase counts. Crow may still read a request as a purchase: Crow's rules and its vault are the money limit, not the agent's filter.
- **Delivered files.** When Crow posts a file in reply to a purchase the agent asked for, with a `work: <bytes> bytes, SHA-256 <hex>` row, the agent's host puts it into a draft pull request with no model. It reads the file's details from Slack, downloads it from `files.slack.com` only, up to `buy.maxDeliveryBytes` (at most 5,000,000), and checks that the uploader is Crow and that the byte count and SHA-256 match. Then it writes the exact bytes and a short README to `purchases/<deal>/` (or `deliveries/<task>-<message time>/` when no deal is named) in a fresh worktree, and opens a draft pull request with fixed text. In a public repository, the README and the pull request name no Slack thread, member, job or amount; the deal ID and the SHA-256 stay. Each purchase thread delivers one file, and deliveries to the same folder run one at a time. The diff gate runs as for any change. Only that one file may hold lines over 10,000 characters, and the check for markup that loads remote resources skips it unless it is an HTML, SVG, XML or Markdown-like file. Delivery works after the task's 20 min have ended. It runs only while `buy.deliveryToPr` is true, for a listed member's task, and follows `buy.inPrivateRepoTasks`. A file in an `ask_crow` thread never becomes a pull request. The agent posts any refusal in the task's thread.
- **Buying.** The agent holds no list of what Crow buys: it reads Crow's own. For a purchase on Crow's approved task list, the model gives `ask_crow_to_buy` a task ID and the scope's values, and an optional purpose.
  - The agent asks `@Crow tasks` (cached 10 min) and checks the request against that list: the task is on it, the fields match exactly, each value is allowed, and values and purpose carry no markup, time, amount or control word.
  - The agent writes the `buy` lines itself. The budget is the lower of the task's most and `buy.maxPricePerRequest`, so the member is never asked for one.
  - A refused request returns Crow's list to the model, posts no purchase, and does not use the task's one request.
  - For anything else, the model gives a request in plain words with the most to pay. Request text in `buy` lines must follow Crow's line rules (first line `buy`, every other line `key: value`, no key twice), or the agent refuses it with Crow's wording before posting (#35). Crow's rules choose the seller. When Crow asks a question, such as whether to buy from its approved seller instead of the one named, the agent shows it in the task's thread. It passes the reply of the member who gave the task back to Crow word for word, at most 3 replies per question. The model never answers Crow itself.
- **Repositories:** `crow` and `crow-ops-private` only, owned by `rafaeldavid` or, after the move into the organization, `crow-direct` (T-705). The config parser refuses any other repository, the agent's own included under its old or any new name, so `deploy.sh` and the installer refuse such a config before it reaches the server. Installation and pull request addresses match under either owner, since GitHub answers with the new full name after the transfer. `check` names any other repository the App's installation reaches.
- **The model never gets** a shell, a network tool, a secret, or a way to merge, deploy or change settings. No tool takes a repository, branch, channel, URL or recipient: the host fixes those.
- **Only listed members start tasks.** A bot never does, even one that carries a member's user ID.
- **Every pull request is a draft**, labelled `agent`, from an `ops-agent/<task>-<slug>` branch, with a first block the model cannot change. A maintainer merges; the agent has no merge route.
- **Paths the agent never changes:** `.git` and `.github/` at the root; at any depth, agent instruction and configuration files (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.claude/`, `.mcp.json` and the like), `.gitmodules`, `.gitattributes` and `CODEOWNERS`; and every path the base commit's `CODEOWNERS` lists. The guard refuses the edit, and the diff gate refuses the commit. Write paths must be plain ASCII.
- **Key and environment files** (`.env`, `.env.*`, `*.pem`, `*.key`) are removed from the clone before the model starts, and no commit deletes them.
- **The diff gate also refuses** symbolic links, submodules, binary content, lines over 10,000 characters, invisible characters (Unicode tags, variation selectors, zero-width and bidi controls), token-shaped strings, and any new address outside the link allowlist in a change that adds markup a renderer would load.
- **Pull request text** is decoded and stripped of images, HTML, outside links and invisible characters. Mentions get a full-width at sign, so they ping nobody, and closing keywords cannot close an issue. The title must be plain ASCII and name no issue or person.
- **Models.** A member picks the task's model with a first line such as `model: fable`. Only aliases in the config run, each mapped to a pinned model ID with its own cost limit: `sonnet` (the default) 2.00 USD, `opus` 4.00 USD, `fable` 8.00 USD per task. A task starts only when the day's limit (20.00 USD) still covers its model's whole limit. The init check compares the model exactly, and a model switch mid-run stops the task.
- **Workers.** `opus` and `fable` may hand reading steps to a read-only worker on `claude-sonnet-5-5`, at most 6 per task. Workers can only read, under the same path rules. They stay off (`workersEnabled: false`) until a live run shows a guard denial carrying a worker's `agent_id`, and a task stopping at its cost limit while a worker runs. Workers at other providers come later.
- **Limits per task:** 40 turns, the model's cost limit, 20 min. 1 purchase request per task, 5 per day, at most 3.00 tUSDC each: a request in plain words must name its most in tUSDC, and every tUSDC amount in it must be within the limit; a request by task asks at the lower of the task's most and that limit. A request and a relayed reply carry no time, markup, mention, other currency or control word (approve, skip, pay, limits and the like). All limits are in the config.

## Commands

The start command clears the shell's environment, so no other secret reaches the agent; it refuses to start if one does.

```
env -i HOME="$HOME" PATH="$PATH" node --env-file="$HOME/ops-agent/ops-agent.env" "$HOME/ops-agent/code/src/main.ts" check --config "$HOME/ops-agent/config.json"
```

- `check` prints the workspace, the agent's bot user and bot ID, the GitHub App's installation and repositories, and whether each secret is present. It prints no secret.
- `pair --ask "<words>"` posts one line in `#procurement` and, in its thread, a mention of Crow with those words: a thread command from Crow's README that buys nothing, such as its status command. It then prints Crow's `user`, `bot_id` and `app_id`. Put the `bot_id` in `buy.crowBotId`.
- `run` starts the agent. One instance only: a lock file refuses a second.

In Slack, in a task's thread: `@Odin status` and `@Odin stop`. While Crow's question is open there, `@Odin <reply>` from the member who gave the task goes to Crow. Header lines, in either order, pick a repository and a model from the config: `repo: <name>` and `model: <alias>`.

## Setup, in order

No session does these steps; they are Rafa's.

1. **Repository.** `crow-direct/ops-agent` exists (`crow-direct/gofer` until 2026-12-10; GitHub redirects the old address). Clone it on the machine that runs the agent (step 3).
2. **Anthropic.** In the Claude Console, create a workspace for the agent (`gofer` today), set its monthly spend limit, and create one API key there, with an expiry, straight into 1Password (item `gofer-anthropic`).
3. **Folders and the env file.**
   ```
   mkdir -m 700 "$HOME/ops-agent"
   install -m 600 /dev/null "$HOME/ops-agent/ops-agent.env"
   git clone https://github.com/crow-direct/ops-agent.git "$HOME/ops-agent/code"
   ```
   Then install: `cd "$HOME/ops-agent/code" && pnpm install --frozen-lockfile`.
4. **Slack app.** At api.slack.com/apps: Create New App, From a manifest, paste `manifest.json`, install it to the workspace. The manifest asks for `files:read` so the agent can download files Crow delivers. An app installed before that scope was added must be updated from the manifest and reinstalled. Generate an app-level token with the scope `connections:write`. Copy the bot token. Put both in `ops-agent.env` and in 1Password (item `gofer-slack`).
5. **Channels.** Create the private channel `#ops`. Type `/invite @Odin` in `#ops` and in `#procurement`.
6. **GitHub App.** Settings, Developer settings, GitHub Apps, New GitHub App. Name `crow-odin` (today it is `crow-gofer`). Homepage `https://crow.direct`. Webhook off. Permissions: Contents read and write, Pull requests read and write, nothing else. Installable only on this account. Then generate a private key, move it with `install -m 600 "$HOME/Downloads/<file>.pem" "$HOME/ops-agent/github-app.pem"`, keep a copy in 1Password (item `gofer-github-app`), delete the download. Install the App on `crow` and `crow-ops-private` only, never on the agent's own repository: GitHub then enforces what the config parser already refuses.
7. **`ops-agent.env`** holds four lines, in a text editor:
   ```
   OPS_AGENT_SLACK_BOT_TOKEN=
   OPS_AGENT_SLACK_APP_TOKEN=
   OPS_AGENT_ANTHROPIC_API_KEY=
   OPS_AGENT_GITHUB_APP_KEY_FILE=/Users/<you>/ops-agent/github-app.pem
   ```
8. **Config.** `install -m 600 config.example.json "$HOME/ops-agent/config.json"`, then fill in the `#ops` channel ID and the App's client ID. `github.botName` and `github.botEmail` are optional: they set the commit author, and default to `crow-<name>[bot]`.
9. **Check.** Run `check`. Copy the agent's bot ID from its output.
10. **Crow's app.** Add the agent's bot ID to `requesters` in `~/crow-slack/config.json` and restart Crow's app. Run `pair`, and put Crow's bot ID in `buy.crowBotId`.
11. **Register.** Add the three 1Password items to Crow's secrets register.
12. **Live check.** Start with `run`, and follow the spec's live check (section 14) and the live attack steps, kept privately in crow-ops-private (`research/2026-12-02-gofer-live-attacks.md`).

## On its own machine

The agent's always-on home is a small server of its own, apart from the procurement runner's (row N272). It uses the shared base in holdback `infra/host/` (the image, first boot, secrets loader, heartbeat and deploy pattern) and adds `deploy/`.

- **What runs there:** `ops-agent.service` (the agent), `ops-agent-mirror.timer` (fetches the mirrors every 10 min), `squid` (the egress proxy) and the base's `crow-secrets` and `crow-heartbeat`.
- **Egress:** the agent's unit may reach only the proxy on 127.0.0.1:3128. The proxy opens TLS tunnels to `api.anthropic.com`, `github.com`, `api.github.com` and `*.slack.com` only, on port 443, by name (`deploy/squid.conf`). Measured with Node 22.23.4: with `NODE_USE_ENV_PROXY=1`, both `fetch` and the built-in WebSocket go through the proxy.
- **Sandbox:** the agent's user, `ops-agent`, owns only `/var/lib/ops-agent`. Its code under `/srv/crow/ops-agent` and its config at `/etc/crow/ops-agent-config.json` are root's, so the agent cannot change its own limits.
- **Secrets:** at start, from the 1Password vault `crow-gofer`, into memory under `/run/crow/ops-agent` (`deploy/secrets.manifest`, `deploy/ops-agent.refs`). The vault and its items keep their first names: nobody sees them, and a rename there must land together with a deploy.
- **CI:** the `install` workflow installs all of it on a fresh Ubuntu 24.04 runner, with a stand-in for 1Password, and checks it (`deploy/ci-test.sh`), including that the installer refuses a config naming the agent's own repository. Then it installs the layout from before the rename and upgrades it (`deploy/ci-upgrade-test.sh`).
- **A server from before the rename:** the installer stops and removes the old units, checks that no process of the old user is left, and only then moves the user, the state folder and the config to the new names. The day's purchase and cost counts, the task counter and the open threads stay. A file at `/srv/crow/gofer` stops an older installer, and `deploy.sh` refuses a commit from before the rename, so two agents never run.

**Rafa's steps, in order.** No session does these.

1. **Droplet.** DigitalOcean, `s-1vcpu-2gb`, Ubuntu 24.04, region `fra1`, tag `crow-gofer` (never `party`). Paste holdback's `infra/host/cloud-init.yaml` as user data. Attach a cloud firewall that lets SSH in from your address only.
2. **1Password.** Create the vault `crow-gofer` with four items: `gofer-slack-bot`, `gofer-slack-app` and `gofer-anthropic`, each with the secret in its `credential` field, and the document `gofer-github-app` holding the App's PEM key. Create a service account that reads `crow-gofer` only.
3. **Token and alerts.** On the server: `sudo install -m 600 /dev/null /etc/crow/op-token && sudo nano /etc/crow/op-token`. For alerts, do the same for `/etc/crow/alerts.env` with `CROW_ALERTS_WEBHOOK=` and the `#alerts` webhook.
4. **Deploy** from your clone of this repository: `deploy/deploy.sh --host <server address>`. It shows the commits and waits for you to type yes.

## Files

| Path | What it holds |
| --- | --- |
| `src/main.ts` | The commands, the start checks, the lock |
| `src/intake.ts` | Allowlists, dedupe, thread commands, the queue of one |
| `src/task.ts` | One task: clone, `query()`, reports, the usage record |
| `src/agent.ts` | The SDK options, the system prompt, the init check |
| `src/guard.ts` | The `PreToolUse` hook |
| `src/tools.ts` | `repo_diff`, `open_pr`, `read_repo_file`, `ask_crow_to_buy`, `ask_crow`, the pull request body |
| `src/deliver.ts` | A file Crow delivers, into a draft pull request, host-side |
| `src/gate.ts` | The diff gate |
| `src/git.ts` | Hardened git, with the git folder outside the clone |
| `src/github.ts` | App and installation tokens, the route list |
| `src/buy.ts` | The request text, its checks, the answer parser and waiter |
| `src/say.ts`, `src/log.ts` | Message texts and escaping; logs with redaction, state files |
| `src/slack.ts`, `src/socket.ts` | From `crow-slack-app` |
| `test/` | Stand-ins and tests; `pnpm test` |
| `redteam/` | The hand-run SDK layer check |
| `deploy/` | The machine: install and deploy scripts, units, the proxy's allowlist, the secrets manifest, the heartbeat config, the CI install and upgrade tests |

## Rules for this repository

No runtime packages beyond the Agent SDK and its three peers. pnpm with `minimumReleaseAge` of 14 days, exact versions. Secrets come from `ops-agent.env` and the key file only, never from a repository, a log or a Slack post.
