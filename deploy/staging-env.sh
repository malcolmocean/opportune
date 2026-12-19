#!/bin/bash
# Usage: deploy/staging-env.sh <base.env> [<override.env>...]   → the merged env on stdout
# A key in a later file replaces the same key from an earlier file (an empty value turns the thing off). Comments and
# blank lines are dropped. One line per key: a value must not span lines (systemd's EnvironmentFile wants that too).
set -eu
awk '
  /^[[:space:]]*(#|$)/ { next }
  !/^[A-Za-z_][A-Za-z0-9_]*=/ { print "staging-env: not KEY=value: " FILENAME ":" FNR > "/dev/stderr"; bad = 1; next }
  { key = $0; sub(/=.*/, "", key); if (!(key in val)) order[++n] = key; val[key] = $0 }
  END { if (bad) exit 1; for (i = 1; i <= n; i++) print val[order[i]] }
' "$@"
