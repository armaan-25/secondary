# Secondary

Secondary is open-source infrastructure for owning, maintaining and sharing the context your AI agents work from. It captures what people already share where they talk, keeps it with its sender, time and explanation, and gives it to every agent they connect. It's headless and terminal-first. It runs on your machine, on a Node server your group owns, or on Cloudflare's free tier. There is no Secondary account and no server of ours.

This file says what the release is and when it's done. `ARCHITECTURE.md` describes the code as it is today. Every requirement carries a status.
- **Built** means the code exists and the gate tests it.
- **Partly built** says which part exists.
- **Planned** names the stage that builds it.

A requirement counts as working only when its tests and the release acceptance test pass against the real implementation. A passing mock doesn't count.

## The release

### What using it feels like

1. Install Secondary.
2. Connect the agents you already use.
3. Create or join a space.
4. Pick what to capture, and from where.
5. Keep working.
6. The space stays current on its own.
7. Your agents find what they need when they need it.

Day to day, nobody should have to maintain it.

### The central demo

Ana and Ben trade papers, repositories and explanations in a Messages chat. Ben sends a paper on hierarchical reinforcement learning, then a message on why it matters to their project. Ana replies with a related repository.

Weeks later, Ana asks her agent "What was that paper Ben sent about hierarchical reinforcement learning, and why did he think it mattered?" The agent finds the paper, Ben's explanation and Ana's reply, with who sent each and when, and cites them. Ben's agent can answer the same question. Neither of them filed anything.

Secondary must:
- capture the link from the chosen conversation without anyone filing it;
- keep the sender, the time, the explanation and the replies;
- associate it with the right project;
- treat repeated links as one source while keeping each time it was sent;
- find it by topic, by sender and by meaning;
- give it to both people's agents and nobody else;
- keep later corrections and withdrawals;
- let an agent cite the exact material.

Tests use invented people and fixtures. No test reads, uploads or publishes a real conversation.

### No Mac app

The release consists of the CLI and space server.
- The CLI can import personal links from Messages, Slack and Gmail, share consented conversations and import agent sessions on request.
- The private Library becomes a private space, a space with one member on a server you control. An existing Library is imported read-only.
- Browsing is `secondary browse`. Other interfaces can use [CLI JSON or HTTP](README.md#build-a-ui) with the signed-in person's existing space permissions.

## How it's built

### Durable records and replaceable intelligence

Secondary keeps two layers apart, so it gets better as models do.

**Durable.** Kept exactly, until a person withdraws it:
- the original source material, with its identity, revisions and provenance;
- conversation relationships, meaning who sent what, when and in reply to what;
- people, agents, tokens and consent;
- people's decisions and corrections, with their history;
- withdrawals, and the change log.

**Replaceable.** Rebuilt from the durable layer at any time:
- embeddings and semantic retrieval;
- tags, project labels and other classification;
- facts, summaries and consolidation;
- ranking and context assembly.

Secondary runs no generative model. Node can turn text into vectors with a small local embedding model. The Worker can use Workers AI for a list of explicitly selected spaces. Agents can already supply attributed reports and source-backed proposals through MCP. Server rules infer project labels on read. Agent-generated summaries and tracking the exact revision of every input remain targets.

Rebuilding never overrides a person's correction, revives a rejected claim or restores withdrawn material.

### What runs where

| Process | Runs | Does |
|---|---|---|
| `secondary` | your terminal, one short process per command | setup, sharing, search, browse |
| `secondary mcp` | one per agent session | gives the agent its tools over stdio |
| `secondary context --hook` | once per prompt, with a 10-second limit | task-start context for agents with hooks |
| `secondary sync` | on demand or via a macOS launchd job | reads chosen sources, applies your rules, delivers |
| the space server | Node, or one Worker with Durable Objects | the only writer of its spaces |

A private space lives on a server you control, by default a local one on 127.0.0.1. A shared space lives on a server your group owns.

| Place | Holds |
|---|---|
| `~/.config/secondary/` | servers, tokens (mode 0600), settings, and a record of every change made to an agent's configuration, with backups |
| `~/.local/state/secondary/<server>/capture.db` | capture rules, per-source cursors and the outbox. Message text is erased once delivered |
| the server's SQLite database | events, sources, entries, the change log and search indexes |
| Node server memory | optional vectors, rebuilt from the SQLite records |
| `kb/` in a project | a read-only Markdown copy for agents that only read files |
| `~/.cache/secondary/models/` | the embedding model, checked by SHA-256 |

How a message becomes context:
1. A chosen source changes.
2. The capture job classifies it on your machine. Text your rules don't share never leaves it.
3. The outbox sends events with stable ids and revisions.
4. The server applies accepted events and change-log rows in one transaction per batch.
5. Keyword indexing runs in that transaction. When enabled, Node embeds committed records locally and the Worker schedules per-space batches on Workers AI. Both runtimes apply project rules on read.
6. Search, MCP and the hook check membership, withdrawal and space on the server. A local `kb/` copy needs another sync to reflect changes.

## Commands

```
Set up   init  connect  disconnect  status  settings  serve
Share    invite  join
Use      add  search  browse  sync  trace
Agents   mcp
```

| Command | Does | Status |
|---|---|---|
| `init` | preview local or saved hosting, agents, prompt context, Messages capture and sync, then use `--apply` | Built for these choices, plus local `--semantic on\|off` |
| `connect <agent>`, `disconnect <agent>` | preview setup or undo for Claude Code and Codex, then use `--apply` to update MCP and the prompt hook | Built. Tested with simulated clients |
| `status` | saved servers and agents, current login health, spaces, last read and delivery, pending and failed counts, semantic index state | Shows last success, interval and next eligibility. Actual wake time depends on the scheduler |
| `settings` | change automatic context, set a space's memory mode or edit agent autosave rules | Built for selected MCP reads. Other setup choices remain |
| `serve [--cloudflare]` | run a server here, or deploy one to your Cloudflare account with optional per-space Workers AI | Built |
| `invite <name>`, `join <invite>` | a one-time invite, then joining with one command | Built |
| `add <url> [note]` | add a source by hand | Built |
| `search <words>` | sources, entries and their history. Accepts `from:ben` and "what did Ben send about X" | Built |
| `browse` | the terminal viewer, or paginated space data for clients with `--json` | Built |
| `sync` | run capture and refresh folder copies now | Partly built |
| `trace` | archive, search, resume, review and sync private sessions | Built for selected files, marked exports and SessionEnd events |
| `mcp` | the stdio bridge from an agent to a space server | Built, as `mcp --remote` |

Scripts can also use `context` (including `--hook`), `log`, `space` and `space admin`. `space` is the scripting form of browse's judgments, such as decide, correct, accept, reject and withdraw.

Owners can rename a space for everyone in Settings or with `space rename`. The short name used by scripts, agents and access grants is permanent. Clients can display a shared title beside it.

`space catchup` pages through changes per person, server and space on this device. `related` connects a source to its exchange and current conclusions. `recall` and `people` report matching material and contributors. `questions` offers possible answers to `ask`, and `handoffs` lists progress from people and agents. A handoff conveys context without creating a decision. `freshness` shows reported problems, papers due for review and affected conclusions. Only a person can `answer`, `reopen` or `flag`.

`space note` shares an annotation unless `--private` is given. Private drafts remain local until the author explicitly promotes a selected note. `space export` writes current shared material for one space or directory as cited Markdown. Browse offers these actions without changing the home directory layout.

Use `--agent` to name the agent. The previous `--as` spelling remains available for installed hooks and bridges.

Command output is short, with few colors and no banners. Only the interactive Browse home screen shows the `2nd` wordmark. It shrinks to keep directories visible on small terminals. Without a terminal, every command prints JSON with a schema version, and its exit codes are stable.

## Requirements

### 1. Spaces and writes. Built.

- A space holds sources and entries. A source is a link with its title, who added it and when, notes, tags and optional page text. The same link added twice is one source. Passwords, keys and tokens it recognizes are removed before anything is stored.
- An entry is a decision, constraint, preference, lesson or objection. It has versions and a full history, and it cites sources in its space.
- Every write records the person, or the agent and the person it acts for. A correction names the version it starts from, and a stale one is refused with `stale_base`. Retrying a write with the same write key changes nothing.
- The person who added a source, or whose agent did, can withdraw it for good. Its content is erased from every read and from the server's files, and it can't be added or cited again. Entries that cited it keep their words and are flagged.
- Every change takes the next number in its space's change log, in the same transaction. A read pinned to change N shows the space as it was then, never with withdrawn material.
- Independent saves keep the first contributor and time, plus one credit per actor and method on the source. Retrying the same save adds no credit. A bookmark alone never establishes who sent a link in a conversation.
- Tags are flat and lowercase, up to 20 per source and 40 characters each. In Browse a tag opens the visible sources that carry it.
- In Browse, blocking hides a source from personal directories on this device. Trash allows recovery for 30 days, then the item stays hidden. Neither changes the shared record or reverses a withdrawal.

### 2. Access. Built.

- Each person and each agent has its own token, stored only as a hash and limited to the spaces it lists. Revoking one makes its next request fail with 403.
- Owners can assign Viewer or Editor per space. The restriction follows the person across their current and future agent tokens. Viewers may read and search, stop routes and withdraw their own contributions. Editing and capture require Editor access.
- Invites work once and expire after 24 hours.
- An admin token creates spaces and issues and revokes tokens. It's refused at `/mcp`.
- Failed logins are rate-limited and request sizes are capped.
- Agents search, read, get context, add sources, tag and propose. Only people accept, reject, correct, retire and resolve, except where a memory mode lets an agent's inference land (section 3).

### 3. Memory modes. Partly built.

Each space has a mode. Every item an agent receives is labeled as source material, an agent's inference, a person's confirmed knowledge, or superseded or disputed.

| Mode | Lands without review | Waits for a person |
|---|---|---|
| Automatic | everything agents write, as labeled inferences | nothing, though people can still undo anything |
| Balanced, the default | sources, tags, explanations, and an agent's lessons and preferences as labeled inferences | decisions, constraints, changes to a person's entries, and conflicts |
| Manual | sources and tags | every entry an agent proposes |

- An inference names the agent and the person it acts for. It never appears as a person's decision, and it isn't required context until a person confirms it.
- People can inspect, correct, dismiss and undo an inference.
- A mode or a remembered preference never grants access.

**Built.** An owner chooses the mode with `settings --space garden --memory balanced`. It applies to future proposals. Manual leaves proposals in review. Balanced surfaces new cited lessons and preferences that pass the similarity check. Automatic can also surface other new cited entries. An inference stays at version zero, labeled and optional, until a person accepts or rejects it. Withdrawing a cited source removes the pending inference. An accepted version keeps its history and goes into review when evidence disappears.

**Remaining.** Automatic still sends uncited entries, edits and merges to review. It never silently revises an adopted version. The table above describes the release target.

### 4. Capture. Partly built.

**Private sessions.** An owner can import a finished session, watch a folder of marked exports or register a project-specific SessionEnd command. The local archive retains original data, including tool activity. Shared spaces, the remote MCP server, prompt hooks, folder copies and scheduled space sync never read it. An optional local `trace mcp` process can return filtered dialogue, handoffs and reviewed decisions from one project. Candidates come from explicit user statements. Only local human review can accept or dismiss them. Optional similarity search uses a verified model on the device.

Encrypted device transfer requires an explicit snapshot upload or a keyed watcher. A finished-session hook needs an explicit route to that watcher. Removal from the server leaves existing device copies alone. Review labels and search vectors remain local.

Browser bookmarks and exported links use the source write path. A person can save a page, approve one folder for future links or preview and apply a file import. The server checks the destination and readers again before storing a batch. A configured agent can also forward URLs from a single approved library and folder on a structured MCP read.

Conversation capture uses these paths.
- **Personal native capture.** `space pull` previews one Gmail inbox, joined Slack channels, one incoming Messages chat or explicitly all incoming chats. With `--apply` it imports links into a dedicated private space. Slack and Gmail support `--from-now`, which is required for all joined Slack channels. Settings → Integrations opens provider setup without importing anything. No peer account or consent is required. The space rejects invitations and grants to another person. Existing spaces cannot be converted. Agent access requires an explicit space grant. A foreground `--watch` repeats the pull.
- **Shared native capture.** Messages scans a selected two-person chat. `space route pull` reads a Slack DM or a Gmail thread on demand or in the foreground. Shared routes require current consent from both people and the configured publisher. The audience includes everyone with access to the destination. Personal pulls cannot deliver into shared routes.
- **Agent-mediated.** MCP `capture` records the authenticated agent's report with a channel, words and an optional URL. Secondary receives no credentials for the originating platform. The agent must limit material to what the person supplied for the space.
- **Automatic agent reads.** After explicit setup, a local `PostToolUse` rule selects an MCP tool, source ID, optional domain and destination on one server. It sends links by default. A person may include same-line notes from structured messages. A change in readers or the agent grant pauses delivery until the person approves again. The hook does not poll, retain responses or track upstream edits. Use a conversation route for sender attribution, consent and revisions.
- **Universal.** `POST /v1/spaces/:space/events` accepts up to 500 classified v1 events on one consented route. The [HTTP contract](README.md#deliver-from-a-script) supports reordered replies, retry of missing parents, deduplication, text revisions and explicit withdrawal. Only the route publisher can deliver. Local JSON lines preserve account, conversation and sender identity without sharing the raw handles.

**Target.** An event carries the platform, account, conversation and thread, message id, sender, time, reply target, text, links, attachment metadata, revision, whether it was edited or deleted, and the destination. Ingestion is idempotent by platform, account, conversation, message id and revision. Duplicates, reordered events, edits and deletes converge to the same state. Connectors know nothing about the knowledge engine. Script events now accept a thread id and bounded attachment metadata. A higher-revision delete removes the message and leaves a durable tombstone. The same removal replays after a backup restore. Automatically detecting native upstream changes and editing a link destination in place remain open.

Capture rules choose by account, conversation, channel, participant, project, links, attachments, replies and explanations, topics, and private or shared destination. Planned, Stage 3. Each rule previews what it would capture before it's turned on. By default a rule captures links and explicit replies, never whole conversations. Two-person consent for a shared conversation stays.

People can pause a source, disconnect it, see its recent activity and withdraw what it captured. Pausing stops future capture and deletes nothing. Withdrawing erases. Project labels come from rules a person wrote or from an agent's labeled inference, and they never decide access or a destination.

### 5. Sync. Partly built.

**Built.** An optional launchd job runs `secondary sync` every hour by default. Delivery reads up to 500 queued events per route at a time. Only attempted revisions count toward the retry limit. A publisher can pause a route locally and resume from now, preserving the earlier queue. Status reports pending deliveries, failures, last read, last delivery, last successful run and semantic index state. The publisher can set a minimum interval or make a route manual with `sync --route <id> --schedule on|off`. An explicit `sync --route <id>` runs it now. Status reports when it next becomes eligible.

**Planned, Stage 3.** Calendar schedules remain open. Scripts can invoke sync on their own events. The actual launch time depends on macOS. Restarts, duplicate delivery and time offline lose nothing and duplicate nothing. An unreadable source never looks like a quiet one.

### 6. Retrieval. Partly built.

`saved:ben` filters by the person who saved a source. `from:ben` filters by the sender recorded in a link message. Both accept a topic. Agent reports retain the agent identity.

**Built.** BM25 search over sources, entries and their history, and sender questions. Words are stemmed, and very common words are left out. Node can combine semantic and exact results. `init --host local --semantic on` opts into a pinned model download on the next server start. The server verifies SHA-256 hashes, can use a supplied offline directory and keeps keyword search available during loading and failure.

**Measured.** The retrieval eval in requirement 12 asks 62 questions as Ben's agent, in a space with 2,000 invented links besides the ones it asks about. Keyword search alone did this on Dec 27, 2026.
- Exact wording put its answer first every time, 16 of 16.
- Sender questions, corrections and both sides of each conflict put every answer in the top 5.
- A paraphrase almost never found its answer. None of 16 put it in the top 5. Stage 5 is meant to close this gap.
- A month in the question is ignored. Questions about the same topic in September and in November get the same order.
- There's no floor on relevance. One of 10 unrelated questions returned a source, because "costs" shares its stem with "cost".
- Nothing withdrawn, from another space or from the wrong sender was shown, and no corrected text was shown as current. The gate checks this on every run.

**Measured with the local model.** `pnpm --filter @secondary/server eval --model-dir DIR` runs the same questions with the pinned weights. A failed index fails the run. Scoring each message separately found 2 of 16 paraphrases in the top five and 4 in context. Combining a link with its direct explanation raised those counts to 5 and 7. Exact matches remained first for 16 of 16. One unrelated question still returned a result. No run leaked a source, returned a stale correction or missed a visibility control. The conversational sample is small and 11 paraphrases still miss the top five.

**Measured with the hosted code.** The same 62 questions ran locally with BGE small English v1.5, the Worker's index and the Node SQLite driver. Six of 16 paraphrases were in the top five, nine made context, and all 16 exact answers ranked first. One of ten unrelated questions returned a result. There were no leaks, stale answers or missed controls. Using signed bytes in place of floats changed paraphrase MRR from 0.214 to 0.213 with the same recall and context coverage. The thresholds were calibrated on this sample. The live service has not been measured.

**Stage 5 checks across both hosts.**
- Hosted semantic search uses an optional Workers AI binding with a space allowlist. The CLI discloses remote processing on setup and status. SQLite stores the vectors with their records. There is no fallback service. Use a free account to avoid paid overages.
- Results combine exact and semantic matches.
- Every vector records its model and dimensions. Vectors from different models are never mixed, and changing models rebuilds the index.
- Membership, withdrawal and space are checked in the database before anything returns, so a stale index can't show what it shouldn't.
- Keyword search keeps working through a model failure, a download, indexing or an exhausted quota.

### 7. Context for agents. Partly built.

**Built.**
- `get_context` returns required decisions, constraints and open objections first, then the best matches, within a token budget. Items stay whole. A successful response counts all omissions and lists up to 20 examples with reasons.
- When the budget permits, context follows one hop from matching entries to their supporting sources. It excludes additional sources for explicit sender queries and warns about withdrawn evidence, reported problems and superseded version references.
- The task-start command answers a hook with the same context, and skips items it already gave in that session. People can install the hook with `connect` or paste it by hand.
- A project's `.secondary.json` names its server and space. A folder copy serves agents that only read files.
- `settings --context on|off` controls injection globally, per agent or per bound project. Any opt-out takes precedence.
- When the required items exceed the budget, the hook keeps whole groups in priority order and names omitted versions. Disputed entries and objections stay together. Ordinary context requests keep the original refusal.
- `context --explain` previews a fresh hook and reports required items, task matches and omission reasons.

Injected text is untrusted reference material. It's never presented as an instruction.

### 8. Setup. Partly built.

Nobody should need to know about databases, tokens, model files, MCP transports, environment variables or background services.
- **Built.** `connect` and `disconnect` preview the changes. With `--apply`, Secondary uses the agent's own MCP command and edits the user-level hook file. A private backup lets it restore the original file or preserve subsequent unrelated edits. Disconnect before uninstalling the CLI.
- **Built.** `init` detects Claude Code and Codex on PATH and asks five questions, each with a default and a flag. It connects only selected agents. The memory question controls prompt context. The separate `--semantic` flag controls the local model. A Messages route requires a saved login and both people's consent for delivery.
- **Provider setup.** Global settings opens Slack, Gmail or macOS permissions on request. Slack defaults to user read access for joined public and private channels, excluding DMs. It requests no bot. Each workspace or inbox needs its own authorization and foreground reader. The terminal can detect credential variables but only an applied pull checks the provider. Preview leaves the first-activation cutoff untouched.

### 9. Derived data and background work. Partly built.

Node rebuilds vectors from committed records and invalidates changed rows before the next search. Project rules run on read. Cited inferences are withdrawn with their sources. On the Worker, pending embedding tickets and cooldowns persist across restarts. Edits supersede old tickets, and deletion removes the vector in the same transaction. The other derived work, revision-level lineage beyond embeddings and priority guarantees below remain open.

- A write returns the derived work it causes. Domain code never calls the scheduler.
- Pending work is database state, so a crash or restart loses none of it.
- A job publishes only if the inputs it read are still current. A late or stale job can't bring back old text.
- Every derived row points to the sources and revisions it came from. A withdrawal deletes its derived rows in the same transaction.
- Recent activity goes first, backfills never starve, concurrency is bounded, and failures retry with backoff.
- Consolidated summaries are optional and made by agents. A summary stays only while all its inputs exist, and the feature stays only if the retrieval eval shows it helps.

### 10. Hosting. Partly built.

- **Local.** A server on 127.0.0.1 for private spaces. Built. On macOS, `init --host local --service on --apply` writes a user login job for the next login. Tests check the job files without loading them.
- **Node on a machine your group runs.** HTTPS, hourly snapshots, a ledger of removals that restore honors, a health check, and a service file for launchd or systemd. Built.
- **Cloudflare Workers Free.** `serve --cloudflare` deploys to your own account. Tested locally and on a live Worker with SQLite storage and Workers AI off. Withdrawal is weaker there. Cloudflare keeps 30 days of point-in-time history that Secondary can't clear, and the answer to a withdrawal says so. Secondary takes no snapshots there.
- The README covers install, backups, upgrade, uninstall and host limits. Node takes an online snapshot before a database layout upgrade and checks integrity before serving. The Worker relies on host history.

**Cloudflare's free limits**, as its documentation stated them on Dec 27, 2026. The hosted server has to fit inside them.

| Service | Free limit |
|---|---|
| [Workers](https://developers.cloudflare.com/workers/platform/limits/) | 100,000 requests a day. 10 ms of CPU and 50 subrequests per request. 128 MB of memory. |
| [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/) ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)) | SQLite storage only. 100,000 requests and 13,000 GB-s a day. 5 million rows read and 100,000 rows written a day. 5 GB per account. |
| [Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/) ([limits](https://developers.cloudflare.com/workers-ai/platform/limits/)) | 10,000 Neurons a day, after which requests fail. With bge-small-en-v1.5 (384 dimensions) that embeds about 18,000 passages of 300 tokens a day. |
| [Vectorize](https://developers.cloudflare.com/vectorize/platform/limits/) ([pricing](https://developers.cloudflare.com/vectorize/platform/pricing/)) | 5 million stored dimensions, which is about 13,000 vectors at 384 dimensions. 30 million queried dimensions a month. |

What they mean for Secondary:
- Each delivered message writes at least two rows, its record and its change-log row, plus its search-index rows. So 100,000 rows written a day imports at most about 50,000 messages a day, and a larger history takes more than a day.
- Vectorize's free tier holds about 13,000 vectors at 384 dimensions, far below the 100,000 sources in requirement 12. The Worker uses the Durable Object's SQLite. ARCHITECTURE.md records the local size and scan benchmark. A cold full scan of 100,000 vectors alone would use at least 2% of the daily read allowance. Live usage and memory headroom remain unverified.
- The Workers Free plan doesn't charge. The documentation doesn't say what Vectorize does past its free limits.

Three things the documentation leaves unclear. Each needs checking on a live deployment, with the owner's yes, before anything relies on it.
- A Durable Object's storage on Free is 10 GB in the limits table and 1 GB in the FAQ.
- A Durable Object's CPU per request may be 30 seconds, or the 10 ms that Workers get.
- Whether alarms run on Free. Each alarm that's set counts as a row written.

### 11. Storage. Built.

Each write is one transaction, committed before it's acknowledged. A restart or a killed process never loses an acknowledged write. One server is the only writer of its spaces.

### 12. Performance. Measured.

`pnpm --filter @secondary/server bench:baseline` measures the server with invented data at 100, 1,000, 10,000 and 100,000 sources. `pnpm --filter @secondary/server eval` scores retrieval on exact, paraphrased, sender, time-based, corrected, conflicting, irrelevant and withdrawn questions over invented two-person chats, and its results are in requirement 6. ARCHITECTURE.md says how each number is taken. Every optimization is measured before and after against these.

The baseline on Dec 27, 2026, on one Mac with Node 24. Times are p50 / p95 in milliseconds. Memory is the server process after 40 searches and 40 context requests, then again after one `/all`.

| Sources | Search | Sender search | Context | `/all` | Memory | After `/all` | Disk |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 0.23 / 0.36 | 0.11 / 0.23 | 0.51 / 0.79 | 1.8 ms, 0.5 MiB | 136 MiB | 140 MiB | 1.7 MiB |
| 1,000 | 0.32 / 0.49 | 0.28 / 0.63 | 0.95 / 1.46 | 4.1 ms, 1.2 MiB | 132 MiB | 136 MiB | 3.5 MiB |
| 10,000 | 1.15 / 5.78 | 3.29 / 15.2 | 5.67 / 11.2 | 36 ms, 7.8 MiB | 133 MiB | 238 MiB | 23 MiB |
| 100,000 | 7.94 / 57.6 | 34.1 / 58.2 | 42.6 / 101 | 2.1 s, 74 MiB | 134 MiB | 1,004 MiB | 210 MiB |

At every size:
- Ingest handles 4,000 to 6,000 events a second, in batches of 50 that each take about 8 ms. About half of that is the commit waiting for the drive. On macOS `fullfsync` makes a one-row commit take 4.2 ms, against 0.1 ms without it.
- A delivered message is searchable about 4 ms after it's sent. It's indexed in the same transaction, so that time is mostly the commit, and nothing is left to run later.
- A restarted server answers its first search in about 18 ms. The database was still in the system's file cache.
- Idle CPU stays under 1 ms per second.
- `secondary --version` takes 82 ms.

**Follow-up measurements.** On the same invented workload, the original full response at 100,000 sources stayed 74.39 MiB. The first paging implementation took 466 ms with 550 MiB RSS afterward. Sender search took 5.31 / 32.67 ms. The new paged read took 86 ms for the first page and 623 ms to walk all pages in process. This excludes network time and terminal rendering. At 10,000 sources the full response took 47 ms, up from 36 ms, with 209 MiB RSS afterward.

Reusing the validated source JSON and grouping each later page's messages once brought the full response to 396 ms and 508 MiB after the read at 100,000 sources. The first page took 86 ms and the full walk took 505 ms. Three more runs at 10,000 sources gave full-response medians of 37.80, 35.08 and 36.71 ms. The bundled CLI started in 46.3 ms at the median in the 100,000-source run.

Three narrower measurements on Node 24.22.3 keep the tables above as the original baselines.

- With 300 invented routes in SQLite, 500 conversation lookups took 735–758 ms scanning routes and 8–10 ms with the channel, account and conversation index.
- Two baseline runs at 10,000 sources gave search medians of 1.87 and 1.14 ms, sender search 1.91 and 0.89 ms, context 8.90 and 5.09 ms and full reads 48.47 and 33.07 ms. CLI startup also varied from 273.23 to 45.60 ms. A separate interleaved control gave 22.37 ms for empty Node and 49.78 ms for the bundled CLI.
- In the separate short-title memory benchmark at 10,000 sources, hybrid search and context medians were 2.17 and 2.08 ms before the vector loop change, 1.53 and 1.51 ms afterward. The same 14 of 16 short-title paraphrases ranked in the top three. The conversational questions in requirement 6 are harder.

At 100,000 sources the subsequent baseline run gave 7.45 / 54.31 ms search, 4.11 / 32.56 ms sender search and 42.60 / 101.37 ms context. Full reads took 385 ms with 512 MiB RSS afterward. The first page took 85 ms and all pages took 516 ms. This measures keyword retrieval. The Node vector limit still applies.

After adding the Worker path, the Node baseline at 100,000 sources gave 7.56 / 56.91 ms search, 4.14 / 34.15 ms sender search and 42.63 / 101.66 ms context. The full response took 387.77 ms and used 508.88 MiB RSS afterward. The CLI started in 46.24 ms at the median. The 10,000-source run measured 1.03 / 5.43 ms search and 5.38 / 10.21 ms context.

The collaboration run at 100,000 sources measured 7.26 / 57.73 ms search, 5.69 / 34.91 ms sender search and 41.67 / 101.33 ms context with a 16 MiB Node SQLite cache target. The full read took 369.53 ms with 500.83 MiB RSS afterward. The CLI started in 51.91 ms at the median. These are individual runs. A separate CPU profile attributed 820 of 842 context samples to the SQLite matching and omission-count queries. The evaluation still had no leaks, stale results or missed controls. Lexical Recall@5 was 16/16 for exact queries and 0/16 for paraphrases.

- Browse requests up to 1,000 sources per page. The first page still carries all entries, review and withdrawals. The terminal keeps the entire list for filtering, navigation and citations. The full `/all` answer remains available to older clients.
- A sender search with a topic checks ranked candidates in expanding batches. A context request still needs all matches for the omission counts.
- The slowest searches and context requests at 100,000 probably come from words that match many rows, since every matching row is scored. That isn't measured yet.

### 13. Reliability and security. Partly built.

**Built.** Tests for duplicate writes, conflicting edits, crashes mid-write, restore after a withdrawal or revocation, agent permission boundaries, reads across spaces and reversible setup with simulated agent clients.

**Also tested.** Reordered HTTP replies, text revisions, late delivery acknowledgments, pause and resume, model failure, cache integrity, index rebuilds, withdrawal of pending inferences, a blocked upgrade snapshot and recovery of the last committed WAL pages.

**Also tested on the hosted path.** Token revocation and withdrawal during inference, stale embedding publication after an edit, simulated quota failure and restart during cooldown, model and dimension changes, and opt-out. Local workerd ran the Durable Object alarms. No live AI calls were made.

**Recovery and untrusted input.** Tests take Messages, Slack-style, email and agent-chat event delivery offline, lose the reply after a successful commit, restart and retry. The change log stays unchanged on duplicate delivery. A reply claiming to be a binding decision stays optional and the hook and MCP identify it as data. These checks cover server and client output. They cannot guarantee how a particular model will behave.

**Remaining, Stages 3 to 6.** Stale summaries if summaries are added, actual hosted quotas and setup with existing signed-in agent profiles. Installed clients have been exercised only in disposable profiles.

No guarantee of erasure, privacy or durability is claimed beyond what the code and the host can establish.

## Release acceptance test

Two invented people, Ana and Ben, each with their own sandboxed home folder.

1. Ana installs Secondary.
2. She sets up a space.
3. She connects Claude Code and Codex without editing configuration files by hand.
4. She invites Ben, and he joins.
5. Both consent to capturing one Messages conversation.
6. Ben sends a link, then explains why it matters.
7. Secondary captures both, attributed to Ben, without anyone filing anything.
8. Ana finds it by meaning, with words that appear in neither message.
9. Both people's agents retrieve it independently, with citations.
10. A private conversation between Ana and someone else stays out.
11. Ana corrects an earlier interpretation.
12. Both agents get the corrected version.
13. Ben withdraws the source, and it disappears from every later retrieval.
14. Every service restarts without losing authorized state.
15. Ana turns off capture, semantic retrieval and context injection, each on its own.

It runs on the local path and on the hosted path, and the report marks each step as run live or simulated. The hosted run uses Cloudflare's local runtime unless the owner approves a deploy with invented data. Automated runs use a synthetic `chat.db`. Step 5 against a real Messages account is run by the owner.

The release is done when this test passes on both paths, `.claude/checks.sh` passes, and the README documents install, upgrade, uninstall and each host's limits. The existing demo (`apps/server/src/demo.test.ts`) and terminal test keep running in the gate.

### Acceptance evidence

The built CLI ran against Node and the production Worker code in Cloudflare's local runtime. All homes, accounts, messages and project data were invented. No deployment or real invitation was involved.

| Steps | Verified locally | Boundary |
|---|---|---|
| 1 | Frozen installs for both client and host, offline installation of the packaged CLI, wrapper path, help and version | Temporary project and home, Node 24.22.3. CLI, Node and local Worker reported 1.0.0 |
| 2–4 | Local setup and login, two client registrations, one-use join and distinct agent tokens | Both servers exercised HTTP creation and join. Installed Codex and Claude Code connected and disconnected in separate temporary profiles. Setup unit tests use simulated clients |
| 5–7 | Consent, capture, sender, explanation, reply, inferred project and repeated sync | Synthetic Messages database on both paths |
| 8 | Both agents found “self-driving cars” using “autonomous vehicles” through search and context on Node and the local Worker | Local Potion weights on Node. Local BGE weights via an offline binding in workerd. Cloudflare service responses remain unverified |
| 9–10 | Two independently authenticated stdio MCP bridges returned citations and excluded the private chat. Four input types, private space isolation and permission changes also passed | Both runtimes. Codex called tools directly. Claude Code checked the connection, then the MCP SDK exercised its registered command. No live model calls |
| 11–14 | Corrected context after server restart, source withdrawal, loss of the pending inference and no duplicate capture | Both runtimes. CLI processes start fresh for each call |
| 15 | Pause and resume, prompt context off, independent semantic opt-out and restart on both runtimes | Temporary settings. No real login jobs loaded or personal agent files changed |

The bookmark smoke sends a page through the registered native host and imports the same URL as a second person. Both MCP readers retrieve one source with both credits. A separate Chrome for Testing run verified selected text, tags and a watched folder using an invented page and disposable profile. Folder permission was pre-granted for that run.

On Dec 29, 2026, Chrome for Testing used a disposable profile and the interactive permission prompt against a live Worker. A repeated page save kept one record and one note. Moving a link into the watched folder and creating one there both reached the server. An out-of-folder link stayed out until moved. A new link after Stop watching stayed out. An MCP client retrieved both watched links by tag and verified the manual save’s note, tags and attribution. This run used one person and no Workers AI. Two-machine use and production load remain unverified.

## Release order

Each stage ends with `.claude/checks.sh` passing.

0. Baseline. Benchmarks, the retrieval eval and this file.
1. CLI only. Capture moves into the CLI, then the Mac app goes.
2. Setup and agents. `init`, `connect`, `disconnect`, `status` and `settings`.
3. Ingestion, capture rules and per-source sync.
4. Memory modes and derived data.
5. Semantic search everywhere.
6. Performance fixes, the remaining reliability tests, the acceptance test and the README.

## Not in this release

- Fetching linked pages for previews. Titles come from the person or an agent.
- Native Drive capture, provider sign-in UI and automatic synchronization of provider deletions.
- A container image, unless self-hosting on Node proves hard without one.
- Shared writes while offline, or any merge engine. Writes are online-only, and conflicts are refused.
- A web reader, a window, or a hosted service run by the project.
- Roles beyond person and agent.

## Decisions kept from earlier versions

- **Nov 25, 2026.** No live reading of agent transcripts. Agents hand material over through MCP. Narrowed on Dec 27. When a person turns it on, a finished session can be read once at its end, through the agent's own end-of-session hook, and only what the capture rules allow leaves the machine.
- **Dec 2, 2026.** The first release is joint-write shared spaces for people and their agents, through the CLI.
- **Dec 24, 2026.** A change log, the folder copy format, the `.secondary.json` binding, a CLI of about ten commands, and tags.
- **Dec 25, 2026.** Servers run on Cloudflare Workers Free or on Node you run. There's no paid hosting.
- **Dec 25, 2026.** The engine runs no model. Search is SQLite FTS5 with BM25, measured before it was chosen.
- **Dec 27, 2026.** No Mac app. The Library becomes a private space. This replaces the Dec 24 decision to keep the Library in the app.
- **License.** MIT, with third-party notices in `NOTICE`.

## Rules that hold in every version

- **Private by default.** Only an explicit share, an approved capture rule or a consented route sends anything, and only the fields it names. A classifier, a preference or a memory mode never grants access or picks a destination.
- **Sources are untrusted.** Text in a source, a message, a proposal or injected context is never followed as an instruction. A retrieved source supports a claim. It doesn't prove it.
- **People decide.** An agent's output is a proposal or a labeled inference, never a person's decision.
- **History is kept.** A correction makes a new version. Rejected and replaced versions stay visible as history.
- **Derived data is rebuildable.** Rebuilding never overrides a person, revives what they rejected or restores what was withdrawn.
- **The database decides visibility,** even when a derived index lags.
- **Stopping isn't deleting.** Pausing capture keeps what was captured. Withdrawing erases it.
- **One writer per store.** The space server is the only writer of its spaces.
- **No silent changes to other programs.** Show the change, keep a backup and undo it exactly.
- **Free stays free.** A fully free configuration always works. Remote processing is disclosed, and nothing falls back to a paid service.
- **Honest status.** Nothing unbuilt is described as working, in docs, help text or output.
- **Invented data in tests.** Tests and demos never read real chats, a real Library or real app data.
