#!/usr/bin/env bash
# Builds the CLI from this checkout and installs a `secondary` command in ~/.local/bin.
# To uninstall, delete ~/.local/bin/secondary.
set -euo pipefail
if [ "$#" -ne 0 ]; then echo "usage: scripts/install-cli.sh" >&2; exit 2; fi
repo="$(cd "$(dirname "$0")/.." && pwd)"
# Node 24 on PATH first (Homebrew, fnm, volta, mise), then the newest one nvm installed. The real
# binary's folder is kept, not a version manager's shim, which can vanish when its shell closes.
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

bin="$HOME/.local/bin"
mkdir -p "$bin"
echo "Building the CLI…"
(cd "$repo" && pnpm --filter @secondary/cli run build >/dev/null)
cat > "$bin/secondary" <<EOF
#!/usr/bin/env bash
# Installed by $repo/scripts/install-cli.sh. Delete this file to uninstall.
export SECONDARY_CLI_EXECUTABLE="$bin/secondary"
exec "$node_bin/node" "$repo/packages/cli/dist/index.js" "\$@"
EOF
chmod +x "$bin/secondary"
echo "Installed $bin/secondary. Try: secondary --help"
