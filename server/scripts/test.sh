#!/usr/bin/env bash
#
# Контур A: тесты, которым не нужна модель. Запуск:
#
#   cd server && ./scripts/test.sh [node --test флаги]
#
# Раннер - встроенный в Node 20 (node --test) поверх ts-node: jest в зависимостях
# нет, а добавление npm-зависимости - решение человека (см. plans/memory-mode-log.md).
#
# --test-concurrency=1: файлы тестов делят одну базу в ./test/.run, поэтому
# идут последовательно - иначе два процесса пишут в один файл одновременно.
# Тестам нельзя иметь глобальных подсчётов по таблицам: только в границах своего
# чата/факта.
#
# Тесты поднимают config/database, то есть открывают ./hometavern.db в текущем
# каталоге. Поэтому бег они ведут в отдельном каталоге с пустой базой: боевая
# база не должна ни читать, ни писать от тестов. Повторный запуск проверяет
# идемпотентность миграций - база каждый раз создаётся заново, а миграции
# выполняются в том же порядке, что при обычном старте приложения.

set -euo pipefail

SERVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${SERVER_DIR}/test/.run"

REQUIRED_NODE_MAJOR=20
CURRENT_NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${CURRENT_NODE_MAJOR}" != "${REQUIRED_NODE_MAJOR}" ]; then
  echo "Нужен Node ${REQUIRED_NODE_MAJOR}.x (better-sqlite3 собран под NODE_MODULE_VERSION 115), сейчас $(node -v)." >&2
  echo "fnm use ${REQUIRED_NODE_MAJOR}  # или возьмите node из ~/.local/share/fnm/node-versions" >&2
  exit 1
fi

rm -rf "${RUN_DIR}"
mkdir -p "${RUN_DIR}"
: > "${RUN_DIR}/hometavern.db"

cd "${RUN_DIR}"
TS_NODE_PROJECT="${SERVER_DIR}/tsconfig.json" exec node \
  --require "${SERVER_DIR}/node_modules/ts-node/register/transpile-only.js" \
  --test-concurrency=1 --test "${SERVER_DIR}"/test/*.test.ts "$@"
