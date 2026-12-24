#!/bin/sh
# Creates or updates the online copy on Fly.io, then lets the agent send reports to it.
# Usage: npm run deploy -- <app-name>
set -eu
app=${1:?Give the name of the Fly app}
cd "$(dirname "$0")/../.."
agent() { sh scripts/agent.sh "$@"; }

if ! fly status -a "$app" >/dev/null 2>&1; then fly apps create "$app" --org "${FLY_ORG:-personal}"; fi
if ! fly volumes list -a "$app" --json | grep -q '"summary_data"'; then
  # No snapshots: they would keep pictures after the 7 days.
  fly volumes create summary_data -a "$app" --region lhr --size 1 --scheduled-snapshots=false --yes
fi
# The keys go straight from the Keychain to Fly. They are never shown.
agent share keys | fly secrets import --stage -a "$app"
fly deploy . -a "$app" -c deploy/online/fly.toml --dockerfile deploy/online/Dockerfile --ignorefile deploy/online/dockerignore --ha=false --yes
agent share on "https://$app.fly.dev"
