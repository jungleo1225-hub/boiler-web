#!/data/data/com.termux/files/usr/bin/sh
# 폰 재부팅 자동 실행 설정 (Termux:Boot)
# Termux에서 한 번만 실행:  cd ~/boiler-web && bash termux-boot-setup.sh
# 사전조건: 플레이스토어에서 "Termux:Boot" 앱 설치 후 한 번 실행해 둘 것.

set -e
mkdir -p ~/.termux/boot

cat > ~/.termux/boot/start-boiler.sh << 'EOF'
#!/data/data/com.termux/files/usr/bin/sh
# 부팅 시 보일러 웹앱 자동 실행
termux-wake-lock 2>/dev/null || true
cd ~/boiler-web && bash run.sh >> ~/boiler-web/boot.log 2>&1
EOF

chmod +x ~/.termux/boot/start-boiler.sh

echo "✅ 자동 실행 설정 완료!"
echo "   재부팅하면 ~/boiler-web/run.sh 가 자동으로 실행됩니다."
echo ""
echo "⚠️  아직 두 가지 확인하세요:"
echo "   1) 'Termux:Boot' 앱을 한 번이라도 실행해 두었는지"
echo "   2) 휴대폰 설정 > 앱 > Termux > 배터리 > '제한 없음'(최적화 제외)"
echo ""
echo "테스트: 폰을 재부팅한 뒤 크롬에서 localhost:8787 이 열리면 성공."
