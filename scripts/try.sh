#!/usr/bin/env bash
# Try Secondary on one machine with two invented people. Ana runs a space server and invites Ben.
# Ben joins with his agent, codex. Both add sources, codex proposes a decision, and a project folder
# is bound to the space. Nothing real is touched. Each person gets a throwaway home folder.
#
#   scripts/try.sh [folder]      a temporary folder unless you supply one to keep
#
# The server runs until Ctrl-C. In another terminal, `source <folder>/env.sh` gives you `ana` and
# `ben`, which run this checkout's CLI as each of them.
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
cli="$repo/packages/cli/dist/index.js"

# Node 24 on PATH first, then the newest one nvm installed, as scripts/install-cli.sh finds it.
node_bin=""
if command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" = 24 ]; then
  node_bin="$(dirname "$(node -p process.execPath)")"
fi
[ -n "$node_bin" ] || node_bin="$(ls -d "$HOME"/.nvm/versions/node/v24.*/bin 2>/dev/null | tail -1 || true)"
if [ -z "$node_bin" ]; then
  echo "Secondary needs Node 24, on your PATH or installed with nvm (nvm install 24)." >&2
  exit 1
fi
export PATH="$node_bin:$PATH"

if [ ! -f "$cli" ] || [ ! -d "$repo/apps/server/node_modules" ]; then
  echo 'Install and build first: pnpm install --frozen-lockfile --filter "@secondary/cli..." --filter "@secondary/server..." && pnpm --filter @secondary/cli build' >&2
  exit 1
fi
umask 077
temporary=false
if [ "$#" = 0 ]; then
  dir="$(mktemp -d "${TMPDIR:-/tmp}/secondary-try.XXXXXX")"
  temporary=true
else
  dir="$1"
  if [ -z "$dir" ] || [ -L "$dir" ] || { [ -e "$dir" ] && [ ! -d "$dir" ]; }; then
    echo "Choose a new or empty demo folder." >&2
    exit 1
  fi
  if [ -f "$dir/.secondary-try" ] && [ ! -L "$dir/.secondary-try" ]; then
    owner="$(cat "$dir/.secondary-try")"
    if [[ "$owner" =~ ^[1-9][0-9]*$ ]] && kill -0 "$owner" 2>/dev/null; then
      echo "A demo is already using $dir. Run scripts/try.sh without a folder for a separate session." >&2
      exit 1
    fi
    rm -r -- "$dir" </dev/null
  elif [ -d "$dir" ] && ! rmdir -- "$dir"; then
    echo "$dir has files this script didn't make. Name a new or empty folder: scripts/try.sh <folder>" >&2
    exit 1
  fi
fi
mkdir -p -- "$dir/project"
echo "$$" >"$dir/.secondary-try"
dir="$(cd -- "$dir" && pwd)"
server=""
stop() {
  trap '' INT TERM HUP
  if [ -n "$server" ]; then
    kill -TERM -- "-$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  if [ "$temporary" = true ] && [ -f "$dir/.secondary-try" ]; then
    cd "$repo"
    rm -r -- "$dir" </dev/null
  fi
}
trap stop EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
cd "$dir"

# env -i starts each command from an empty environment, so no SECONDARY_ variable in your shell,
# such as a real token or config path, reaches Ana or Ben.
cat >"$dir/env.sh" <<EOF
# Made by scripts/try.sh. Source it for the ana and ben commands.
_secondary_try() {
  local who="\$1"; shift
  env -i HOME=$(printf '%q' "$dir")/"\$who" PATH="$node_bin:/usr/bin:/bin:/usr/sbin:/sbin" \\
    SECONDARY_SPACE_PROJECTS='{"garden":{"Research":["retrieval","Sentence-BERT","ColBERT","MTEB","FTS5","Semantic Search"],"Systems":["Write-Ahead","Durable Object","Workers AI"],"Tools":["Model Context Protocol"]}}' \\
    TERM="\${TERM:-xterm-256color}" COLORTERM="\${COLORTERM:-}" TERM_PROGRAM="\${TERM_PROGRAM:-}" LANG="\${LANG:-en_US.UTF-8}" \\
    node $(printf '%q' "$cli") "\$@"
}
ana() { _secondary_try ana "\$@"; }
ben() { _secondary_try ben "\$@"; }
EOF
. "$dir/env.sh"

# One field, such as data.join, from the CLI's JSON output.
field() { node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(process.argv[1].split(".").reduce((v, k) => v[k], JSON.parse(s))))' "$1"; }

# Job control gives the server its own process group, so stopping the group also stops the server
# process that `serve` starts. It's off again for everything after.
set -m
ana serve --data "$dir/server" --port 0 --name Ana --space garden </dev/null >"$dir/server.log" 2>&1 &
server=$!
set +m
if [[ -t 0 && -t 1 ]]; then printf "  secondary   starting…"; else echo "Starting Ana's local server…"; fi
# serve saves Ana's login after its port opens, so wait until her first command works.
for attempt in $(seq 1 40); do
  if invite="$(ana --json invite ben 2>"$dir/invite.err")"; then break; fi
  if ! kill -0 "$server" 2>/dev/null || [ "$attempt" = 40 ]; then
    echo "The server didn't come up. Its log, then the last error:" >&2
    cat "$dir/server.log" "$dir/invite.err" >&2
    exit 1
  fi
  sleep 0.5
done
join="$(printf '%s' "$invite" | field data.join)"
address="${join#secondary join }"
address="${address%%#*}"
ben --json join "${join#secondary join }" --agent codex >/dev/null

soil="$(ana --json add https://example.com/soil-survey "the method we'll copy" --tag soil | field data.source.id)"
ana --json add https://example.com/compost-ratios "for the north beds" --tag compost >/dev/null
ben --json add https://example.com/seed-library "what Ana asked for" --tag seeds >/dev/null

# Ben's agent writes through the MCP tools any agent gets. The relay answers one line at a time.
ben mcp --remote --agent codex >"$dir/agent.log" <<EOF
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"try","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"add_source","arguments":{"space":"garden","url":"https://example.com/mulch-trial","note":"Ben wants to compare it with straw","tags":["soil"]}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"propose","arguments":{"space":"garden","kind":"decision","text":"Survey the north beds before adding compost.","cites":[{"source":"$soil"}]}}}
EOF
if grep -q -e '"isError":true' -e '"error":{' "$dir/agent.log"; then
  echo "The server refused Ben's agent. Its replies:" >&2
  cat "$dir/agent.log" >&2
  exit 1
fi

# Public references, with invented notes and judgments from the two demo accounts.
rag="$(ana --json add https://arxiv.org/abs/2005.11401 "We could retrieve supporting passages before the agent answers, then keep the source links with the answer." --title "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks" --tag paper --tag retrieval | field data.source.id)"
ben --json add https://arxiv.org/abs/2004.04906 "A dual encoder lets us embed the passages in advance. At query time we only need to encode the question." --title "Dense Passage Retrieval for Open-Domain Question Answering" --tag paper --tag retrieval >/dev/null
ana --json add https://arxiv.org/abs/1908.10084 "This is the sentence embedding approach I meant when I suggested comparing short notes by cosine similarity." --title "Sentence-BERT: Sentence Embeddings using Siamese BERT-Networks" --tag paper --tag embeddings >/dev/null
beir="$(ben --json add https://arxiv.org/abs/2104.08663 "BEIR tests retrieval on different kinds of documents. Keep a keyword baseline when we test a new domain." --title "BEIR: A Heterogenous Benchmark for Zero-shot Evaluation of Information Retrieval Models" --tag paper --tag evaluation --tag retrieval | field data.source.id)"
mteb="$(ana --json add https://arxiv.org/abs/2210.07316 "MTEB covers several tasks. Look at retrieval results specifically when choosing a model for finding old links." --title "MTEB: Massive Text Embedding Benchmark" --tag paper --tag evaluation --tag embeddings | field data.source.id)"
ben --json add https://arxiv.org/abs/2210.07316 --tag reading >/dev/null
ben --json add https://arxiv.org/abs/2004.12832 "ColBERT keeps token-level representations and scores their interactions later. Compare the extra storage with one vector per source." --title "ColBERT: Efficient and Effective Passage Search via Contextualized Late Interaction over BERT" --tag paper --tag retrieval >/dev/null
fts="$(ana --json add https://www.sqlite.org/fts5.html "Try BM25 ranking for exact paper names and rare identifiers in the reading list." --title "SQLite FTS5 Extension" --tag sqlite --tag retrieval | field data.source.id)"
ben --json add https://sqlite.org/wal.html "Read the checkpoint section before testing simultaneous reads during a large import." --title "SQLite Write-Ahead Logging" --tag sqlite --tag storage >/dev/null
ben --json add https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/ "The hosted model produces 384 values per vector. Include that in our storage estimate." --title "Cloudflare Workers AI · BGE Small EN v1.5" --tag cloudflare --tag embeddings >/dev/null
ana --json add https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ "This is the SQL storage API I meant for a Durable Object. Check it when comparing the two hosts." --title "Cloudflare · SQLite-backed Durable Object Storage" --tag cloudflare --tag sqlite >/dev/null
tools="$(ben --json add https://modelcontextprotocol.io/specification/2025-06-18/server/tools "Use tools/list to discover capabilities and tools/call to invoke a tool. Try this with both agents." --title "Model Context Protocol · Tools" --tag mcp --tag agents | field data.source.id)"
ana --json add https://sbert.net/examples/sentence_transformer/applications/semantic-search/README.html "A short question and a full article differ in length. Check whether the encoder has separate query and document methods." --title "Sentence Transformers · Semantic Search" --tag embeddings --tag retrieval >/dev/null

choice="$(ana --json space decide garden "Choose our embedding model using its overall MTEB score." --cite "$mteb" | field data.entryId)"
ben --json space correct garden "$choice" "Compare the retrieval scores on MTEB, then test our own queries against a BM25 baseline." --base 1 --cite "$mteb" "$beir" "$fts" >/dev/null
ana --json space decide garden "Keep the source URL beside each retrieved passage so the agent can cite it." --kind constraint --cite "$rag" >/dev/null
ben --json space decide garden "Check tool discovery before debugging an agent that cannot find a saved paper." --kind lesson --cite "$tools" >/dev/null

ana --json space ask garden "Which retrieval benchmark tests zero-shot performance across document collections?" >/dev/null
ben --json space handoff garden "Compare BEIR results with an FTS5 baseline. Keep MTEB retrieval scores separate from its overall average." >/dev/null

printf '{ "server": "%s", "space": "garden", "folder": "kb" }\n' "$address" >"$dir/project/.secondary.json"
(cd "$dir/project" && ana --json sync >/dev/null)
ben --json add https://example.com/bed-plan "after the sync" --tag soil >/dev/null

demo_commands() {
  cat <<EOF

  source $(printf '%q' "$dir/env.sh")
  cd $(printf '%q' "$dir/project")
  ana browse      # o questions, b handoffs, ? keys
  ana search saved:ben MTEB
  ben search embeddings
  ben context "How should we evaluate retrieval?" --agent codex
  ana sync
EOF
}

browse_demo() {
  (cd "$dir/project" && ana browse) || echo "Could not open Browse." >&2
}

if [[ -t 0 && -t 1 ]]; then
  trap 'exit 0' INT
  bold="" dim="" reset=""
  if [ -z "${NO_COLOR:-}" ]; then
    bold=$'\033[1m' dim=$'\033[2m' reset=$'\033[0m'
  fi
  printf '\r\033[2K\n  %ssecondary%s   %s●%s local   %s\n' "$bold" "$reset" "$bold" "$reset" "$address"
  printf '  %s◆%s garden   %sAna + Ben · demo%s\n\n' "$bold" "$reset" "$dim" "$reset"
  printf '  %s⏎ browse   ? commands   q stop%s\n' "$dim" "$reset"
  browse_demo
  while kill -0 "$server" 2>/dev/null; do
    if IFS= read -rsn1 -t 1 key; then
      case "$key" in
        "") browse_demo ;;
        "?") demo_commands ;;
        q|Q) exit 0 ;;
      esac
    fi
  done
else
  echo "Ready. Ana's server is at $address with the space \"garden\"."
  demo_commands
  echo "Ctrl-C stops the server. Run scripts/try.sh again to start over."
fi
wait "$server"
