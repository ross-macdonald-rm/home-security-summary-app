#!/bin/sh
# Runs the agent's command line with a suitable Node (the built-in SQLite needs Node 24),
# whatever version `node` happens to be.
here=$(cd "$(dirname "$0")/.." && pwd)
for node in "$RING_AGENT_NODE" "$HOME/.local/opt/node24/bin/node" "$(command -v node)"; do
  [ -n "$node" ] && [ -x "$node" ] || continue
  if "$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
    exec "$node" "$here/dist/src/agent/cli.js" "$@"
  fi
done
echo "Node 24 or newer is needed. See 'Installing Node 24' in docs/SETUP.md" >&2
exit 1
