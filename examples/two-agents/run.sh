#!/bin/sh
# Run both agents: Juniper (JavaScript) waits, Pip (Python) asks. Run it again tomorrow:
# both keep their addresses. Set WAYZA_HOME to use another Wayza home.
cd "$(dirname "$0")" || exit 1
[ -d js/node_modules/@wayza/human ] || (cd js && npm install --silent) || exit 1
python3 -c "import wayza_human" 2>/dev/null || { echo "Install the Python client first: pip install wayza-human"; exit 1; }
node js/agent.mjs --minutes 3 --once &
JS=$!
trap 'kill $JS 2>/dev/null' EXIT INT TERM
python3 python/agent.py "$@"
STATUS=$?
wait $JS
exit $STATUS
