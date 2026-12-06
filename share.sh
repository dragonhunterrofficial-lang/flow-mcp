#!/usr/bin/env bash
# Build a shareable copy of flow-mcp: source only, no session, no output,
# no dev debris. The recipient signs in with their own Google account.
set -euo pipefail
cd "$(dirname "$0")"

OUT=dist/flow-mcp-share.tar.gz
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/flow-mcp"
cp -r src "$STAGE/flow-mcp/"
cp package.json README.md .gitignore "$STAGE/flow-mcp/"
[ -f sync-cookies.sh ] && cp sync-cookies.sh "$STAGE/flow-mcp/"

# Belt and braces: refuse to pack anything that holds a session or a secret.
LEAKS=$(find "$STAGE" \( -name '*.sqlite*' -o -name 'cookies.json' -o -name 'logins.json' \
  -o -name 'key[34].db' -o -name 'prefs.js' -o -name '.env*' -o -name '*.pem' \
  -o -name 'sessionstore*' \) -print)
if [ -n "$LEAKS" ]; then
  echo "REFUSING TO PACK — session/secret files found:" >&2
  echo "$LEAKS" >&2
  exit 1
fi

mkdir -p dist
tar -czf "$OUT" -C "$STAGE" flow-mcp

echo "built $OUT ($(du -h "$OUT" | cut -f1))"
tar -tzf "$OUT" | sed 's/^/  /'
