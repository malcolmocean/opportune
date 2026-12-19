#!/bin/bash
# Run one step of the demo seed (scripts/seed-google-demo.js) on the STAGING node.
# Usage: docs/google-verification/seed.sh start|plans|join|status   [IP=157.230.169.110]
# It shows the lines after "== demo seed"; the node's own log lines before that are dropped.
set -eu
STEP=${1:?start | plans | join | status}
case "$STEP" in start|plans|join|status) ;; *) echo "steps: start | plans | join | status" >&2; exit 1;; esac
IP=${IP:-157.230.169.110}
ssh root@$IP "cd /opt/opportune-staging && sudo -u opportune node --env-file=.env scripts/seed-google-demo.js $STEP 2>/dev/null" | sed -n '/== demo seed/,$p'
