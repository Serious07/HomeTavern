#!/usr/bin/env bash
#
# Сборка синтетической базы для проверки режима «Память» (§13 старт-записки).
#
#   cd server && ./scripts/make-fixture.sh [--messages 100000] [--out path] [--force]
#
# Живая база server/hometavern.db не открывается на запись: из неё только
# mode=ro копируется таблица llm_connections, чтобы фикстура была годна к
# UI-проверке с реальной моделью (--no-live-connections - если не надо).

set -euo pipefail

SERVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

REQUIRED_NODE_MAJOR=20
CURRENT_NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${CURRENT_NODE_MAJOR}" != "${REQUIRED_NODE_MAJOR}" ]; then
  echo "Нужен Node ${REQUIRED_NODE_MAJOR}.x (better-sqlite3 собран под NODE_MODULE_VERSION 115), сейчас $(node -v)." >&2
  exit 1
fi

cd "${SERVER_DIR}"
export TS_NODE_PROJECT="${SERVER_DIR}/tsconfig.json"
exec node \
  --require "${SERVER_DIR}/node_modules/ts-node/register/transpile-only.js" \
  "${SERVER_DIR}/scripts/make-fixture.ts" "$@"
