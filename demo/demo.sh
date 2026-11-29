#!/usr/bin/env bash
# Reproduces the README demo with no microphone, no browser and no Gemini key (so no API cost):
# test/fake-gemini.mjs stands in for Gemini Live and test/fake-browser.mjs plays the call page,
# "saying" each answer as if it came from the microphone. Everything else is the real charla.
# Needs Node 22+. Uses a throwaway HOME (mktemp, deleted on exit) and ports 4598-4599.
set -euo pipefail
R="$(cd "$(dirname "$0")/.." && pwd)"
node "$R/lib/node-check.mjs"
D="$(mktemp -d "${TMPDIR:-/tmp}/charla-demo.XXXXXX")"
export HOME="$D" XDG_CONFIG_HOME="$D/config" XDG_DATA_HOME="$D/data" CHARLA_PORT=4599
charla() { node "$R/charla.mjs" "$@"; }
cleanup() {
  kill "${WAIT_PID:-}" "${GEMINI_PID:-}" "${SERVER_PID:-}" 2>/dev/null || true
  wait 2>/dev/null || true
  rm -rf "$D"
}
trap cleanup EXIT

FAKE_GEMINI_PORT=4598 node "$R/test/fake-gemini.mjs" > "$D/gemini.log" &
GEMINI_PID=$!
GEMINI_API_KEY=not-a-real-key CHARLA_GEMINI_URL=ws://127.0.0.1:4598/live \
  node "$R/charla.mjs" serve > "$D/serve.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 50); do curl -fs http://127.0.0.1:4599/health > /dev/null 2>&1 && break; sleep 0.1; done

cd "$D"
cat > questions.json <<'JSON'
["Which city should the site target first?", "What is the budget?", "Anything I should avoid?"]
JSON
echo '$ cat questions.json'
cat questions.json
echo
echo '$ charla ask questions.json --no-open'
charla ask questions.json --no-open | tee ask.out
ID="$(sed -n 's/^id: //p' ask.out)"
echo
echo '$ charla wait "$ID" &   # the agent waits in the background'
charla wait "$ID" > wait.out &
WAIT_PID=$!
sleep 0.3
echo
echo '# (the person opens the url and presses Call; here a script plays the page)'
node "$R/test/fake-browser.mjs" "http://127.0.0.1:4599" "$ID" \
  "Valencia, then Madrid." "About two thousand euros." "No stock photos, please." \
  | sed 's/^/  /'
wait "$WAIT_PID"
echo
echo '# what the agent gets back, word for word:'
cat wait.out
