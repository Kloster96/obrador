#!/usr/bin/env bash
# Generates a local .env from .env.example, replacing every secret with a random value.
#
# Usage:
#   infra/scripts/generate-env.sh                  # creates .env, refuses to overwrite
#   infra/scripts/generate-env.sh --force          # overwrites an existing .env
#   infra/scripts/generate-env.sh --output FILE    # writes somewhere else (testing)
#
# Postgres fixes its password when the volume is first initialized, and n8n encrypts its
# credentials with N8N_ENCRYPTION_KEY. If you regenerate secrets with existing volumes,
# run `docker compose --env-file .env -f infra/docker-compose.yml down -v` FIRST.
#
# Secrets are never printed.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEMPLATE="$ROOT/.env.example"
OUTPUT="$ROOT/.env"
FORCE=false

usage() {
  echo "Usage: infra/scripts/generate-env.sh [--force] [--output FILE]"
  echo "  --force        overwrite an existing .env"
  echo "  --output FILE  write to FILE instead of .env"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=true ;;
    --output)
      OUTPUT="${2:?--output needs a file path}"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

# Variables replaced with a random value. DATABASE_URL is handled separately because it
# embeds POSTGRES_PASSWORD and has to stay in sync with it.
SECRET_VARS="POSTGRES_PASSWORD N8N_DB_PASSWORD N8N_ENCRYPTION_KEY N8N_WEBHOOK_HMAC_SECRET JWT_ACCESS_SECRET JWT_REFRESH_SECRET LOGIN_THROTTLE_SECRET S3_ACCESS_KEY S3_SECRET_KEY"

[ -f "$TEMPLATE" ] || {
  echo "Template not found: $TEMPLATE" >&2
  exit 1
}

if [ -e "$OUTPUT" ] && [ "$FORCE" != true ]; then
  echo "$OUTPUT already exists. Use --force to overwrite it." >&2
  exit 1
fi

# Warn when volumes from a previous run exist: they still hold the OLD passwords.
if command -v docker > /dev/null 2>&1 && docker info > /dev/null 2>&1; then
  volumes="$(docker volume ls -q --filter name=obrador_ || true)"
  if [ -n "$volumes" ]; then
    echo "WARNING: Docker volumes from a previous run exist:" >&2
    while IFS= read -r volume; do
      printf '  - %s\n' "$volume" >&2
    done <<< "$volumes"
    echo "They keep the old Postgres password and n8n key. Run 'docker compose down -v' first." >&2
  fi
fi

for name in $SECRET_VARS; do
  # 16 bytes for the S3 access key (it is an identifier), 32 for everything else.
  bytes=32
  [ "$name" = "S3_ACCESS_KEY" ] && bytes=16
  export "GEN_${name}=$(openssl rand -hex "$bytes")"
done

umask 077
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

awk -v secrets="$SECRET_VARS" '
  BEGIN {
    n = split(secrets, list, " ")
    for (i = 1; i <= n; i++) want[list[i]] = 1
  }
  {
    eq = index($0, "=")
    key = eq ? substr($0, 1, eq - 1) : ""
    if (key in want) {
      print key "=" ENVIRON["GEN_" key]
      seen[key] = 1
      next
    }
    if (key == "DATABASE_URL" && match($0, /:\/\/[^:\/@]+:[^@]*@/)) {
      head = substr($0, 1, RSTART - 1)
      creds = substr($0, RSTART + 3, RLENGTH - 4)
      tail = substr($0, RSTART + RLENGTH)
      user = creds
      sub(/:.*$/, "", user)
      print head "://" user ":" ENVIRON["GEN_POSTGRES_PASSWORD"] "@" tail
      seen["DATABASE_URL"] = 1
      next
    }
    print
  }
  END {
    want["DATABASE_URL"] = 1
    for (k in want) {
      if (!(k in seen)) {
        print "Variable not found in template: " k > "/dev/stderr"
        bad = 1
      }
    }
    exit bad
  }
' "$TEMPLATE" > "$tmp"

mv "$tmp" "$OUTPUT"
chmod 600 "$OUTPUT"
trap - EXIT

echo "Generated $OUTPUT with new random secrets (not printed)."
echo "Next: docker compose --env-file .env -f infra/docker-compose.yml up -d"
