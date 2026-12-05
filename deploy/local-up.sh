#!/usr/bin/env bash
# Run the full Foundry stack on http://localhost:4747 for smoke testing.
#
#   BWS_PROJECT_ID=<uuid> deploy/local-up.sh      # extra args go to `compose up`
#
# The Google OAuth client needs these redirect URIs:
#   http://localhost:4747/dex/callback
#   http://localhost:4747/link/google/callback
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

"$here/render-env.sh"

# Shell values win over .env when Compose interpolates the files.
export FOUNDRY_HOST=localhost:4747 ACME_EMAIL=

exec docker compose \
  -f "$here/docker-compose.yml" \
  -f "$here/docker-compose.local.yml" \
  up --build "$@"
