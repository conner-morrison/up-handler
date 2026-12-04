#!/bin/sh
# Usage:
#   bridge/ctl.sh cmd '{"type":"click","target":"the green Apply now button"}'
#   bridge/ctl.sh answer img-1732600000000 "The Apply button is at the top right."
#
# Commands (JSON "type"), run in the linked tab while the extension is running or teaching:
#   navigate {url} | click {x,y | target, confirm} | type {text | target,text} | scroll {y | to: top|bottom}
#   wait {ms} | pointer {x,y,hide} | screenshot | scrollCapture {max} | analyze {question}
#   Screen reading (extension/screen.js) — pages are read from screenshots only, reports land in
#   bridge/data/reports/<id>-json.json:
#   look {task, fields?, key?, what?, from?, absent?} | proposals | spots {forget} | requeue {seqs, body?} | markSent {seq, proposalUrl, connects}
# Clicks on Send for N Connects / Withdraw / Save / Set bid are refused unless "confirm": true.
ENV="$(dirname "$0")/../.env"
[ -f "$ENV" ] && . "$ENV"
B=http://${BRIDGE_HOST:-127.0.0.1}:${BRIDGE_PORT:-8765}
case "$1" in
  cmd)    curl -s -X POST "$B/cmd" -H 'content-type: application/json' -d "$2" ;;
  answer) python3 -c 'import json,sys; print(json.dumps({"id":sys.argv[1],"answer":sys.argv[2]}))' "$2" "$3" \
            | curl -s -X POST "$B/answer" -H 'content-type: application/json' -d @- ;;
  *)      sed -n '2,13p' "$0" ;;
esac
echo
