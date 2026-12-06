#!/usr/bin/env bash
# Download the official Caddy binary for this platform (gitignored).
# Idempotent: skips if a working caddy binary already exists.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -x ./caddy ]; then
  echo "caddy already present: $(./caddy version 2>/dev/null | head -1)"
  exit 0
fi

case "$(uname -s)" in
  Linux)  OS=linux ;;
  Darwin) OS=mac ;;
  *) echo "Unsupported OS: $(uname -s). Install Caddy manually: https://caddyserver.com/download" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "Unsupported arch: $(uname -m)" >&2; exit 1 ;;
esac

# Pin the version. "Latest" via the GitHub releases API is the wrong default for
# CI: unauthenticated API calls are rate-limited per egress IP (60/hr), and CI
# runners share those IPs, so "latest" intermittently resolves to nothing and
# the whole gate fails for a reason unrelated to the PR. A pinned tag is
# deterministic, reproducible, and needs no API call. Bump CADDY_VERSION to
# upgrade (the local binary, if present and runnable, is still honoured first).
CADDY_VERSION="${CADDY_VERSION:-v2.11.9}"
echo "Downloading Caddy $CADDY_VERSION ($OS/$ARCH)..."
curl -sL -o caddy.tar.gz "https://github.com/caddyserver/caddy/releases/download/${CADDY_VERSION}/caddy_${CADDY_VERSION#v}_${OS}_${ARCH}.tar.gz"
tar -xzf caddy.tar.gz caddy
rm caddy.tar.gz
chmod +x caddy
echo "Installed: $(./caddy version)"
