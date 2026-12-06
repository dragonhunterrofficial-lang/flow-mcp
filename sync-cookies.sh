#!/bin/bash
# Copy a signed-in Flow session from your normal Firefox profile into the one
# this tool drives. Run it once, or again if Google rotates the session.
# Detects the profile automatically — no machine-specific paths.
set -euo pipefail
DST=${FLOW_PROFILE:-$HOME/.flow-firefox-profile}

# Find the profile that actually holds cookies. Prefer the default-release,
# then anything with a cookies.sqlite, else define FLOW_SOURCE_PROFILE.
candidates=()
for root in "$HOME/.mozilla/firefox" "$HOME/snap/firefox/common/.mozilla/firefox"; do
  [ -d "$root" ] || continue
  while IFS= read -r f; do candidates+=("$(dirname "$f")"); done < <(find "$root" -maxdepth 2 -name cookies.sqlite 2>/dev/null)
done

SRC=${FLOW_SOURCE_PROFILE:-}
if [ -z "$SRC" ] && [ ${#candidates[@]} -gt 0 ]; then
  SRC=$(printf '%s\n' "${candidates[@]}" | grep -E 'default-release' | head -1 || true)
  [ -z "$SRC" ] && SRC=${candidates[0]}
fi

if [ -z "$SRC" ] || [ ! -f "$SRC/cookies.sqlite" ]; then
  echo "No signed-in Firefox profile found." >&2
  echo "Either sign in directly:" >&2
  echo "  firefox --profile $DST https://flow.google.com/" >&2
  echo "or point at your profile:" >&2
  echo "  FLOW_SOURCE_PROFILE=~/.mozilla/firefox/xxxx.default-release $0" >&2
  exit 1
fi

echo "source profile: $SRC"
mkdir -p "$DST"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

cp -f "$SRC/cookies.sqlite" "$TMP/" 2>/dev/null || true
cp -f "$SRC/cookies.sqlite-wal" "$TMP/" 2>/dev/null || true
python3 - "$TMP/cookies.sqlite" "$DST/cookies.sqlite" <<'PY'
import sqlite3, sys
s = sqlite3.connect(sys.argv[1]); d = sqlite3.connect(sys.argv[2])
s.backup(d); d.close(); s.close()
PY
for f in key4.db cert9.db; do [ -f "$SRC/$f" ] && cp -f "$SRC/$f" "$DST/"; done

echo "cookies synced: $(python3 -c "
import sqlite3
c = sqlite3.connect('$DST/cookies.sqlite')
print(c.execute(\"select count(*) from moz_cookies where name='SID' and host='.google.com'\").fetchone()[0], 'SID')")"
