#!/data/data/com.termux/files/usr/bin/bash
# 서버 실행 + 자동 재시작 래퍼. 업데이트 버튼이 서버를 종료하면 자동으로 다시 켜집니다.
cd "$(dirname "$0")"
termux-wake-lock 2>/dev/null || true
while true; do
  # boot.log 가 너무 커지면(크래시 폭주 등) 잘라서 저장공간 보호 (5MB 초과 시)
  if [ -f boot.log ] && [ "$(wc -c < boot.log 2>/dev/null || echo 0)" -gt 5000000 ]; then : > boot.log; fi
  # 이미 다른 인스턴스가 8787 을 쓰고 있으면 중복 실행 안 함 (포트충돌·로그 도배 방지)
  if command -v curl >/dev/null 2>&1 && curl -s -o /dev/null --max-time 2 http://localhost:8787/api/version; then
    sleep 5; continue
  fi
  node server.js
  echo "서버 종료됨 — 2초 후 재시작…"
  sleep 2
done
