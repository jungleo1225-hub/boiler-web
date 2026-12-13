#!/data/data/com.termux/files/usr/bin/bash
# 서버 실행 + 자동 재시작 래퍼. 업데이트 버튼이 서버를 종료하면 자동으로 다시 켜집니다.
cd "$(dirname "$0")"
termux-wake-lock 2>/dev/null || true
while true; do
  node server.js
  echo "서버 종료됨 — 2초 후 재시작…"
  sleep 2
done
