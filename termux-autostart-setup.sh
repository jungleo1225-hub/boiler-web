#!/data/data/com.termux/files/usr/bin/sh
# Termux 를 "열면" 서버가 자동 실행되게 설정 (플러그인 불필요).
# 재부팅 후 Termux 아이콘을 한 번만 탭하면 서버가 뜹니다.
# 사용:  cd ~/boiler-web && bash termux-autostart-setup.sh   (한 번만)

MARK_START="# >>> boiler autostart >>>"
if grep -q "$MARK_START" ~/.bashrc 2>/dev/null; then
  echo "이미 설정돼 있어요. (중복 추가 안 함)"
else
  cat >> ~/.bashrc << 'EOF'

# >>> boiler autostart >>>
# 서버가 안 돌고 있을 때만, Termux 를 열면 자동 실행.
# 잠깐 끄고 일반 쉘만 쓰려면:  export BOILER_NO_AUTOSTART=1  후 새 세션 열기
if [ -z "$BOILER_NO_AUTOSTART" ] && ! pgrep -f "node server.js" >/dev/null 2>&1; then
  termux-wake-lock 2>/dev/null || true
  cd ~/boiler-web && bash run.sh
fi
# <<< boiler autostart <<<
EOF
  echo "✅ 설정 완료!"
fi

echo ""
echo "이제 재부팅 후 Termux 아이콘을 한 번 탭하면 서버가 자동으로 켜집니다."
echo "명령어를 치고 싶을 땐 새 세션을 열면 (서버가 이미 돌고 있을 때) 일반 쉘이 나옵니다."
echo ""
echo "⚠️  삼성폰: 설정 > 앱 > Termux > 배터리 > '제한 없음' 으로 바꿔두세요."
echo "    (안 하면 화면 꺼진 뒤 폰이 Termux 를 종료시킬 수 있어요)"
