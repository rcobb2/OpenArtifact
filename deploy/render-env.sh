#!/usr/bin/env bash
# Render deploy/.env from Bitwarden Secrets Manager.
#
#   BWS_PROJECT_ID=<uuid> deploy/render-env.sh
#
# Only the keys listed in .env.example are written, so other secrets that
# share the BWS project never land in the file. Values still set to the
# CHANGEME placeholder are written empty, which Compose treats as unset. Keys
# not in BWS take their .env.example value (public defaults such as
# GOOGLE_APP_ID).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
: "${BWS_PROJECT_ID:?set BWS_PROJECT_ID to the Bitwarden project holding the Foundry secrets}"

umask 077
bws secret list "$BWS_PROJECT_ID" -o json | python3 -I -c '
import json, re, sys
example = dict(re.findall(r"^([A-Z][A-Z0-9_]*)=(.*)$", open(sys.argv[1]).read(), re.M))
keys = list(example)
found = {s["key"]: s["value"] for s in json.load(sys.stdin)}
for k in keys:
    # Pasting into the web vault often adds a trailing newline.
    v = found[k].strip() if k in found else example[k].strip()
    if v == "CHANGEME":
        v = ""
    if "\n" in v:
        sys.exit(f"{k} is multi-line; .env cannot hold it")
    print(f"{k}={v}")
missing = [k for k in keys if k not in found and not example[k].strip()]
if missing:
    print("render-env: not in BWS, left empty: " + ", ".join(missing), file=sys.stderr)
' "$here/.env.example" > "$here/.env.tmp"
mv "$here/.env.tmp" "$here/.env"

echo "wrote $here/.env"
