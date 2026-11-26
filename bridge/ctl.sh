#!/bin/sh
# Usage:
#   bridge/ctl.sh cmd '{"type":"click","text":"Submit"}'
#   bridge/ctl.sh answer img-1732600000000 "The Apply button is at the top right."
#
# Commands (JSON "type"), run in the linked tab while the extension is running:
#   navigate {url} | click {text|selector, exact, confirm} | type {selector, text} | scroll {y|selector}
#   wait {ms} | waitFor {text|selector} | pointer {x,y,hide} | screenshot | scrollCapture {max}
#   scan | text | analyze {question}
#   Upwork knowledge (extension/upwork-page.js), reports land in bridge/data/reports/<id>-json.json:
#   detect | extract | collectProposals | page {n} | nextPage
#   setField {selector, value} | fixedMode {mode: project|milestone} | select {question, option?}
#   fillProposal {bid | hourlyRate, duration, coverLetter, answers: [...], fixedMode}   (never submits)
# Clicks on Send for N Connects / Withdraw / Save / Set bid are refused unless "confirm": true.
ENV="$(dirname "$0")/../.env"
[ -f "$ENV" ] && . "$ENV"
B=http://${BRIDGE_HOST:-127.0.0.1}:${BRIDGE_PORT:-8765}
case "$1" in
  cmd)    curl -s -X POST "$B/cmd" -H 'content-type: application/json' -d "$2" ;;
  answer) python3 -c 'import json,sys; print(json.dumps({"id":sys.argv[1],"answer":sys.argv[2]}))' "$2" "$3" \
            | curl -s -X POST "$B/answer" -H 'content-type: application/json' -d @- ;;
  *)      sed -n '2,14p' "$0" ;;
esac
echo
