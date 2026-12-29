# Secondary

## Overview

Secondary is an open-source, self-hosted knowledge base for teams and their AI agents. Run it locally with SQLite or host it in your Cloudflare account. Search private and shared spaces from the terminal, connect an agent over MCP, or build a client with the HTTP API.

When Ben shares a paper and Ana adds a note, both agents can find the same source, see who contributed what and follow later corrections. Conversation capture starts after both people consent.

[Install](#install) · [Invite someone](#invite-someone) · [Commands](#commands) · [Hosting](#hosting) · [Privacy](#privacy-and-withdrawal)

## Install

**Got an invite?** Run the command your host sent you, then open the space with `~/.local/bin/secondary browse`. The first-time command needs Git and Node 24 with npm. It keeps the checkout in `~/.local/share/secondary-client`.

### Run your own space

Use Git, Node 24 and pnpm 11. If you need pnpm, run `corepack enable pnpm`. Replace `Ana` and `garden` with your name and first space.

```sh
git clone https://github.com/armaan-25/secondary.git
cd secondary
pnpm install --frozen-lockfile
scripts/install-cli.sh
export PATH="$HOME/.local/bin:$PATH"
secondary serve --name Ana --space garden
```

Browse opens automatically. Press `a` to save a link, `/` to search and `,` for settings. Press `q` to return to the server prompt, then Enter to reopen Browse or Ctrl-C to stop the server.

- **Restart** with `secondary serve`. If the server is already running, use `secondary browse`.
- **Keep the checkout and Node in place.** Add the `export PATH` line to your shell profile for future terminals.
- <a id="try-it-locally"></a>**Try the demo** with `pnpm demo` from the checkout. It uses a temporary space with invented notes. Press `q` twice to exit and discard it.

### Invite someone

**For another computer, [host over HTTPS](#hosting) first.** The local server only works on this computer. In a second terminal, check the address with `secondary status` before inviting.

```sh
secondary invite Ben --space garden --copy
```

Send the copied command privately. It works once and expires in 24 hours. Omit `--copy` to print both the first-time and already-installed commands.

In Browse, press `,`, select the space with Tab, then press `t` → `i`. Type a name and press Enter. Press `c` for the first-time command or `j` for join only. New members can contribute. To change their role, select them with ← → in **Team members** and press `e`.

## Commands

Run `secondary --help` for the main commands or `secondary <command> --help` for flags. Replace `<placeholders>` with your values. For scripts, put `--json` before the command.

| Command | What it does |
| --- | --- |
| `secondary` | Open your saved space or choose how to host one |
| `secondary init` | Preview server, agent, capture and sync setup. Repeat with `--apply` to save |
| `secondary serve` | Start the local server and open Browse |
| `secondary browse` | Open Browse on a running server |
| `secondary status` | Check the active server, login, spaces, agents and sync queue |
| `secondary invite <name> --space <space> --copy` | Copy an invitation as the owner |
| `secondary join <invite>` | Redeem an invitation with an installed client |
| `secondary add <url> "why it matters" --tag <tag>` | Save a link with a note and tag |
| `secondary search <words>` | Find sources and entries. `saved:ben` filters by saver, `from:ben` by message sender |
| `secondary context "<task>" --explain` | Inspect the sources and decisions selected for a task |
| `secondary log` | List changes by number, author and time |
| `secondary connect <agent>` | Preview MCP and prompt setup for `codex` or `claude-code` |
| `secondary disconnect <agent>` | Preview removing the connection. Repeat with `--apply` to confirm |
| `secondary mcp --remote --agent <agent>` | Run the stdio MCP bridge with a saved agent token |
| `secondary settings` | Show prompt settings. Use `--space <space>` for memory or `--agent <agent>` for autosave |
| `secondary sync` | Deliver selected conversations and refresh local Markdown copies |
| `secondary space list` | List the spaces you can access |

For `add`, `search`, `context` and `log`, use `--space garden` if you have multiple spaces and no project default.

```sh
secondary add https://example.com/soil-survey "Use this method for the first tray" --space garden --tag soil
secondary search soil --space garden
```

### Spaces and collaboration

Explore the command groups with `secondary space --help`, `secondary space route --help` and `secondary space admin --help`.

<details>
<summary>Sources, notes, tags and exports</summary>

| Command | What it does |
| --- | --- |
| `secondary space rename <space> "<title>"` | Rename a space for everyone while keeping its ID |
| `secondary space sources <space>` | List saved sources and their IDs |
| `secondary space related <space> <source>` | Show related links, exchanges, decisions and objections |
| `secondary space note <space> <source> "<text>"` | Add a shared note. Append `--private` to keep it on this device |
| `secondary space private <space> <source>` | List your local drafts and their IDs |
| `secondary space promote <space> <source> <note>` | Share one private note with the space |
| `secondary space discard <space> <source> <note>` | Delete a local draft |
| `secondary space flag <space> <source> <status>` | Mark a link `broken`, `outdated` or `verified` |
| `secondary space freshness <space>` | See reported problems and papers due for review |
| `secondary space export <space> --out <file>` | Write cited Markdown. Add `--directory <name>` to limit the export |
| `secondary space withdraw <space> <source>` | Permanently withdraw a source you or your agent added |

A repeated URL keeps each contributor’s credit. Add tags with `secondary add --tag` or edit them with `t` on a selected source in Browse. Private notes are plaintext in `personal.db` beside your CLI configuration.

</details>

<details>
<summary>Catch up, ask questions and hand off work</summary>

| Command | What it does |
| --- | --- |
| `secondary space catchup <space>` | See changes since your last visit. Add `--peek` to keep your place |
| `secondary space people <space> <topic>` | Find contributors and supporting sources |
| `secondary space recall <space> <topic>` | Find saved links and exchanges |
| `secondary space ask <space> "<text>"` | Ask a question |
| `secondary space questions <space>` | See open questions and suggested answers |
| `secondary space answer <space> <question> <reference>` | Confirm a source ID or an entry such as `k-000000000001@1` |
| `secondary space reopen <space> <question>` | Reopen a question |
| `secondary space handoff <space> "<text>"` | Leave progress and next steps |
| `secondary space handoffs <space>` | Read progress reports from people and agents |

</details>

<details>
<summary>Decisions, corrections and agent proposals</summary>

| Command | What it does |
| --- | --- |
| `secondary space entries <space>` | List knowledge entries |
| `secondary space show <space> <entry>` | Read every version and its author |
| `secondary space decide <space> "<text>" --cite <source>` | Record a decision. `--kind` also accepts `constraint`, `preference`, `lesson` or `objection` |
| `secondary space correct <space> <entry> "<text>" --base <version>` | Correct the version you read |
| `secondary space retire <space> <entry> --base <version>` | Retire an entry |
| `secondary space resolve <space> <entry> --base <version>` | Close an objection |
| `secondary space review <space>` | List proposals, conflicts and potential duplicates |
| `secondary space accept <space> <entry> <proposal>` | Accept an agent’s proposal |
| `secondary space reject <space> <entry> <proposal> --reason "<text>"` | Reject a proposal and record why |

If a write returns `stale_base`, read the latest version before editing. Use `--at <change>` with `search` or `context` to revisit a change from `secondary log`.

The owner sets `secondary settings --space garden --memory balanced` for future proposals. `manual` keeps all proposals in review. `balanced` can surface new cited lessons and preferences that pass a similarity check. `automatic` also allows other new cited entries. Only people can confirm proposals. Edits, merges and uncited proposals always wait for review.

</details>

### Agents and capture

<a id="connect-an-agent"></a>

<details>
<summary>Connect an agent and choose project defaults</summary>

With the server running and the agent CLI on your PATH, preview the changes. Run the second command if the server, account and access look right.

```sh
secondary connect codex
secondary connect codex --apply
```

Restart Codex and review `/hooks`. For Claude Code, replace `codex` with `claude-code` and restart Claude Code. Joining a space saves credentials. Connecting installs the MCP bridge and prompt hook. Other clients can run `secondary mcp --remote --agent <agent>` with a saved agent login or use `https://<server>/mcp` with their own agent token.

For automatic prompt context, put `.secondary.json` in your project root. Use the server address from `secondary status`.

```json
{ "server": "http://127.0.0.1:41730", "space": "garden", "folder": "kb" }
```

`folder` is optional. Run `secondary sync` once inside the project to register a read-only Markdown copy. Later syncs refresh it from any directory. Browse also lets you set the default space with `,` → `s` → `b` and change the copy folder with `f`.

| Command | What it does |
| --- | --- |
| `secondary context "plan the survey" --agent codex --explain` | Preview what a fresh prompt receives |
| `secondary context --setup codex` | Print the hook for manual setup |
| `secondary settings --context off` | Disable automatic prompt context on this machine |
| `secondary settings --context off --agent codex` | Disable it for one client |
| `secondary settings --context off --project` | Disable it for this project |

Use `on` at the same scope to undo an opt-out. Manual context and MCP calls still work.

</details>

<a id="save-links-when-an-agent-reads-a-channel"></a>

<details>
<summary>Save links from Slack, email and agent tools</summary>

If your agent already reads Slack over MCP, preview a rule for one channel. Replace `C123` with its ID. Verify the reader, destination and audience, then repeat with `--apply` and restart the agent.

```sh
secondary settings --agent claude-code --from slack:C123 --space garden --domain arxiv.org
secondary settings --agent claude-code --from slack:C123 --space garden --domain arxiv.org --apply
secondary settings --agent claude-code
```

This saves public links to the domain and its subdomains when the agent reads the channel. Use `--tool` for a different MCP reader, `--save with-notes` to include nearby words on the same line or `--save off` to disable the rule. Recheck the audience after access changes. Retry a failed save by reading the channel again.

For a single email or message, ask a connected agent to save a selected link and sentence with MCP `capture`. This credits the agent and person it represents. For sender attribution and replies, use a consented route. Secondary does not poll Slack or email.

</details>

<a id="save-bookmarks-together"></a>

<details>
<summary>Browser extension, bookmarks and private imports</summary>

On macOS or Linux, enable Developer mode in `chrome://extensions`. Choose **Load unpacked** and select `apps/extension` in the checkout. Open Secondary in the toolbar and run the command it shows.

| Command | What it does |
| --- | --- |
| `secondary space browser <extension-id>` | Connect Chrome to the CLI. Add `--browser chromium` for Chromium or `--remove` to disconnect |
| `secondary space import-bookmarks <space> <file>` | Preview a bookmark HTML or Chromium JSON export. Repeat with `--apply <preview>` to share |
| `secondary space import-library <space> <folder>` | Import saved links and text notes into a one-person space |
| `secondary space import-sessions <space> <connector> <folder> --project <path>` | Import links you typed in one project into a one-person space |

Press Alt+Shift+S (Option+Shift+S on Mac), check the server and readers, then choose **Save page**. For automatic saves, choose **Auto-save bookmarks → Allow folder access → Watch folder**. New links added or moved directly into that folder share their URL, title and optional tag. Existing bookmarks and subfolders stay out. A `!` badge means delivery failed. Reopen the page to retry.

For an export, use `--folder Papers` to select a subtree and `--tag reading` to tag the results. `--folder-tags` shares eligible folder names. For an MCP bookmark reader, see [browser and bookmark capture](ARCHITECTURE.md#browser-and-bookmark-capture).

Library and session imports send selected content to the server. Adding people later can expose that content. Session connectors include `claude-code`, `codex`, `opencode`, `gemini-cli`, `vscode-copilot` and `cursor`.

</details>

<a id="capture-a-conversation-into-a-space"></a>

<details>
<summary>Messages, conversation routes and scheduled sync</summary>

A route connects a two-person conversation to a space. On macOS, grant the CLI access to Messages. Ana selects one chat, previews the audience and creates the route. Ben reviews it and consents from his own login.

```sh
# Ana
secondary space route chats
secondary space route preview garden --with ben --chat "<chat-id>"
secondary space route create garden --with ben --chat "<chat-id>"

# Ben
secondary space route list garden
secondary space route consent garden "<route-id>"

# Ana
secondary sync
secondary space route status
```

By default the route shares links and replies from the time both people consent. Adding `--mode with-explanations` to preview and create also includes the sender’s next message within 120 seconds. That message could be unrelated.

For Slack exports, email or agent chats, replace `--chat` with `--channel slack-export --account team --conversation C1 --handle U2=ben`. Use the same channel in your producer and route. Verify sender mappings before sharing.

| Command | What it does |
| --- | --- |
| `secondary space ingest <channel>` | Read JSON lines from stdin. Use `--private <space>` for unmatched links |
| `secondary space route deliver` | Read and deliver pending conversations now |
| `secondary space route pause <space> <route>` | Pause local reading and delivery, keeping the queue |
| `secondary space route resume <space> <route>` | Continue from now, skipping the pause |
| `secondary space route stop <space> <route>` | Stop future sharing and keep previous material |
| `secondary space route unsend <space> <message>` | Withdraw a single message |
| `secondary space route withdraw <space> <route>` | Stop the route and withdraw what it shared |
| `secondary sync --schedule on --every 30m` | Schedule sync on macOS at the next login. Use `--schedule off` to remove it |
| `secondary sync --route <id>` | Run one route now. Paused routes stay paused |
| `secondary sync --route <id> --schedule on --every 1h` | Limit a route to hourly sync. Use `--every default` to reset or `--schedule off` for manual delivery |

A route interval uses the global sync timer. Schedule it at least as often as your fastest route. A scheduled job may need its own Messages permission.

</details>

### Hosting

`secondary serve` runs Node and SQLite on this computer. To share across devices, use a server reachable over HTTPS. You can deploy to your own Cloudflare account from the full checkout. A new deployment starts with an empty space. Local data stays on your machine.

<details>
<summary>Cloudflare deployment and optional search by meaning</summary>

In Browse, press `,` → `s` → `S`, sign in with `i` and choose **Deploy to Cloudflare**. Alternatively, run these commands from the checkout. Deployment creates or updates the `secondary-spaces` Worker and sets its admin secret. Keep the owner configuration for redeploys.

```sh
pnpm --filter @secondary/server exec wrangler login
secondary serve --cloudflare --name Ana --space garden
secondary status
```

Check that `status` shows your Worker’s HTTPS address before inviting someone. Have one person add a link and the other search for it. The public `/health` endpoint only checks availability.

- **Local search** uses keywords by default. Preview `secondary init --host local --semantic on`, repeat with `--apply` and restart. The first start downloads about 31 MB of model files. Text and searches stay on the server.
- **Cloudflare Workers AI** is off by default. Adding `--semantic-spaces garden` to the deploy command sends that space’s existing and new content and queries to Workers AI. Get permission first and check [pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/). Specify every enabled space on each deployment. Omitting the flag disables hosted embeddings.
- **Project labels** come from `SECONDARY_SPACE_PROJECTS`. For example, `{"garden":{"Orchard":["apple study"]}}` groups matching sources in Browse. Labels leave access and capture destinations unchanged.

See [hosting limits](SPEC.md#10-hosting-partly-built) and [server operations](ARCHITECTURE.md#running-the-server) for backups, restore and deployment details.

</details>

<details>
<summary>Server administration, credentials and troubleshooting</summary>

If Browse cannot reach the server, check `secondary status`. Restart a stopped local server with `secondary serve`. For an HTTPS space, check with its host. Set `SECONDARY_SPACE_URL` to select another saved server.

Use `secondary serve --port <port> --data <folder>` to choose a local port and data directory. On macOS, preview `secondary init --host local --service on` and repeat with `--apply` to start at the next login. Use `--host saved` for guided setup after joining an existing server.

| Command | What it does |
| --- | --- |
| `secondary doctor` | Check the configured server and login |
| `secondary version` | Show the CLI version |
| `secondary completion <shell>` | Print completions for Bash, Zsh or Fish |
| `secondary space login --url <url>` | Read a token from stdin. Add `--agent <name>` for an agent login |
| `secondary space admin create <space>` | Create a space |
| `secondary space admin person <id> "<name>"` | Register a person |
| `secondary space admin token <person> --spaces <names...>` | Issue a token, displayed once. Add `--agent <name>` for an agent |
| `secondary space admin tokens` | List tokens without their secrets |
| `secondary space admin revoke <token-id>` | Revoke a token immediately |

`secondary space admin` requires `SECONDARY_SPACE_URL` and `SECONDARY_SPACE_ADMIN_TOKEN`. Keep the admin secret on the host. Routine invitations use the owner’s login.

</details>

### Terminal and developer reference

<a id="browse-a-space"></a>

<details>
<summary>Browse shortcuts and settings</summary>

| Where | Keys |
| --- | --- |
| Navigate | ↑↓ or `j` / `k` to move, Enter to open, Space to preview, Esc to go back, `r` to reload, `?` for help |
| Directory | `a` add link, `d` record entry, `w` review, `e` export, `/` search, Tab switch space |
| Source | `t` tags, `n` note, `g` connections, `F` link health, `p` private note, `P` private notes, `s` share a selected note |
| Entry | Space history, `c` correct, `x` retire, `v` resolve objection |
| Review | `y` accept, `n` reject |
| Team | `u` catch up, `R` recall, `G` contributors, `f` freshness, `H` handoff, `b` handoffs |
| Questions | `Q` ask, `o` open questions, `y` confirm suggestion, `Y` cite an answer, `U` reopen |
| Report | Enter locate, Page Up / Page Down read, `[` / `]` change page |
| Space settings | `,` settings, Tab switch space, `n` rename a selected space, `t` team members, `i` invite |
| Sources and Trash | `b` block or unblock, `x` move to local Trash, `u` restore for up to 30 days |
| Global settings | `c` connect an agent, `s` server, `S` hosting from the server page, `v` switch saved server |
| More | `m` shows entries, review, capture routes and tokens. On a route, `y` consents, `p` pauses or resumes, `s` stops and `x` withdraws |

The selected screen matters. In **Settings → Sources**, Trash hides a source on this device. On a **directory source**, `x` asks to withdraw it permanently for everyone.

</details>

<a id="build-a-client"></a>

<details>
<summary>Build a client with JSON, HTTP or MCP</summary>

```sh
secondary --json browse
secondary --json browse --space garden --limit 50
```

Keep the first page’s `data.browse` metadata and append `data.sources`. Pass `data.next` as `--cursor` until it is null. Restart at page one on `space_changed`. Personal Browse filters do not apply.

For commands that return records, select `--json`, `--ndjson`, `--table` or `--md` before the command. Output options include `--compact`, `--no-header`, `--paths`, `--null` and `--quiet`.

A trusted backend can call `GET /v1/me` and `GET /v1/spaces/garden/all?browse=1&limit=50` with the person’s bearer token. HTTP responses omit the CLI envelope. Display `titles?.[id] ?? id` and use the stable ID for requests.

For bookmarks, get editable destinations and their readers from `GET /v1/bookmarks`. Send the destination’s `scope`, `via` (`browser` or `bookmarks`) and one to eight `items` with `url` and optional `title`, `note` and `tags` to `POST /v1/spaces/garden/bookmarks`. Check each result. On `409 audience_changed` refresh the choices and ask again.

For MCP, use `search` and `get_context` for retrieval, `capture` to save selected material, `contribute` for notes, questions and handoffs, and `explore` to read them. `secondary capture-tool` and `secondary space browser-host` are internal entry points for hooks and browser native messaging.

</details>

<a id="deliver-from-a-script"></a>

<details>
<summary>Deliver from a script</summary>

For local JSON lines, follow [LocalEventSchema](packages/knowledge/src/conversation.ts). Keep the account, conversation, sender, message ID and timestamp stable. To edit text, preserve links, thread and reply target and increase `revision`. To delete a message, send a higher revision with `"deleted":true` and omit the content.

For HTTP delivery as the route publisher, send 1–500 events for one route to `POST /v1/spaces/garden/events`. Use `sharedEventId(route, channel, localId)` for each ID and reply target. Send only the classified fields in `SharedEventSchema`. Raw handles, account IDs and conversation IDs stay local.

```json
{"events":[{"v":1,"route":"r-0123456789ab","id":"e-0123456789abcdef01234567","kind":"link","author":"ben","at":"2026-12-27T15:00:00-05:00","text":"Try this for planning","links":["https://example.com/paper"],"revision":0}]}
```

Replace the route and event IDs. Replies and explanations need `replyTo` and empty `links`. Receipts follow input order. Retry `held` items after consent, arrival of a missing parent or completed erasure. Duplicates are already recorded. Check the code on refused items.

To report an upstream deletion over HTTP, keep the event ID, route, author and time, increase `revision` and send `"kind":"delete"`, `"text":""` and `"links":[]`. Deletion is final for that message. Its source and separate replies have their own withdrawal rules. To withdraw a delivered message, use `DELETE /v1/spaces/garden/messages/<event-id>`.

</details>

<details>
<summary>Test with invented data</summary>

Run from a full checkout with Node 24 and pnpm 11. The Worker smoke uses a local runtime.

| Command | What it checks |
| --- | --- |
| `pnpm demo` | Explore Ana and Ben’s temporary space. After building, `scripts/try.sh` runs the same demo |
| `pnpm run check:release` | Repository checks, offline package install and local Worker smoke |
| `pnpm --filter @secondary/cli build` | Rebuild `packages/cli/dist/index.js` |
| `node scripts/smoke-cli.mjs` | Built CLI against Node. Add `--worker` for the local Worker |
| `node scripts/test-clients.mjs --browse` | Test installed Codex and Claude Code clients with temporary profiles |
| `pnpm --filter @secondary/server eval` | Evaluate retrieval and access isolation |
| `pnpm --filter @secondary/server bench:baseline` | Benchmark search, context, ingestion and memory |

See [architecture and benchmarks](ARCHITECTURE.md#reproducing-the-baseline-and-the-retrieval-eval) for model options and measurement details.

</details>

<details>
<summary>Upgrade or uninstall</summary>

**Upgrade.** Stop scheduled capture and the local server. Back up `~/.config/secondary`, `~/.local/state/secondary` and the server data directory (default `~/.local/share/secondary-server`). Use your configured paths if different. Keep the removal ledger in `SECONDARY_BACKUP_DIR` current through [restores](ARCHITECTURE.md#running-the-server). Update the checkout, reinstall dependencies, rerun `scripts/install-cli.sh`, restart and check `secondary status` before resuming capture. After a desktop migration, sign in and recreate routes on the intended server.

Node snapshots an older database before upgrading it. Leave room for another copy. If the upgrade is interrupted, protect any `upgrade-*` folder as private data. Recover only from a complete database file.

**Uninstall.** Stop bookmark watching and run `secondary space browser <extension-id> --remove` before removing the extension. Run `secondary disconnect <agent> --apply` for each configured agent while its server is reachable. If enabled, remove scheduled sync with `secondary sync --schedule off` and local hosting at login with `secondary init --host local --service off --apply`. Log out and back in to unload the jobs. Deleting `~/.local/bin/secondary` leaves your configuration and data in place.

</details>

### Privacy and withdrawal

Everyone with access to a space can read its shared material. Editors can also contribute and owners manage access. People and agents have separate tokens. Keep `~/.config/secondary/space.json` and server files private.

Withdrawing a source removes it from shared reads and prevents the URL from being added again. Entries that cited it keep their text and return to review. Exports, previous agent reads, local backups and Cloudflare’s 30-day recovery history may retain copies.

[Specification](SPEC.md) · [Architecture](ARCHITECTURE.md) · [MIT license](LICENSE) · [Third-party credits](NOTICE)
