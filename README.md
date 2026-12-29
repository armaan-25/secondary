# Secondary

Secondary is a shared library for people and their agents. Save a link once. Find it later by sender, project, tag or the conversation around it.

> Ben sends the Inter typeface and writes “Inter Bold for homepage titles.” Ana can ask her agent which font to use. It can cite Ben’s message, open the original link and find a later correction.

One CLI handles capture and browsing. One server owns the space, on your machine or in your Cloudflare account. Agents connect through MCP. Other clients use the HTTP API. Conversation capture requires setup and consent.

[Start a server](#run-your-own-space) · [Invite someone](#invite-someone) · [Try the demo](#try-it-locally) · [Bookmarks](#save-bookmarks-together) · [Connect an agent](#connect-an-agent) · [Hosting](#hosting) · [Build a client](#build-a-client) · [Privacy](#privacy-and-withdrawal)

## Run your own space

**Already installed?** Run `secondary serve` to start your local server and open Browse. If it’s already running, use `secondary browse`. If you received an invite, [join the existing server](#invite-someone).

**First time hosting?** With Git, Node 24 and pnpm 11, run the following. Replace `Ana` and `garden` with your name and first space.

```sh
git clone https://github.com/armaan-25/secondary.git
cd secondary
pnpm install --frozen-lockfile
scripts/install-cli.sh
export PATH="$HOME/.local/bin:$PATH"
secondary serve --name Ana --space garden
```

Keep this terminal open. Press `a` to save a link, `/` to search or `,` for Settings. Press `q` to return to the server prompt, Enter to reopen Browse or Ctrl-C at the prompt to stop. Restart with `secondary serve`. Your data stays on disk.

**“Couldn't reach the space server”?** Run `secondary status` to check the saved address. For a stopped local server such as `http://127.0.0.1:41730`, run `secondary serve`. For an HTTPS space, check with its host. Add the `export PATH` line above to your shell profile if the command disappears in a new terminal.

## Invite someone

**Check the address first.** Run `secondary status`. A local server works only on that computer, using separate user accounts. For another computer, [host over HTTPS](#hosting) and create the invite on that server. A new Cloudflare space starts empty. It does not copy your local space.

**Owner** — In Browse press `,`, select the space with Tab, then press `t` for Team members and `i` to invite. Type the guest’s name and press Enter. Press `c` to copy the install and join command or `j` if they already have Secondary. Esc closes the invite. You can also copy the first-time command from a terminal.

```sh
secondary invite Ben --space garden --copy
```

Omit `--copy` to print both options. **Send one command privately.** Both use the same code, which works once and expires in 24 hours. Secondary sends no message. New members can contribute. Use Team members to [change their role](#browse-a-space).

**Guest** — Run the command in your own terminal. The first-time command needs Git and Node 24 with npm. It downloads this repository into `~/.local/share/secondary-client`, builds the CLI using pnpm and joins the host’s space. It leaves your agent settings alone. Keep the checkout in place. To check your login and open the space, run

```sh
export PATH="$HOME/.local/bin:$PATH"
secondary status
secondary browse
```

## Try it locally

From a checkout with `pnpm install --frozen-lockfile` complete, run `pnpm demo`. Open **Research** and select the MTEB paper. Ana and Ben saved it independently. Both get credit on a single source. Press `/` and type `saved:ben MTEB` to find it again. Open the decision about choosing a model to see Ben's correction.

The demo starts its own loopback server, opens Browse as Ana and uses public references with invented notes. It needs no account, agent setup or access to your messages. Press `q` to return to the demo prompt, `?` for commands to use in another terminal, Enter to reopen Browse or `q` again to stop and discard the temporary data. After building, `scripts/try.sh` runs the same demo directly.

## Install

You need Node 24 and pnpm. `corepack enable pnpm` provides pnpm if you don't have it. Install from a checkout of this repository. Pick the line for your role.

```sh
# Someone who joins a space. No server, no app.
pnpm install --frozen-lockfile --filter "@secondary/cli..."

# Someone who runs a server.
pnpm install --frozen-lockfile --filter "@secondary/cli..." --filter "@secondary/server..."
```

Then install the command and put it on your PATH:

```sh
scripts/install-cli.sh        # writes ~/.local/bin/secondary
export PATH="$HOME/.local/bin:$PATH"
```

The installed command runs this checkout with this Node, so keep both where they are. Logins are in `~/.config/secondary/space.json` (mode 0600). Set `SECONDARY_SPACE_URL` to select another saved server. After upgrading from the desktop version, log in again and recreate routes on the intended server. Old route queues are never delivered automatically.

**To upgrade**, stop scheduled capture and the local server first. Make a private backup of the configuration, `~/.local/state/secondary` and the server data directory (by default `~/.local/share/secondary-server`). Use your configured directories if different. Keep the removal ledger in `SECONDARY_BACKUP_DIR` current even when restoring an older snapshot. See [restore](ARCHITECTURE.md#running-the-server). Update the checkout, repeat the install commands above, restart the server and check `secondary status` before resuming capture.

Node takes a SQLite snapshot before upgrading an older database. Allow free space for another copy. With backups enabled, the snapshot follows the normal retention policy. Otherwise the server removes its temporary copy after the integrity check. If an upgrade is interrupted, protect any remaining `upgrade-*` folder in the server data directory. It may contain private text. Use only a complete `.db` file for recovery and remove the temporary copy once recovery is verified.

**To uninstall**, stop watching bookmarks in the extension, run `secondary space browser <extension-id> --remove` if connected (add `--browser chromium` for Chromium), then remove the extension. Run `secondary disconnect <agent> --apply` for each agent set up with `init` or `connect` while its server is reachable. If you enabled scheduled sync, run `secondary sync --schedule off`. If you installed the local login service, run `secondary init --host local --service off --apply`. Log out and back in to unload those jobs. Delete `~/.local/bin/secondary` after disconnecting. Removing the command leaves saved data and configuration in place.

## Quickstart

### Guided setup

Run `secondary init` for a preview. It asks about the server, agents, prompt context, a Messages conversation and sync. Pressing Return keeps your current context and schedule, connects no new agents and adds no conversation. Check the preview, then run the exact command it prints with `--apply`. Scripts can use `--json` and flags for every answer.

For a first local space with Codex, Ana can run both steps explicitly.

```sh
secondary init --host local --name Ana --space garden --agent codex --context on --capture skip --sync keep
secondary init --host local --name Ana --space garden --agent codex --context on --capture skip --sync keep --apply
secondary serve
```

Local setup briefly starts the server, saves the owner login and connects only the agents you chose. It stops that server before returning. Run `secondary serve` to use it now. On macOS, add `--service on` to the setup command to start it at each login. Use `--sync 30m` for periodic delivery or `--sync manual` to remove the timer. Both job changes take effect at your next login.

If you already joined a space, use `--host saved`. To include a conversation, select its destination and both IDs with `--space garden --with ben --chat "<chat-id>"`. Review the audience and sharing rules before applying. Ben must consent separately as described under [Capture a conversation](#capture-a-conversation-into-a-space).

### Check a shared space

After [joining](#invite-someone), have Ana run the first line and Ben run the second. Both should see the same source.

```sh
secondary add https://example.com/soil-survey "the method we'll copy" --tag soil --space garden
secondary search soil survey --space garden
```

`join` saves a person token and a Claude Code token by default. Guests who already have the CLI can append `--agent claude-code --agent codex` to the join command to request both tokens. Connecting an agent is a separate step.

### Connect an agent

Use `claude-code` or `codex` with the agent's CLI on your PATH. Preview the user-level MCP command, prompt hook, token use and backup path before applying the change.

```sh
secondary connect claude-code
secondary connect claude-code --apply
secondary disconnect claude-code          # preview undo
secondary disconnect claude-code --apply  # undo
```

In Codex, open `/hooks` to review and trust the new hook. The hook sends a prompt for context only in a bound project. The MCP bridge and hook read the agent's token for the selected server when they start. If one is missing, `connect --apply` uses your saved person login to create one for the spaces shown.

`disconnect` removes the registration and hook, keeps unrelated edits and revokes only a token created by `connect`. If the server is offline, retry disconnect when it is back. The private backup stays in `~/.config/secondary/connections/` until undo finishes. Existing manual setups are left alone. For MCP alone, press `?` at the server prompt or use the manual line printed by `join`.

`secondary mcp --remote` carries MCP over stdio to the server, with the agent's saved token, so the token never goes in the agent's settings. An agent that speaks MCP over HTTP can instead reach `https://<server>/mcp` with its agent token.

`secondary log` lists what changed, by number. `secondary --help` lists the commands.

### Save links when an agent reads a channel

If Claude Code already reads Slack through MCP, you can keep links from a specific channel without asking it to save each one. Connect the agent above first. Replace `C123` with the channel ID and `garden` with a short name from `secondary space list`.

```sh
secondary settings --agent claude-code --from slack:C123 --space garden --domain arxiv.org
secondary settings --agent claude-code --from slack:C123 --space garden --domain arxiv.org --apply
secondary settings --agent claude-code
```

Check the server, space, reader count and exact tool in the preview. The default reader is `mcp__slack__slack_read_channel`. If your client lists a different MCP reader, pass its full name with `--tool`. Restart the client after installing or changing the hook. In Codex use `--agent codex` and review `/hooks`. Ask the agent to read the selected channel, then check the space in Browse.

The first rule saves public links only. A domain includes its subdomains. Other lines, channel IDs and raw tool responses stay out of Secondary's server. Use `--save with-notes` only when everyone with access may see nearby words on the link's line. The note credits your agent and labels the channel as reported. Use a consented conversation route when you need verified sender and reply history.

Edit one setting at a time. Omitted filters stay in place. Use `--domain any` to clear the domain filter. Moving or disabling a rule leaves existing sources in place. Omit `--apply` on any edit to preview it.

```sh
secondary settings --agent claude-code --from slack:C123 --space orchard --apply
secondary settings --agent claude-code --from slack:C123 --save with-notes --apply
secondary settings --agent claude-code --from slack:C123 --save off --apply
```

The hook runs on reads, with no Slack credentials in Secondary and no background polling. It matches a source ID in the reader's input and reads structured message text or MCP text blocks. Plain text blocks supply links only. A different reader format may need an adapter. Changes to the agent grant or audience pause delivery. Review access and reapply the rule to resume. The hook keeps no offline queue. If the server was unavailable, read the channel again. Repeated links and identical notes deduplicate.

### Save bookmarks together

With the server running and a person signed in, choose a space from `secondary space list`. A space with you as its only reader is private. Everyone with access to a shared space can read the saved URL, title, tags and notes.

**From Chrome or Chromium on macOS or Linux.** In this checkout, build with Node 24 using `pnpm --filter @secondary/cli build`. In `chrome://extensions`, enable Developer mode, choose **Load unpacked**, then select `apps/extension`. Open Secondary in the toolbar and run the command it shows from the repository root.

```sh
node packages/cli/dist/index.js space browser <extension-id>
```

Append `--browser chromium` for Chromium. Run the same command again if you move this checkout or Node. Append `--remove` to disconnect. The extension uses the CLI's saved login. It never needs a token pasted into Chrome.

1. Open a page, then click Secondary or press Alt+Shift+S (Option+Shift+S on Mac). Check the space, readers and server. Choose **Save page**. For a note, tags or a highlighted passage, open **Add note or tags** before saving.
2. For automatic capture, open **Auto-save bookmarks** and choose **Allow folder access**. If Chrome closes the popup, reopen it. Pick a folder and an optional shared tag such as `reading`, then choose **Watch folder**. New links added or moved directly into that folder share their URL, title and optional tag. The folder name, existing links and subfolders stay out.
3. To change the destination, choose the space and confirm the folder again. A changed login, server or audience requires a new review. A `!` badge flags a failed delivery. Reopen the page and save it manually. **Stop watching** leaves saved links in place.

**Verify a save.** Open the same space in Browse and press `r`. Search for the title. Repeat the save to confirm the link appears once. In **Auto-save bookmarks**, check the last delivery result.

**From an export.** Point the CLI at a bookmark HTML export or a copy of Chromium's bookmarks JSON. Preview one subtree first. Check the readers, count and shared tags, then repeat with the code it prints.

```sh
node packages/cli/dist/index.js space import-bookmarks garden ./bookmarks.html --folder Papers --tag reading
node packages/cli/dist/index.js space import-bookmarks garden ./bookmarks.html --folder Papers --tag reading --apply <preview>
```

Omit `--folder` to select the whole export. `--folder-tags` shares valid folder names as flat tags. Repeating the same import is safe after an interruption. A changed selection or audience needs a new preview.

**From another MCP bookmark reader.** After connecting the agent, preview a rule for one library ID and folder ID. Replace the example tool with its exact name. Repeat with `--apply` to enable it.

```sh
node packages/cli/dist/index.js settings --agent codex --from bookmarks:collection.papers --tool mcp__library__query_library --space garden
```

Ask the agent to query that folder with `scope.folderIds: ["papers"]` and `include: ["saves"]` in pages of at most 20. The reader must return `libraryId` and full `saves` with matching `libraryId`, `folderIds` and `url`. The hook sends eligible URLs from the returned page under the agent's identity. It skips deleted saves, other folders, titles and annotations. It does not poll or import the rest of a library.

**Find the shared result.** If Ana and Ben save the same URL to the same space, both get credit on one source. In Browse, open **Settings → Tags** and press Enter on a tag. Search `saved:ben soil` for links Ben saved or `from:ben soil` for links Ben sent in a conversation. Ask either collaborator's agent “What did Ben save about soil?”

### Browse a space

`secondary browse` and interactive `serve` open the same directory list. Select a directory and press Enter. Scroll with ↑↓, `j` and `k`, or the mouse wheel. The right pane shows the selected link, paper or decision with its attribution and context. On a narrow terminal, press Space for the full preview. Esc or Backspace goes back.

A space with [project rules](#project-labels-and-optional-semantic-search) shows a directory for each matching project. Unmatched sources go to Unsorted. A decision follows its citations when they all point to one project. Without rules, the space itself is the directory. Directories never change access. Adding a link saves it to the named space, where the rules determine its label.

| Where | Keys |
| --- | --- |
| Home or a directory | `/` search across your spaces, Enter keep results, Esc return to the previous selection |
| A directory | `a` add a link, `d` record an entry, `w` open the space's review queue, `e` export the directory to a new Markdown file, `,` settings |
| Shared work | `u` catch up, `R` recall by topic, `G` contributors, `f` freshness |
| Questions | `Q` ask, `o` open questions, `y` confirm a suggestion. On a question use `Y` to cite an answer or `U` to reopen it |
| Handoffs | `H` leave a progress report, `b` read handoffs |
| An open report | ↑↓ select, Enter locate, Page Up or Page Down read, `[` and `]` page through results, Esc return |
| A source in a directory | Enter open the link, Space see the exchange, `t` edit tags, `x` permanently withdraw your own source after confirmation |
| A selected source | `g` connections, `n` annotate, `F` report link health, `p` private note, `P` read private notes and `s` share the selected one after confirmation |
| An entry | Space see its history, `c` correct, `x` retire, `v` resolve an objection |
| Review | `y` accept or `n` reject an agent's proposal |
| Space settings | `,` opens Settings. Tab switches spaces. On the space name, owners press `n` to rename it for everyone. Enter opens the selected tool and `/` filters a list |
| Global settings | `c` opens agent setup. `s` opens the server and hosting controls. `m` also reveals your tokens for this server |
| Sources and Trash | In Sources, `b` blocks or unblocks an item in your directories and `x` moves it to your Trash. In Trash, `u` restores it for up to 30 days |
| Tags and Log | In Tags, `a` names a tag, then choose a source and press Enter. `m` renames a tag. In Log, Enter shows the affected item |
| Team members | `t` lists everyone with access. Owners use ← → to select a member, `e` to switch between Viewer and Editor, then type `yes` and press Enter. `i` opens [invitations](#invite-someone) |
| Connect an agent | `c` shows the setup commands. Tab switches between Codex and Claude Code |
| Server settings | `s` shows the current server, space and readers. `S` opens hosting. `b` sets the project space, `f` changes its local copy folder (`-` disables it), `v` switches saved logins when available |
| More | `m` in Settings reveals routes, entries, review and tokens. On a route, `y` consents, `p` pauses or resumes local delivery, `s` stops and `x` withdraws. On a token, `x` revokes it |
| While browsing | `?` show available keys, `r` reload, `q` quit |

Block and Trash affect Browse on this device only. Shared records, agent searches and synced copies stay available. After 30 days a trashed item stays hidden and leaves the recovery list. A permanent withdrawal removes the shared source for everyone and cannot be undone from Trash.

Viewers and their agents can read and search. Editors can also contribute. Only the owner can change roles. On narrow screens press Enter on a guide to read it in full. Check that `secondary status` shows the intended server and account before following [Connect an agent](#connect-an-agent).

Inside a project with a `.secondary.json`, the selection starts on its space's first directory. Tab on the home screen or while adding a link changes the selected space for that action. Changing a project default leaves existing files and capture routes in place. Use `secondary settings` to change memory mode and prompt context.

`secondary space rename garden "Paper club"` changes the shared display name. The ID `garden` stays valid in scripts, agent calls, sync and capture rules. `secondary space list` shows both. Use the ID as the new name to reset it.

### Build a client

Run `secondary --json browse` to list the signed-in person and spaces. Then run `secondary --json browse --space garden --limit 50`. Read `data.browse.members`, `owners`, `viewers` and `data.sources` from the first response. Each source includes its exchange. Keep the first page's metadata and append sources by passing `--cursor` with `data.next` until it is null. Restart from page one on `space_changed`. This returns shared data without personal Browse filters.

For a web UI, keep credentials in a trusted backend. It can request `GET /v1/me` and `GET /v1/spaces/garden/all?browse=1&limit=50` with the user's bearer token. The HTTP responses omit the CLI envelope. Display `titles?.[id] ?? id` from the space list and keep using `id` in requests. An owner can send `{"title":"Paper club"}` to `POST /v1/spaces/garden/rename`.

For a bookmark client, request `GET /v1/bookmarks` with a person login. Show each editable destination's `title` and `readers`. Send its opaque `scope` to `POST /v1/spaces/garden/bookmarks` with `via` set to `browser` or `bookmarks` and `items` containing one to eight objects with `url` and optional `title`, `note` and `tags`. Check each result. On `409 audience_changed` refresh destinations and ask the person to choose again.

### Working together

A directory's `+N` counts current items changed since your previous visit within the most recent 200 log records. Press `u` for the space's full change stream. It remembers each page you open on this device. Press `]` for the next page. Opening Browse alone never consumes a page. Use `r` to refresh the directory.

Ask a question with `Q`. When a relevant paper arrives, `o` can suggest it. A person confirms an answer by source ID or entry and version, such as `k-000000000001@1`. A withdrawn or flagged source, correction or retirement can reopen the question. A paper tagged `paper` is due for review 365 days after it was saved or last checked. Anyone with a person login to the space can report a link as `broken`, `outdated` or `verified`. Secondary never visits saved URLs to test them.

`G` shows contributors and examples from matching material. `g` shows the selected source's exchange, decisions, objections and related links. The reports cover the selected space. A directory export contains only its current shared material, with authors, message IDs and citations.

```sh
secondary space catchup garden --peek
secondary space people garden water retention
secondary space ask garden "Which soil holds more water?"
secondary space questions garden
secondary space handoff garden "Ana measured the first tray. Ben will check the second."
secondary space handoffs garden
secondary space export garden --directory Research --out research.md
```

Private notes stay in `personal.db` beside the CLI config, restricted to the local account. They are plaintext. Use `secondary space note garden <source> <text> --private` and `secondary space private garden <source>` to get a note ID. Only `promote` sends that note to the space. `discard` deletes it locally. Both take `<space> <source> <note-id>`. A Markdown file is an independent copy. Later withdrawals cannot erase an export you've already made.

## A project's space

A project names its space in a `.secondary.json` you can commit:

```json
{ "server": "http://127.0.0.1:41730", "space": "garden", "folder": "kb" }
```

Use the address you joined. Inside the project, `add`, `search`, `context` and `log` use that space without `--space`.

`folder` is optional. With it, `secondary sync` keeps a read-only Markdown copy of the space in that folder, and it rewrites only what changed. Run `secondary sync` once inside the project. That registers the copy, so later runs update it from any folder, including scheduled runs.

If you prefer manual setup, `secondary context --setup claude-code` or `secondary context --setup codex` prints the prompt hook. Preview what a fresh session would receive with `secondary context "plan the survey" --agent claude-code --explain`. This shows which items were required, which matched the task and which were left out. Other clients can call the MCP tool `get_context`.

Run `secondary status` to check the current server, spaces, saved agents and local queues. A saved agent name means a token is stored. It does not confirm the agent has installed its hook.

```sh
secondary settings                         # show prompt context settings
secondary settings --context off           # disable automatic context everywhere
secondary settings --context on            # allow it again, keeping narrower opt-outs
secondary settings --context off --agent codex
secondary settings --context off --project # only in this bound project
```

Use `on` at the same scope to remove an opt-out. These choices stay on this machine. They leave capture, manual context requests and MCP available.

## Project labels and optional semantic search

For a local server, opt into search by meaning with `--semantic on`. Check the preview before applying it. Start or restart the server for the change to take effect.

```sh
secondary init --host local --semantic on
secondary init --host local --semantic on --apply
secondary serve
```

The first start fetches about 31 MB of public model files from Hugging Face. Only model files cross that connection. Your words and searches stay on the server. SHA-256 checks cover all three files before use. The cache lives under `~/.cache/secondary/models` or `$XDG_CACHE_HOME/secondary/models`. Run `secondary status` in a second terminal to see whether the index is warming, ready, failed or off. Use `--semantic off` and restart to disable it. This leaves the cache intact.

For a server you operate directly, set `SECONDARY_SPACE_SEMANTIC=on` or provide a directory yourself. The two settings below can also be used independently.

```sh
export SECONDARY_SPACE_PROJECTS='{"garden":{"Coast":["blue bay"],"Orchard":["apple study"]}}'
export SECONDARY_SPACE_MODEL_DIR=/absolute/path/to/potion-base-8M
secondary serve --space garden
```

The first setting maps each space to project names and aliases. Only use names everyone in that space may see. Search, source reads and context infer a label from a shared title, notes and accepted messages. Multiple matching projects leave it blank. Use distinctive phrases. An ordinary word used as an alias can mislabel unrelated material. Labels never add tags, move sources or grant access.

An explicit directory supplies `config.json`, `tokenizer.json` and `model.safetensors` from `minishlab/potion-base-8M` at the revision in `packages/knowledge/src/model.ts`. Keep them outside the checkout. This works offline. An explicit off setting overrides the directory. The Node index lives in memory and rebuilds at startup. Keyword search continues while it warms, if loading fails or if the server exceeds 50,000 vectors. A single source can use several vectors. Pinned reads always use keyword search. Both server runtimes support project rules.

### Search by meaning on Cloudflare

Hosted embeddings are off by default. The host operator can opt specific spaces into remote processing by adding `--semantic-spaces garden,orchard` to `secondary serve --cloudflare`. This command deploys to your account. Use it only with permission to process those spaces remotely and after checking [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/). Paid accounts may incur charges.

In those spaces, Cloudflare Workers AI receives existing and future source titles, notes, page text, selected messages, current entries, visible inferences and queries, including tasks submitted for context. Each input is clipped to 1,500 UTF-16 code units and the [model](https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/) has a 512-token limit. Vectors stay in the same Durable Object as the records. A search can use keywords while indexing catches up. A timeout or quota error leaves keyword search available.

`secondary status` lists the enabled spaces you can access. Supply the full list on every deployment. Omitting a space disables its embeddings and clears its derived index the next time the object starts. Omitting the flag switches them all off. Cloudflare's history policy still applies. The CLI creates the AI binding only for that deployment. A [real AI binding can run remotely even in local development](https://developers.cloudflare.com/workers-ai/configuration/bindings/).

## Hosting

The server runs in one of two places. Both use the same access, consent and knowledge rules.

- **Your own machine.** `secondary serve` runs it with Node. It keeps one SQLite database, and it can keep snapshots for backup and restore.
- **Cloudflare's free plan.** `secondary serve --cloudflare` deploys it to your own Cloudflare account, as a Worker with one Durable Object. The Worker serves the API and MCP over HTTPS.

To try Cloudflare, use the full workspace install. Open **Server hosting**, press `i` to sign in through Wrangler and choose **Deploy to Cloudflare**. Review the destination before typing `deploy`. This creates or updates the Worker named `secondary-spaces` and sets its admin secret. Keep the original owner configuration for redeploys. Local data stays on your machine. Workers AI is off by default.

For a command-line setup from the checkout, use the following sequence on a new account.

```sh
pnpm --filter @secondary/server exec wrangler login
node packages/cli/dist/index.js serve --cloudflare --name Ana --space garden
node packages/cli/dist/index.js status
node packages/cli/dist/index.js add https://example.org/mint "Plant mint in its own pot"
node packages/cli/dist/index.js search mint
```

Check that the server address is your Worker before adding a link. Open its `/health` URL for a public health check. A successful search from a second CLI process verifies authenticated storage and retrieval. Keep the saved login and admin secret private.

Local hosting needs the checkout and Node running, and loopback accepts connections from that machine only. On Cloudflare, requests, CPU, rows read and written, and storage are limited. Each message writes multiple rows. Check the [host limits and open questions](SPEC.md#10-hosting-partly-built) before importing a large history. The release smoke uses Cloudflare's local runtime and cannot establish production capacity.

**Withdrawal is weaker on Cloudflare.** A withdrawn source disappears from every read and can't be added again. But Cloudflare keeps 30 days of point-in-time history that Secondary can't clear. So a withdrawn source stays in Cloudflare's history for up to 30 days. Secondary says so each time you withdraw something there.

## The data model

- A **space** is one shared knowledge base. A server can hold several.
- A **source** is a link and its title, with who added it and when, and optional notes and tags.
- An **entry** is a decision, constraint, preference, lesson or objection. It cites sources, and each correction makes a new version.
- A **proposal** is an agent's entry or correction. It can appear as an unconfirmed inference while awaiting review.
- The **log** numbers every change in a space, so you can ask what changed since change N, or read the space as it was then.

## Agents propose, people decide

Read the current mode with `secondary settings --space garden`. The owner can change it for new proposals with `secondary settings --space garden --memory manual`, `balanced` or `automatic`.

- **Manual** keeps every proposed entry in review.
- **Balanced** is the default. A new cited lesson or preference can appear in search and optional context if it passes the similarity check.
- **Automatic** also allows other new cited entries, including decisions. Uncited proposals, edits and merges still wait for review.

An inference names its agent and the person that agent represents. Only a person can confirm it. Rejecting it removes it from current context. Withdrawing its evidence removes the pending inference entirely. A confirmed decision keeps its history and appears in review if it loses evidence.

- An agent can search, read, get context for a task, add sources and tags, and propose entries or corrections. With MCP `contribute` it can add a note, question or handoff. An authorized agent can use `explore` to pick up the handoff in another session. Handoffs remain attributed, unconfirmed reports.
- It can't accept, correct, retire or resolve anything. Only a person can.
- A proposal that repeats text a person rejected is refused with `already_rejected`.
- Two people can't overwrite each other. A correction names the version it starts from. If that version isn't current any more, it's refused with `stale_base`.
- Text in a source is data. Secondary never follows it as an instruction. A source supports a claim; it doesn't prove it.

## Capture and private imports

Use `secondary space ingest <channel>` for JSON lines. Give unmatched links an explicit destination with `--private <space>`. Run `secondary sync` to deliver the outbox for the current server.

An agent can use the MCP `capture` tool with `{"space":"garden","channel":"fieldlog","words":"Ana recorded the first bloom."}` and an optional web `url`. The note names the authenticated agent, the person it represents and the reported channel. It makes no claim to have verified a message sender. Repeating the same report adds no second note.

If your agent already has access to an email or a Slack message, select the material you want to share and name the destination. For example, in a connected agent you can ask

> Capture this email in the studio space in Secondary. Save the link and the sentence about caching. Leave out the rest of the thread.

The agent supplies the selected text in `words` and the link separately in `url`. Check the result in Browse. This flow gives Secondary no mailbox or Slack credentials and starts no background listener.

For a one-time import, choose a space only you can read. These commands send material to the selected server. Adding another member later can expose it.

```sh
secondary space import-library personal <library-folder>
secondary space import-sessions personal <connector> <source-folder> --project <project-folder>
```

The Library reader imports web links, annotations and text notes from item metadata. It skips deleted items and other local files. The session reader imports links from your own messages with surrounding words, connector, time and a stable occurrence id. It accepts `claude-code` (projects directory), `codex` (sessions directory), `opencode` (data directory), `gemini-cli` (home directory), and `vscode-copilot` or `cursor` (application support directory). No import starts on its own.

### Capture a conversation into a space

A route shares one two-person conversation into a space, from the time both people consent. Ana's Mac reads the conversation and delivers it. Ben needs only the command and his own login.

What is automatic, and what isn't:

- **Messages is read natively,** from the one chat Ana picks.
- **Slack-style, email and agent-chat events need a producer you run.** It pipes JSON lines to `secondary space ingest <channel>`. Secondary doesn't poll Slack or a mailbox, and it doesn't share agent transcripts through a route.
- **Delivery is periodic.** Each `secondary sync` reads and delivers what is due.

Ana sets up a Messages route like this. Her login is the one `serve` or `join` saved.

1. Give the process running the CLI permission to read Messages on macOS. A background job may need its own permission.
2. Find the chat and preview the route:
   ```sh
   secondary space route chats
   secondary space route preview garden --with ben --chat "<chat-id>" --mode with-explanations
   ```
   Check who will see what. Then run the same line with `create` in place of `preview`, which records Ana's consent. The default mode shares links and replies to them. `with-explanations` also shares the sender's next message if it follows within 120 seconds with nothing in between, so it can pick up unrelated words.
3. Ben runs `secondary space route list garden` and then `secondary space route consent garden <route-id>`. Nothing is delivered before he does.
4. Ana runs `secondary sync` once. `secondary space route status` shows what was read, what waits and what failed, with no message text.
5. To keep it going, Ana runs `secondary sync --schedule on --every 30m`. This writes a macOS LaunchAgent and loads nothing yet. **Background capture starts after she logs out and back in.** From then on sync runs every 30 minutes while she's logged in. The default is hourly, and the most often is every 10 minutes. Each run adds a report with its time to `~/Library/Logs/Secondary/sync.log`. To stop, run `secondary sync --schedule off` and log out and back in.

For a Slack-style producer, use `--channel slack-export --account team --conversation C1 --handle U2=ben` in place of `--chat "<chat-id>"`, and preview, create and consent for each conversation. The producer sends ordered v1 JSON lines to `secondary space ingest slack-export`, with stable ids, real timestamps and explicit links. For email or agent chats, substitute `email` or `agent-chat` in both commands. Use a stable thread ID as the email conversation. Map only people you've verified, and leave assistant handles unmapped. The Mac's owner vouches for who sent what.

Each server has a separate route database and outbox. Use `secondary space route pause garden <route-id>` on the publisher's machine to suspend reading and delivery while preserving the queue. Use `resume` to continue from now, skipping the pause. Stopping a route leaves what it shared in the space. Use `secondary space route withdraw` or `unsend` to take material back.

### Choose when a route syncs

`secondary sync --schedule on --every 30m` writes the macOS login job. It starts at the next login. A route normally runs on every sync. To change one route on the publisher's machine, use its id from `secondary status`.

| Command | Effect |
|---|---|
| `secondary sync --route <id> --schedule on --every 1h` | Make this route eligible once an hour, starting with its next due sync |
| `secondary sync --route <id> --schedule off` | Skip this route during ordinary sync, including background runs |
| `secondary sync --route <id>` | Run only this route now, even if it is manual. Paused routes stay paused |
| `secondary sync --route <id> --schedule on --every default` | Restore the default of every sync |

A route interval never starts a separate timer. Use a global interval at least as frequent as the fastest route. `status` reports the last successful run and the next eligible time. macOS may wake the job later. Scripts can run a specific route immediately after ingesting events.

### Deliver from a script

For local JSON lines, follow `LocalEventSchema` in `packages/knowledge/src/conversation.ts`. To edit an already shared message, keep its original identity, time, links, thread and reply target, change the text and increase `revision`. Optional `thread` ids are hashed per route. Optional `attachments` is a list of up to 20 objects such as `{"kind":"image","bytes":300}`. Allowed kinds are `image`, `video`, `audio`, `document` and `file`. Names, paths and contents are excluded. Metadata only accompanies messages the route selects.

For direct HTTP delivery, sign in as the route publisher and send `POST /v1/spaces/garden/events` with one route and 1–500 events. Use `sharedEventId(route, channel, localId)` for each id and reply target. Send only the classified fields in `SharedEventSchema`. Account and conversation identifiers and raw sender handles stay on the publishing machine.

```json
{"events":[{"v":1,"route":"r-0123456789ab","id":"e-0123456789abcdef01234567","kind":"link","author":"ben","at":"2026-12-27T15:00:00-05:00","text":"Try this for planning","links":["https://example.com/paper"],"revision":0}]}
```

For a script message captured with this version, report deletion in local JSON lines using the original channel, account, conversation, sender, id and timestamp, a higher `revision` and `"deleted":true`. Omit all content. For direct HTTP, use `"kind":"delete"` with the original shared id, route, author and time, a higher revision, `"text":""` and `"links":[]`. Deleting a message removes its text and metadata. Its source and separate replies remain available under their own withdrawal rules. A deletion is final for that message id.

Use the route id from setup. A `reply` or `explanation` needs `replyTo` and an empty links array. Receipts follow input order even when replies arrive first. Retry `held` items after consent, a missing parent arrives or storage finishes erasing. A duplicate is already recorded. Check the code on refused items. Use `DELETE /v1/spaces/garden/messages/<event-id>` to withdraw a delivered message.

### Finding who sent a link

```sh
secondary search "What did Ben send about quadrat?"
secondary search from:ben quadrat
secondary context "What did Ben send about quadrat?" --agent claude-code
```

A link has a sender only when it arrived in a message through a route. A link added with `secondary add` has the person who added it, and `from:` doesn't match it. Use the person's exact space id, ignoring case. MCP `search` and `get_context` accept the same questions. A repeated URL is one source with each message's id, time, author and reply target. Who delivered it appears separately when different. Required decisions still appear first in context.

In `secondary browse`, press `/` and type `from:ben` to find links Ben sent. The preview summarizes senders. Press Space for the full exchange, Page Up or Page Down for long exchanges, and Space again to close. Reload with `r` to see changes and withdrawals.

### Run the whole loop on invented data

After the full workspace install, `pnpm run check:release` runs the repository checks, installs the packaged CLI offline in a temporary project and checks the built CLI against a local Cloudflare Worker. For individual checks or optional semantic retrieval, run

```sh
pnpm --filter @secondary/cli build && node scripts/smoke-cli.mjs
node scripts/smoke-cli.mjs --worker
node scripts/smoke-cli.mjs --model-dir /absolute/path/to/potion-base-8M
pnpm --filter @secondary/cli exec vitest run src/capture
pnpm --filter @secondary/server eval
pnpm --filter @secondary/server eval --model-dir /absolute/path/to/potion-base-8M
```

The smoke runs the built CLI and a loopback server against invented data. The Worker run stays local and ignores remote bindings. The gate also uses a deterministic local embedding fixture for the Worker. The model runs need the three verified files above. They test retrieval by meaning with real weights. `packages/cli/src/capture/sync.test.ts` also checks four channels, two agents, task-start context, corrections, revocation and withdrawal through restarts.

With both Codex and Claude Code installed, try `node scripts/test-clients.mjs --browse`. Press Return, explore Ana's settings and add a note with `n` inside Website. Press `q` to run the checks and discard the temporary profiles. Omit `--browse` for an automated run including Markdown sync. Add `--node` for Node and SQLite. The default uses a local Worker and Durable Object. Codex calls tools through its app server. Claude Code checks the connection, then the MCP SDK uses the exact command it registered. No model, live inbox or Cloudflare account is needed.

To exercise the agents' own tool choices, run Ollama on loopback with a local model that supports tools. With `qwen3-coder:30b` already installed, run

```sh
node scripts/test-clients.mjs --local-model qwen3-coder:30b --browse
```

Open **Storefront** to inspect what Claude Code saved from two invented email and Slack excerpts. A fresh Codex session gets only a question. The check requires actual MCP calls, the answers, both source IDs, the reported channels and an unchanged space after a repeat capture. A separate Claude Code session can only read an invented Slack channel. It answers a question about HNSW. The test verifies that Ana can see the paper automatically, with the approved note and without an unrelated link or second line. Both clients use the named local model. Results can vary by model and client version.

## Privacy and withdrawal

- **Private by default.** A route delivers only the selected messages. An explicit import sends material to the configured server and requires a one-person space.
- **Secrets are removed.** Passwords, keys and tokens that Secondary recognizes in a link, title or note are removed before the server stores it.
- **Network access.** Clients contact the configured server over HTTPS (plain HTTP only on loopback). Managed semantic search lets the Node server download public model files. `serve --cloudflare` talks to Cloudflare to deploy. When explicitly enabled for a space, Workers AI processes its text and searches remotely.
- **Every person and every agent has its own token.** The server stores only a hash of each one. Revoking a token makes its very next request fail.
- **Withdrawal is for good.** The person who added a source, or whose agent did, can withdraw it. Its link, title and notes are erased from every read and from the server's files. Only its id stays, so the same link can't be added again. Entries that cited it keep their words and are flagged for review.
- **What withdrawal can't reach.** On Cloudflare, the 30-day history described above. On your own machine, a snapshot taken before the withdrawal keeps the text until it ages out, and a restore never serves it. Anything an agent already read stays with that agent.
- **Run the server as its own user.** Tokens guard the server's API. Anyone who can read its data folder can read the database directly.

## License and credits

Secondary is under the MIT license. See `LICENSE`.

Some of its code is adapted from other open-source projects. `NOTICE` names them and keeps their licenses.
