#!/usr/bin/env bash
# Exports one commit as a new repository with a single commit, so this repository's history never
# leaves. Only the commit's tracked files go, through git archive. It refuses a commit that holds
# archive/ or a research/ folder, and runs that commit's names check and privacy scan, with this
# repository's .private-names, before committing. The one commit's author is RELEASE_AUTHOR, never
# the local git identity, so a personal address can't ship by accident.
# Usage: RELEASE_AUTHOR="Name <email>" scripts/export-release.sh <git-ref> <empty-destination>
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: RELEASE_AUTHOR=\"Name <email>\" scripts/export-release.sh <git-ref> <empty-destination>" >&2
  exit 2
fi
ref="$1"
dest="$2"
repo="$(cd "$(dirname "$0")/.." && pwd)"

if [[ ! "${RELEASE_AUTHOR:-}" =~ ^([^<>]+[^<>[:space:]])[[:space:]]+\<([^<>[:space:]]+@[^<>[:space:]]+)\>$ ]]; then
  echo "Set RELEASE_AUTHOR to the public author of the release, as \"Name <email>\". It's never read from git config." >&2
  exit 2
fi
export GIT_AUTHOR_NAME="${BASH_REMATCH[1]}" GIT_AUTHOR_EMAIL="${BASH_REMATCH[2]}"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

commit="$(git -C "$repo" rev-parse --verify --quiet "$ref^{commit}")" || { echo "Not a commit: $ref" >&2; exit 1; }

if [ -e "$dest" ] && { [ ! -d "$dest" ] || [ -n "$(ls -A "$dest")" ]; }; then
  echo "The destination must be an empty folder or not exist yet: $dest" >&2
  exit 1
fi

# -z and quotePath=false give every path as its bytes, so a non-ASCII name can't hide behind quoting.
private="$(git -C "$repo" -c core.quotePath=false ls-tree -r -z --name-only "$commit" | tr '\0' '\n' | grep -iE '^archive/|(^|/)research/' || true)"
if [ -n "$private" ]; then
  echo "Refusing: $ref holds private folders, starting with:" >&2
  printf '%s\n' "${private%%$'\n'*}" >&2
  exit 1
fi

mkdir -p "$dest"
git -C "$repo" archive --format=tar "$commit" | tar -x -C "$dest"
cd "$dest"
git init -q -b main
# Every exported file was tracked, so ignore rules don't apply to it.
git add -A --force
if [ -f scripts/privacy-scan.mjs ]; then
  case "$(node -v)" in v24.*) ;; *) echo "The privacy scan needs Node 24, found $(node -v)" >&2; exit 1 ;; esac
  export SECONDARY_PRIVATE_NAMES_FILE="$repo/.private-names"
  { node scripts/name-check.mjs && node scripts/privacy-scan.mjs; } || { echo "Refusing to commit: the privacy scan failed in $dest" >&2; exit 1; }
fi
git commit -q -m "Initial commit"
echo "Exported $(git -C "$repo" rev-parse --short "$commit") to $dest as one commit."
