#!/bin/bash
# Наблюдатель: коммитит только после 3 минут «тишины» в рабочей директории

INTERVAL=15            # как часто проверять (сек)
QUIET_PERIOD=180       # 3 минуты тишины перед коммитом
AUTOCOMMIT="./autocommit.sh"

LAST_SNAPSHOT=""
LAST_CHANGE_TS=0

# Функция снимает «отпечаток» текущего состояния: структура diff
take_snapshot() {
    {
        git status --porcelain=v1
        git diff
        git diff --cached
    } 2>/dev/null | md5sum | cut -d' ' -f1
}

echo "👀 Наблюдаю за изменениями (порог тишины: ${QUIET_PERIOD}s)..."

while true; do
    # Есть ли вообще что-то незакоммиченное?
    if [ -z "$(git status --porcelain)" ]; then
        LAST_SNAPSHOT=""
        LAST_CHANGE_TS=0
        sleep "$INTERVAL"
        continue
    fi

    CURRENT_SNAPSHOT=$(take_snapshot)

    if [ "$CURRENT_SNAPSHOT" != "$LAST_SNAPSHOT" ]; then
        # Изменения появились или обновились — сбрасываем таймер
        LAST_SNAPSHOT="$CURRENT_SNAPSHOT"
        LAST_CHANGE_TS=$(date +%s)
        echo "📝 $(date '+%H:%M:%S') — изменения зафиксированы, таймер сброшен"
    else
        # Структура diff не меняется — проверяем, сколько уже «тихо»
        NOW=$(date +%s)
        ELAPSED=$((NOW - LAST_CHANGE_TS))

        if [ "$ELAPSED" -ge "$QUIET_PERIOD" ]; then
            echo "⏰ $(date '+%H:%M:%S') — ${ELAPSED}s тишины, запускаю autocommit.sh"
            "$AUTOCOMMIT"
            RC=$?
            if [ "$RC" -ne 0 ]; then
                echo "⚠️  autocommit.sh завершился с ошибкой (код $RC)"
            fi
            LAST_SNAPSHOT=""
            LAST_CHANGE_TS=0
        fi
    fi

    sleep "$INTERVAL"
done