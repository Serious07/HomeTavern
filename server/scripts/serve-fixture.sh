#!/usr/bin/env bash
#
# Запуск сервера против НЕ боевой базы: копий фикстуры или копии живой базы.
#
#   cd server && ./scripts/serve-fixture.sh                      # фикстура test/fixture.db
#   ./scripts/serve-fixture.sh --from-live                       # копия живой базы
#   ./scripts/serve-fixture.sh --fresh --from-live               # пересоздать копию
#   ./scripts/serve-fixture.sh /path/to/fixture.db
#
# Причина: config/database.ts открывает файл 'hometavern.db' относительно
# текущего каталога (DATABASE_PATH из .env не используется). Поэтому достаточно
# запустить сервер из каталога со своей базой - код и .env берутся из server/.
# Живая база при --from-live читается один раз для копирования и больше не
# открывается; режим «Память» пишет только в копию.
#
# Каталоги прогонов: ~/ht-test/<метка>/hometavern.db (вне репозитория).

set -euo pipefail

SERVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="${HOME}/ht-test"

REQUIRED_NODE_MAJOR=20
CURRENT_NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${CURRENT_NODE_MAJOR}" != "${REQUIRED_NODE_MAJOR}" ]; then
  echo "Нужен Node ${REQUIRED_NODE_MAJOR}.x (better-sqlite3 собран под NODE_MODULE_VERSION 115), сейчас $(node -v)." >&2
  exit 1
fi

FROM_LIVE=0
FRESH=0
SOURCE=""
for arg in "$@"; do
  case "${arg}" in
    --from-live) FROM_LIVE=1 ;;
    --fresh) FRESH=1 ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) SOURCE="${arg}" ;;
  esac
done

if [ "${FROM_LIVE}" = "1" ]; then
  SOURCE="${SERVER_DIR}/hometavern.db"
  LABEL="live-copy"
elif [ -z "${SOURCE}" ]; then
  SOURCE="${SERVER_DIR}/test/fixture.db"
  LABEL="fixture"
else
  LABEL="$(basename "${SOURCE}" | sed 's/\.db$//')"
fi

if [ ! -f "${SOURCE}" ]; then
  echo "Нет исходной базы: ${SOURCE}" >&2
  echo "Соберите фикстуру: ./scripts/make-fixture.sh" >&2
  exit 1
fi

RUN_DIR="${TEST_ROOT}/${LABEL}"
TARGET_DB="${RUN_DIR}/hometavern.db"

if [ "$(cd "$(dirname "${SOURCE}")" && pwd)/$(basename "${SOURCE}")" = "${SERVER_DIR}/hometavern.db" ] && [ "${FROM_LIVE}" = "0" ]; then
  echo "Отказ: ${SOURCE} - это живая база приложения. Возьмите --from-live, чтобы работать с её копией." >&2
  exit 1
fi

mkdir -p "${RUN_DIR}"

if [ -f "${TARGET_DB}" ] && [ "${FRESH}" = "0" ]; then
  echo "Использую существующую копию: ${TARGET_DB} (--fresh - пересоздать)"
else
  echo "Копирую ${SOURCE} -> ${TARGET_DB}"
  cp "${SOURCE}" "${TARGET_DB}"
  rm -f "${TARGET_DB}-wal" "${TARGET_DB}-shm"
fi

echo "Каталог прогона: ${RUN_DIR}"
echo "В браузере вход под своими данными (копия живой базы) или fixture/fixture (фикстура)."
echo "Живой сервер на том же порту будет конфликтовать - либо остановите его."

cd "${RUN_DIR}"
# Каталог прогона лежит вне репозитория, поэтому ts-node-dev не находит
# tsconfig.json над собой и берёт дефолтные опции (module NodeNext) - сборка
# падает с TS5109. Указываем конфиг сервера явно, как в test.sh: база при этом
# открывается из текущего каталога (копия), а не из серверного - изоляция сохраняется.
TS_NODE_PROJECT="${SERVER_DIR}/tsconfig.json" exec "${SERVER_DIR}/node_modules/.bin/ts-node-dev" --respawn --transpile-only "${SERVER_DIR}/src/index.ts"
