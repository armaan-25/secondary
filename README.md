# Secondary

## Overview

Secondary is an open-source, self-hosted knowledge base for teams and their AI agents. Run it locally with SQLite or host it in your Cloudflare account. Search private and shared spaces from the terminal, connect an agent over MCP, or build a client with the HTTP API.

When Ben shares a paper and Ana adds a note, both agents can find the same source, see who contributed what and follow later corrections. Shared conversation routes require both people’s consent. You can also save links privately from your own accounts.

[Install](#install) · [Invite someone](#invite-someone) · [Build a UI](#build-a-ui) · [Commands](#commands) · [Private capture](#private-capture) · [Hosting](#hosting) · [Privacy](#privacy-and-withdrawal)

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

<a id="build-a-client"></a>

## Build a UI

A space is the same collection of sources, notes and corrections in every client. Start with the CLI on a signed-in machine. Use HTTP from a trusted backend for a web app, or MCP for an agent.

```sh
secondary --json browse
secondary --json browse --space garden --limit 50
```

The first command returns `data.spaces` and optional display titles. Use the stable space ID in requests. The second returns a page of `data.sources`. Render `title || url` and the saver in `addedBy`. For a shared conversation, `exchange[].author` identifies who actually sent each message. Private link capture omits the conversation.

<details>
<summary>Run a local reading list with Node 24 and no UI dependencies</summary>

After installing, run this from the checkout in another terminal. Replace `garden` with your space ID. Open the printed address on this computer. Refresh to see changes or press Ctrl-C in the terminal to stop. Keep the address private. Anyone on this machine with the link can see the first 50 sources until you stop the process.

```sh
node --input-type=module <<'JS'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'

const space = 'garden'
const path = '/' + randomUUID()
const text = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const server = createServer(async (req, res) => {
  if (req.method !== 'GET' || req.url !== path || req.headers.host !== host)
    return res.writeHead(404).end()
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [
      'packages/cli/dist/index.js', '--json', 'browse', '--space', space, '--limit', '50'
    ], { maxBuffer: 8 * 1024 * 1024, timeout: 10000 })
    const { sources, browse, next } = JSON.parse(stdout).data
    const rows = sources.map(({ title, url, addedBy }) => {
      const by = addedBy.kind === 'person' ? addedBy.id : addedBy.name + ' (agent)'
      return `<li>${text(title || url)} <small>saved by ${text(by)}</small></li>`
    })
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><title>Reading list</title><style>
      body{color-scheme:light dark;font:17px/1.5 system-ui;max-width:42rem;margin:8vh auto;padding:1rem}
      ul{padding:0;list-style:none}li{border-top:1px solid #8885;padding:1rem 0;overflow-wrap:anywhere}
      small{display:block;opacity:.7}
    </style><h1>${text(browse?.title || space)}</h1>
    ${rows.length ? '<ul>' + rows.join('') + '</ul>' : 'No sources yet.'}
    ${next ? '<small>Showing the first 50 sources.</small>' : ''}`)
  } catch {
    res.writeHead(502).end('Could not load the space. Check secondary status and the space ID.')
  }
})
let host
server.listen(0, '127.0.0.1', () => {
  host = '127.0.0.1:' + server.address().port
  console.log('http://' + host + path)
})
JS
```

The CLI handles the saved login. The browser receives escaped display text and no token. This local example uses one process per refresh and caps the JSON response at 8 MiB. Personal Browse filters such as local Trash do not apply to the API or JSON export.

</details>

<details>
<summary>Build a web app with the HTTP API</summary>

Authenticate each visitor in your app. Keep their Secondary bearer token on the backend. Send `Authorization: Bearer <person-token>` over HTTPS or loopback HTTP. Never ship a shared owner token to the browser. HTTP returns the payload directly, without the CLI’s `data` wrapper.

| UI action | Request |
| --- | --- |
| Space picker | `GET /v1/me` → `spaces` and `titles?.[id] ?? id` |
| Source list | `GET /v1/spaces/garden/all?browse=1&limit=50` |
| Search | `GET /v1/spaces/garden/search?q=soil` |
| Save a link | `POST /v1/spaces/garden/sources` with JSON `{"url":"https://example.com/soil","note":"First trial"}` |
| Detect changes | `GET /v1/spaces/garden/log?since=0&limit=1` → `last` |

- **Load more.** Keep the first page’s metadata. Append sources using `&cursor=<next>` or CLI `--cursor <next>` until `next` is null. On `409 space_changed`, discard partial results and restart from page one.
- **Refresh.** Read the log position **before** loading the list. Poll with `since=<last>` while the view is open. Reload when `last` changes. This catches saves made during the initial load.
- **Access.** Handle `401` by signing in again. On `403`, clear the affected view and recheck access. Keep caches separate for each server, login and space.

See the [request handlers](apps/server/src/api.ts), [terminal client](packages/cli/src/browse/data.ts) and [client data flow](ARCHITECTURE.md#building-another-client).

</details>

## Commands

Run `secondary --help` for the main commands or `secondary <command> --help` for flags. Replace `<placeholders>` with your values. For scripts, put `--json` before the command.

| Command | What it does |
| --- | --- |
| `secondary` | Open your saved space or choose how to host one |
| `secondary init` | Preview server, agent, capture and sync setup. Repeat with `--apply` to save |
| `secondary serve` | Start the local server and open Browse |
| `secondary browse` | Open Browse on a running server |
| `secondary browse MEMORY.md` | Preview Markdown or read any local UTF-8 text file |
| `secondary browse --edit paper.tex` | Type immediately. Ctrl+S saves and Esc returns to the reader |
| `secondary init --git` | Preview project memory files. Add `--apply` to create missing files |
| `secondary browse --git` | Find files, inspect metadata and history, stage, commit, fetch, pull or push |
| `secondary trace view` | Browse and search [private, finished sessions](#private-sessions) on this device |
| `secondary sync --git fetch` | Update remote references. Use `pull` to fast-forward or `push` to send branch commits |
| `secondary status` | Check the active server, login, spaces, agents and sync queue |
| `secondary invite <name> --space <space> --copy` | Copy an invitation as the owner |
| `secondary join <invite>` | Redeem an invitation with an installed client |
| `secondary add <url> "why it matters" --tag <tag>` | Save a link with a note and tag |
| `secondary search <words>` | Find sources and entries. `saved:ben` filters by saver, `from:ben` by message sender |
| `secondary context "<task>" --explain` | Inspect the sources and decisions selected for a task |
| `secondary log` | List changes by number, author and time |
| `secondary connect <agent>` | Preview MCP and prompt setup for `codex` or `claude-code`. Use `--spaces <names...>` to scope a new token |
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

### Private capture

Press `,` then uppercase `I` in Browse or Serve to open **Global settings → Integrations**. Choose Slack, Gmail or Messages with ← →. Enter opens setup and `c` copies its link. Setup alone starts no capture.

Choose a new space ID such as `incoming` on a server you trust. The first applied pull can create a dedicated personal space with an owner login. You can reuse that space for multiple accounts. It rejects invitations and grants to other people. Existing shared spaces cannot be converted. Agents need an explicit grant. The server operator still controls the database and backups.

**Preview first.** These commands check the destination with Secondary without contacting Slack or Gmail.

```sh
secondary space pull slack --all --from-now --private incoming --watch 300
secondary space pull gmail --from-now --private incoming --watch 300
```

With `--json` before `space`, check for `links only` and `since first activation`. Use one terminal per authorized workspace or inbox. The local reader processes message bodies to extract links. It sends matching URLs and the provider tag to the private space, omitting text, sender handles and headers. URLs can contain sensitive information. Add `--domain arxiv.org` to both preview and apply to restrict saved links.

<details>
<summary>Slack · joined channels, no bot</summary>

1. Choose **Slack → Joined channels** and press Enter. Pick a workspace. The [app manifest](https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests/) requests only **User Token Scopes** for `channels:read`, `channels:history`, `groups:read` and `groups:history`. Leave **Bot Token Scopes** empty. No posting, bot user or channel invitation is needed.
2. Review and authorize the app in that workspace. In **OAuth & Permissions** copy the **User OAuth Token**. Use `a` in Integrations to reopen your apps.
3. In Bash or zsh run the block below. Paste the token at the hidden prompt. The subshell drops it on exit.

```sh
(
  printf 'Slack user token (hidden) '
  IFS= read -rs SECONDARY_SLACK_USER_TOKEN || exit 1
  printf '\n'
  export SECONDARY_SLACK_USER_TOKEN
  secondary space pull slack --all --from-now --private incoming --watch 300 --apply
)
```

Repeat per workspace. `--all` reads [joined, active public and private channels](https://docs.slack.dev/reference/methods/users.conversations/) each pass. It excludes DMs, group DMs, bot posts and replies to threads started before activation. For one channel press `s` to select public or private permissions and replace `--all` with `--channel C1` using your channel ID.

</details>

<details>
<summary>Gmail · new inbox links</summary>

1. Choose **Gmail** and press Enter to [enable the Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com) in your own project. Follow Google's [desktop setup](https://developers.google.com/workspace/gmail/api/quickstart/python) for the consent screen. Add the accounts you plan to use as test users if required.
2. Press `a` to open [OAuth clients](https://console.cloud.google.com/auth/clients). Create a **Desktop app** client and save its JSON outside the checkout, for example as `~/Downloads/secondary-gmail.json`. Keep this file private.
3. From the checkout, run the block below once per inbox in a separate terminal. This optional [uv](https://docs.astral.sh/uv/) command runs Google's OAuth helper in an isolated Python environment. Choose the account in the browser. [`gmail.readonly`](https://developers.google.com/workspace/gmail/api/auth/scopes) grants mailbox read access. Secondary limits its pull to the Inbox.

```sh
uv run --no-project --no-env-file --with google-auth-oauthlib python - "$HOME/Downloads/secondary-gmail.json" <<'PY'
import os, sys
from google_auth_oauthlib.flow import InstalledAppFlow
flow = InstalledAppFlow.from_client_secrets_file(
    sys.argv[1], scopes=["https://www.googleapis.com/auth/gmail.readonly"])
creds = flow.run_local_server(host="127.0.0.1", port=0, prompt="select_account consent")
if not creds.refresh_token:
    sys.exit("Google did not issue a refresh token. Check the OAuth client and consent.")
os.environ.update(SECONDARY_GMAIL_REFRESH_TOKEN=creds.refresh_token,
                  SECONDARY_GMAIL_CLIENT_ID=creds.client_id,
                  SECONDARY_GMAIL_CLIENT_SECRET=creds.client_secret)
os.execlp("node", "node", "packages/cli/dist/index.js", "space", "pull", "gmail",
          "--from-now", "--private", "incoming", "--watch", "300", "--apply")
PY
```

The example passes credentials to the watcher in memory. Rerun it to sign in again after stopping. If you already supply the three refresh variables above or a short-lived `SECONDARY_GMAIL_ACCESS_TOKEN`, use `secondary space pull gmail --from-now --private incoming --watch 300 --apply` directly. Refresh credentials take precedence. The reader skips drafts, spam, trash and attachments.

</details>

**Check and stop.** Each completed pass prints counts. Check the space with `secondary space sources incoming` in a different terminal. The watcher waits 300 seconds between passes in the foreground. Ctrl-C stops it. Normal `secondary sync` never polls these accounts. The first applied run records a cutoff on this device. Keep `--from-now` on every run with the same server, account, space, selection and domain to resume. Provider deletions do not remove saved links.

<details>
<summary>Messages, history imports and agent access</summary>

**Applying without `--from-now` can scan available history.** Messages has no time cutoff. Slack requires `--from-now` with `--all`. Preview the following choices without `--apply` and replace the sample IDs before using them.

```sh
secondary space pull gmail --account ana@example.com --private incoming
secondary space pull slack --account T1:U1 --channel C1 --private incoming
secondary space pull messages --chat "<chat-id>" --private incoming
secondary space pull messages --all --private incoming
```

For Slack, the account is the workspace and user IDs from [`auth.test`](https://docs.slack.dev/reference/methods/auth.test/) as `T…:U…`. For Gmail, use your email address. The reader checks the account behind the credential.

**Messages** uses read-only access on macOS. Open Messages in Integrations to grant your terminal Full Disk Access and restart the terminal. `secondary space route chats` lists chat IDs. Choose one chat, including a group, or explicitly select `--all` for all incoming chats. Outgoing messages and reactions are skipped.

Use a [shared route](#capture-a-conversation-into-a-space) for a conversation where both people want to share the sender and replies.

For a new agent connection, preview `secondary connect codex --spaces incoming` or `secondary connect claude-code --spaces incoming` and repeat with `--apply`. A new token gets only the listed spaces. Default connections exclude private capture. Existing agent tokens keep their current access.

</details>

<a id="save-links-when-an-agent-reads-a-channel"></a>

<details>
<summary>Save links through agent tools</summary>

If your agent already reads Slack over MCP, preview a rule for one channel. Replace `C123` with its ID. Verify the reader, destination and audience, then repeat with `--apply` and restart the agent.

```sh
secondary settings --agent claude-code --from slack:C123 --space garden --domain arxiv.org
secondary settings --agent claude-code --from slack:C123 --space garden --domain arxiv.org --apply
secondary settings --agent claude-code
```

This saves public links to the domain and its subdomains when the agent reads the channel. Use `--tool` for a different MCP reader, `--save with-notes` to include nearby words on the same line or `--save off` to disable the rule. Recheck the audience after access changes. Retry a failed save by reading the channel again.

For a single email or message, ask a connected agent to save a selected link and sentence with MCP `capture`. This credits the agent and person it represents. The agent rule runs only when the agent reads the source.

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

<a id="private-sessions"></a>

<details>
<summary>Private sessions across agents and devices</summary>

Pick a finished UTF-8 JSON or JSONL export up to 32 MiB. For a collection, inspect the titles first and choose one number. For a single session, skip `inspect` and omit `--select`.

```sh
secondary trace inspect conversations.json
secondary trace import conversations.json --select 2 --project garden
secondary trace view
secondary trace search "soil moisture" --project garden
```

Press `/` to search and Enter to jump to a match. Arrows move between turns, Page Up and Page Down scroll long messages, Esc goes back and `q` quits. Search includes tool arguments and results. Hits appear in reverse import and turn order.

Readers cover selected JSON shapes from ChatGPT, Claude, Gemini, Grok, Claude Code, Codex, OpenCode, Cursor, Gemini CLI, VS Code Copilot, GitHub Copilot and Pi. They also recognize Antigravity steps, CodexHost Antigravity histories, Kiro workspace events, Kimi message events, MiniMax envelopes and uncompressed DeepSeek events. For other `role`/`content` message arrays, supply `--provider <name>`. Export formats vary. Check the imported turns before relying on them.

The archive is off until you use it. The local SQLite file at `~/.local/state/secondary/traces/private.db` uses owner-only permissions and contains **plaintext**, including original tool data and potentially secrets or inactive branches. Space search, scheduled space sync and the shared MCP server cannot query the archive. Processes with your OS account's file access can still read it.

**Continue a project in another agent.** Start by checking the material an agent could retrieve.

```sh
secondary trace resume --project garden --provider claude-code
secondary trace recall "watering schedule" --project garden
secondary trace decisions --project garden
secondary trace review <id> <turn> accepted
```

`resume` returns the task, recent dialogue, attempted edits, possible failures and accepted decisions with source turns. It selects the latest session by recorded timestamp, falling back to import time. Verify the files before acting. Short user statements such as “We decided to water early” become candidates. Review with `accepted`, `dismissed` or `candidate`. These labels stay on this device. The original dialogue remains searchable.

For private agent access, register a **separate local stdio MCP server** in a trusted client. Use an absolute path to the built CLI. An equivalent MCP client configuration is

```json
{
  "mcpServers": {
    "secondary-private": {
      "command": "node",
      "args": ["/absolute/path/to/packages/cli/dist/index.js", "trace", "mcp", "--project", "garden"]
    }
  }
}
```

Ask the agent to use `resume_session` to pick up the latest Claude Code session, `search_sessions` to locate a previous exchange or `accepted_decisions` to see reviewed choices. Access covers all past and future dialogue under the chosen project label, even across server profiles. Use distinct labels for unrelated work. A client may send returned excerpts to its model provider. Remove this server from the client and stop the process to disconnect.

Add `--semantic` to `trace recall` or `trace mcp` for local similarity search with the [cached local model](#hosting). Alternatively pass `--model-dir <path>` with the pinned potion-base-8M files. Private recall never downloads a model. Word matches appear first, then similar dialogue. First use builds local vectors for the selected scope.

**Capture finished files automatically.** Use a dedicated folder. Producers should finish writing elsewhere and rename into this folder as `*.trace.json`, `*.trace.jsonl` or `*.trace.ndjson`. Existing marked files count too.

```sh
secondary trace watch <folder> --project garden
secondary trace watch <folder> --project garden --apply
```

The first command previews. The second polls every 30 seconds while running. Use `--once` for a scheduler or `--interval 60` to change the delay. Files that failed to import appear under `skipped` and are retried.

For [Claude Code](https://code.claude.com/docs/en/hooks) or [Codex](https://developers.openai.com/codex/hooks/), configure the following as a `SessionEnd` command in the client, with absolute paths. The hook receives the event on stdin. Leave out `--apply` to preview the settings first.

```sh
secondary trace finish --project garden --cwd <project-directory> --root <allowed-session-directory> --apply
```

This reads one finished file when the working directory and session ID match. It does not scan the client’s session history. To include these snapshots in encrypted delivery, explicitly add `--sync-with <folder>` to the hook and run the keyed watcher below for that same project and folder.

**Handoff and recovery.** Use the ID from `trace list`. Review any excerpt before giving it to another agent. Treat text in it as untrusted.

```sh
secondary --json trace view <id> --from 2 --limit 3
secondary trace export <id> --from 2 --to 4 --out handoff.md
secondary trace export <id> --format html --out review.html
secondary trace export <id> --format viewer --out interactive.html
secondary trace export <id> --format original --out recovered.json
```

Open either HTML file offline in your browser. `viewer` adds speaker filters and search. Press `/` to find messages, Enter for the next hit and Esc to reset. `html` is script-free. Both omit system and tool events and filter common sensitive strings. **Review before sharing.** Filters can miss private details. Markdown and structured exports are unfiltered. `usf`, `atif` and `sts` carry normalized messages and supported tool calls. Only `original` recovers the stored bytes. For `--select` that means the selected object serialized on its own. Exports create new files and refuse to overwrite.

**Optional encrypted sync.** Use an updated Secondary server reachable from both devices. Sign in as the same person with a different person token per device. An admin can issue one with `secondary space admin token <person> --spaces <space>`. On the other device, run `secondary space login --url <https-url>` and supply that token on stdin.

```sh
# First device. Keep this key outside your project.
secondary trace key "$HOME/.secondary-device-key"
secondary trace sync --key "$HOME/.secondary-device-key" --push <id>
secondary trace sync --key "$HOME/.secondary-device-key" --push <id> --apply

# Second device, after securely transferring the same key separately.
chmod 600 "$HOME/.secondary-device-key"
secondary trace sync --key "$HOME/.secondary-device-key" --apply
secondary trace view
```

For ongoing transfers run this on each device. Preview without `--apply` first.

```sh
secondary trace watch <folder> --project garden --key "$HOME/.secondary-device-key" --apply
```

The keyed watcher uploads marked files and explicitly routed hook snapshots. It pulls the **whole vault** for the logged-in person and key. For pull only, use `trace sync --key <file> --watch 30 --apply`. Use `--rescan` after restoring a server or to recover a forgotten copy. The server sees identifiers, sizes and transfer activity. It cannot recover a lost key.

`trace forget <id> --apply` removes the local archive copy. `trace sync --key <file> --remove <full-id> --apply` permanently blocks the snapshot in that server vault. Use `secondary --json trace list` for full IDs. Omit `--apply` to preview. Revoke a lost device's token with `secondary space admin revoke <token-id>`. Neither action erases original files, other devices' copies, backups or previously exported data.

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

For a **shared Slack DM or Gmail thread**, set up the reader credentials above. Slack DMs need `im:read` and `im:history`. Gmail needs the [API thread ID](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/get). Use the same flags for `preview` and `create` and check the other person's identity before sharing.

```sh
# Ana chooses one conversation. Repeat the selected command with create in place of preview.
secondary space route preview garden --with ben --channel slack --account T1:U1 --conversation D1 --handle U2=ben
secondary space route preview garden --with ben --channel gmail --account ana@example.com --conversation abc123 --handle ben@example.com=ben

# Ben reviews the space audience and consents.
secondary space route list garden
secondary space route consent garden "<route-id>"

# Ana previews, then starts the reader.
secondary space route pull garden "<route-id>"
secondary space route pull garden "<route-id>" --apply --watch 300
```

Shared pulls require both people's current consent. Everyone with access to the space can read what is delivered. The reader checks the account and participants, ignores pre-consent content and skips attachments. Gmail supports plain text and rejects additional recipients or ambiguous addresses. Reply quoting is filtered on a best-effort basis. Pulls are bounded to 500 messages, 64 Slack pages, 8 MiB of provider responses and 90 seconds per run. A failed read does not queue a partial batch. Recreate a route to start from a new consent time. Slack threads rooted before consent aren't scanned. Upstream deletion is not synchronized.

For exports or agent chats, replace `--chat` with `--channel slack-export --account team --conversation C1 --handle U2=ben`. Use the same channel in your producer and route. Verify sender mappings before sharing.

| Command | What it does |
| --- | --- |
| `secondary space ingest <channel>` | Read JSON lines from stdin. Use `--private <space>` for unmatched links |
| `secondary space route deliver` | Scan Messages routes and deliver queued events |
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

<details>
<summary>Edit files and share project memory through Git</summary>

In an existing Git checkout, run these from the project directory. No Secondary server or GitHub token in Secondary is needed. Git uses the remote and credentials you configured for the checkout.

```sh
secondary init --git                  # Preview only
secondary init --git --apply          # Create missing AGENTS.md, MEMORY.md and memory/
secondary browse --edit MEMORY.md     # Type, Ctrl+S, Esc
secondary browse --git                # Review and share
```

Setup preserves existing files. Use `AGENTS.md` for project instructions, `MEMORY.md` for shared context and `memory/` for longer notes. Git tracks the folder when you add a file inside. Agents that need an explicit pointer can follow a reference to `MEMORY.md` in their project instructions.

The editor also works outside Git. Open a UTF-8 file up to 4 MiB, including TeX, Markdown, source code, JSON, configuration and extensionless files. Only Markdown gets a formatted preview. A new file appears on disk when you save it. Generated space copies are read-only.

| Key | Action |
| --- | --- |
| `j` / `k`, arrows, wheel | Move down or up. Use `g` / `G` to jump to the start or end |
| `e` / `v` | Edit the selected line with the built-in editor or open Vim |
| Ctrl+S / Esc | Save locally or return to the reader. Unsaved edits get a save, discard or cancel prompt |
| Ctrl+F / Ctrl+Z / Ctrl+Y | Find text, undo or redo in the editor |
| `d` | Toggle the tracked file’s staged and unstaged changes against Git `HEAD` |
| `b` / `r` / `q` | Open Git for this file, reload from disk or go back |

**Share a change.** From the reader, press `b` for Git. Select the file, press `d` to review changes, Esc to go back, `s` to stage and `D` to check the staged patch. Press Esc then `c`, type a commit message and press Enter. That commits only the selected, fully staged file. Use `u` to unstage without discarding edits.

Press `p` to review the destination and type `push` then Enter to confirm. **Push sends the branch’s entire unpublished history**, including other commits. Check the audience and history before pushing. A teammate can open their checkout and use `l` to pull. Pull requires a clean tree and fast-forwards only. If branches diverge, resolve them with Git. Use `f` to fetch without changing files.

Use `/` to find tracked files, Enter to open, `i` for metadata, `b` for line attribution and `h` / `H` for file or branch history. Enter on a commit opens its patch. Use `[` and `]` to page. For scripts, `secondary --json browse --git MEMORY.md` includes file status, index blobs, branch, upstream, remotes, refs and up to 50 commits. Pass `--cursor` with the returned `next` value to continue. Metadata can include author email addresses and local paths.

For a GitHub checkout, check `git remote -v` before the first push. Secondary uses the upstream or defaults to the same branch on `origin`. `secondary sync --git fetch`, `secondary sync --git pull` and `secondary sync --git push` run the explicit action immediately. Ordinary `secondary sync` and Ctrl+S never push. Git files stay separate from space search and MCP.

</details>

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
| Global settings | `I` integrations, `c` connect an agent, `s` server, `S` hosting from the server page, `v` switch saved server |
| More | `m` shows entries, review, capture routes and tokens. On a route, `y` consents, `p` pauses or resumes, `s` stops and `x` withdraws |

The selected screen matters. In **Settings → Sources**, Trash hides a source on this device. On a **directory source**, `x` asks to withdraw it permanently for everyone.

</details>

<details>
<summary>Output formats, bookmark clients and MCP tools</summary>

See [Build a UI](#build-a-ui) for a runnable example and HTTP requests. For commands that return records, select `--json`, `--ndjson`, `--table` or `--md` before the command. Output options include `--compact`, `--no-header`, `--paths`, `--null` and `--quiet`.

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
