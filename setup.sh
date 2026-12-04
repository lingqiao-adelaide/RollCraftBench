#!/usr/bin/env bash
# Installs everything this folder needs, on macOS or Linux (e.g. Ubuntu). Run it again after copying the
# folder to another machine: node_modules and agent/.venv hold platform-specific binaries.
#   Needs: Node.js >= 20 (https://nodejs.org or nvm), Python >= 3.10.
set -euo pipefail
cd "$(dirname "$0")"

node -e 'const [maj] = process.versions.node.split("."); if (+maj < 20) { console.error(`Node ${process.versions.node} is too old: need 20+`); process.exit(1); }'

echo "== Environment server (env/)"
rm -rf env/node_modules
(cd env && npm ci --no-audit --no-fund)

echo "== Agent (agent/.venv)"
PY=${PYTHON:-python3}
rm -rf agent/.venv
"$PY" -m venv agent/.venv
agent/.venv/bin/pip install -q --upgrade pip
agent/.venv/bin/pip install -q -r agent/requirements.txt

echo "== Check: replay the bundled levels through the function-call interface"
(cd env && npm run -s verify) | grep -E "won\.|fidelity"

cat <<'MSG'

Ready.
  Start the environment + UI:   cd env && npm start        (http://127.0.0.1:8765)
  Run an agent:                 agent/.venv/bin/python agent/run_agent.py --level bundled:tut-03
MSG
