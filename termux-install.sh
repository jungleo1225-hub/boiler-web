#!/data/data/com.termux/files/usr/bin/bash
# 코맥스 난방 웹앱 - Termux 설치 스크립트
# 폰 Termux에서 한 줄씩 또는 bash termux-install.sh 로 실행
set -e
echo "== 1) nodejs + 알림(termux-api) 설치 =="
pkg update -y
pkg install -y nodejs termux-api
echo "   (알림을 받으려면 플레이스토어/F-Droid에서 'Termux:API' 앱도 설치하세요)"

echo "== 2) 앱 파일 복사 (공유저장소 Download에서) =="
SRC="$HOME/storage/shared/Download/boiler-web"
if [ ! -d "$SRC" ]; then
  echo "!! $SRC 가 없습니다. 먼저 'termux-setup-storage'를 실행해 저장소 권한을 허용하세요."
  exit 1
fi
rm -rf "$HOME/boiler-web"
cp -r "$SRC" "$HOME/boiler-web"

echo "== 3) 화면 꺼져도 유지되도록 wake-lock =="
termux-wake-lock || true

echo "== 설치 완료! 아래로 실행하세요 =="
echo "  cd ~/boiler-web && node server.js"
echo "실행 후 폰 브라우저에서 http://localhost:8787 접속"
