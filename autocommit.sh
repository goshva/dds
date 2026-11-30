#!/bin/bash
set -e   # авто-выход при любой ошибке

# Формируем сообщение с текущей датой/временем
COMMIT_MSG="Automated commit: $(date '+%Y-%m-%d %H:%M:%S')"

git add .
git commit -m "$COMMIT_MSG"
git push

# Показываем ТОЛЬКО последний коммит и выходим
git log -1 --stat

exit 0