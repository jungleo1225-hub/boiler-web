// Commax 난방 web app: serves UI + API, runs the repeat scheduler server-side.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const commax = require('./commax');

const PORT = process.env.PORT || 8787;
const SCHED_FILE = path.join(__dirname, 'schedule.json');
const LOG_FILE = path.join(__dirname, 'server.log');

// ---- schedule state (persisted) ----
// { enabled, intervalMin, durationMin, orders:[...], anchor: epoch ms of cycle start, phase:'idle'|'running' }
let sched = loadSched();
function loadSched() {
  try {
    const s = JSON.parse(fs.readFileSync(SCHED_FILE, 'utf8'));
    if (s.offset == null) s.offset = 2;
    if (!s.savedTemps) s.savedTemps = {};
    if (!s.notify) s.notify = { enabled: false, thresholdMin: 30, repeatMin: 30, onFire: false, ntfyTopic: '' };
    if (s.notify.onFire == null) s.notify.onFire = false;
    if (s.notify.ntfyTopic == null) s.notify.ntfyTopic = '';
    if (!s.autoStop) s.autoStop = { enabled: false, hour: 7 };
    if (!s.weekly) s.weekly = { enabled: false, rules: [] };
    if (!s.timers) s.timers = {};
    if (!s.usage) s.usage = {};
    if (!Array.isArray(s.oneshots)) s.oneshots = [];
    return s;
  } catch {
    return { enabled: false, intervalMin: 240, durationMin: 20, offset: 2, orders: [], anchor: 0, phase: 'idle', savedTemps: {}, notify: { enabled: false, thresholdMin: 30, repeatMin: 30, onFire: false, ntfyTopic: '' }, autoStop: { enabled: false, hour: 7 }, weekly: { enabled: false, rules: [] }, timers: {}, usage: {}, oneshots: [] };
  }
}
function saveSched() { fs.writeFileSync(SCHED_FILE, JSON.stringify(sched, null, 2)); }

function log(...a) {
  const line = new Date().toLocaleString('ko-KR') + ' ' + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  // 파일 기록 먼저 (가장 중요). 콘솔은 맨 뒤에서 따로 — stdout 이 깨져도(EPIPE) log() 가 절대 안 터지게.
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
    if (Math.random() < 0.03) { // 가끔 크기 제한: 200KB 넘으면 뒤쪽 100KB만 유지
      const st = fs.statSync(LOG_FILE);
      if (st.size > 200000) fs.writeFileSync(LOG_FILE, fs.readFileSync(LOG_FILE, 'utf8').slice(-100000));
    }
  } catch { /* 로그 파일 실패는 무시 */ }
  try { console.log(line); } catch { /* stdout 깨짐(EPIPE 등) 무시 */ }
}

// 전역 안전망: 어떤 에러로도 프로세스가 죽지 않게(난방 제어기는 계속 떠 있어야 함). 로그만 남김.
process.on('uncaughtException', (e) => { try { log('‼️ uncaughtException:', (e && e.stack) || (e && e.message) || String(e)); } catch {} });
process.on('unhandledRejection', (e) => { try { log('‼️ unhandledRejection:', (e && e.stack) || (e && e.message) || String(e)); } catch {} });

// ---- scheduler engine ----
let tickTimer = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 가동 시작: 각 방 현재 온도를 읽어 +offset 도로 올려 보일러가 실제로 돌게 함.
// 온도를 올리면 전원이 자동으로 켜지지만, 확실히 하려고 전원 ON도 보냄 (마지막 동작=켜짐).
// 반환: true = 보일러에 연결돼 명령을 적용함 / false = 연결 실패(호출부가 재시도해야 함)
async function runOn(orders, offset, silent = false) {
  const all = await commax.listBoilers().catch(() => []);
  if (!all.length) return false; // 보일러 연결 안 됨 → 적용 못 함
  const names = [], details = [];
  for (const o of orders) {
    const b = all.find((x) => x.order === o);
    if (!b) continue;
    const target = Math.max(10, Math.min(40, b.current + offset));
    await commax.setBoiler(b, 'temp', target).catch(() => {});
    await sleep(800);
    await commax.setBoiler(b, 'power', true).catch(() => {});
    log(`방 ${o} 가동 시작: 현재 ${b.current}℃ → 설정 ${target}℃, 전원 ON`);
    names.push(b.zoneName); details.push(`${b.zoneName} ${b.current}→${target}℃`);
  }
  saveSched();
  if (!silent && details.length && sched.notify && sched.notify.onFire) {
    sendNotification('🔥 난방 가동 시작', `${details.join(', ')} 데우기 시작`, 'boiler-fire');
  }
  return true;
}

// 가동 종료(쉬는 구간): 전원은 끄지 않고 현재보다 2도 낮게 설정 → 보일러는 안 돌지만
// 전원이 켜져 있어 한파 때 동파 방지. (전원 OFF는 수도관 동결 위험이 있어 피함)
const IDLE_DROP = 2;
// 반환: true = 적용함 / false = 보일러 연결 실패(재시도 필요)
async function runOff(orders, silent = false) {
  const all = await commax.listBoilers().catch(() => []);
  if (!all.length) return false; // 보일러 연결 안 됨 → 온도 못 내림, 재시도해야 함
  const names = [], details = [];
  for (const o of orders) {
    const b = all.find((x) => x.order === o);
    if (!b) continue;
    const target = Math.max(10, Math.min(40, b.current - IDLE_DROP));
    await commax.setBoiler(b, 'temp', target).catch(() => {});
    await sleep(300);
    await commax.setBoiler(b, 'power', true).catch(() => {}); // 전원 유지(동파 방지)
    log(`방 ${o} 쉬는 구간: 현재 ${b.current}℃ → 설정 ${target}℃, 전원 유지`);
    names.push(b.zoneName); details.push(`${b.zoneName} ${b.current}→${target}℃`);
  }
  if (!silent && details.length && sched.notify && sched.notify.onFire) {
    sendNotification('💤 난방 온도 낮춤', `${details.join(', ')} 쉬기 (전원 유지)`, 'boiler-rest');
  }
  return true;
}

// ---- 주간(요일·시간) 스케줄 엔진 ----
const weeklyState = {};     // order -> 'on<offset>' | 'idle' (마지막으로 적용한 상태)
let weeklyOwned = new Set(); // 지금 주간 스케줄이 관리 중인 방들 (반복예약이 건드리지 않도록)
const nowMin = (d) => d.getHours() * 60 + d.getMinutes();
const toMin = (s) => { const [h, m] = String(s || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };

async function weeklyTick(silent = false) {
  const w = sched.weekly;
  if (!w || !w.enabled || !Array.isArray(w.rules) || !w.rules.length) {
    weeklyOwned = new Set();
    for (const k of Object.keys(weeklyState)) delete weeklyState[k];
    return;
  }
  const now = new Date();
  const dow = now.getDay();   // 0=일 .. 6=토
  const cur = nowMin(now);
  const covered = new Set();
  const desired = {};         // order -> offset(가동) 또는 -1(저온 유지)
  for (const r of w.rules) {
    if (!Array.isArray(r.orders) || !r.orders.length) continue;
    if (!Array.isArray(r.days) || !r.days.includes(dow)) continue;
    const s = toMin(r.start), e = toMin(r.end);
    const inWin = s === e ? false : (s < e ? (cur >= s && cur < e) : (cur >= s || cur < e));
    for (const o of r.orders) { covered.add(o); if (!(o in desired)) desired[o] = -1; }
    if (!inWin) continue;
    let fire = true;
    if (r.mode === 'cycle') {
      let into = cur - s; if (into < 0) into += 1440;
      const cyc = Math.max(5, parseInt(r.intervalMin, 10) || 240);
      const du = Math.max(1, parseInt(r.durationMin, 10) || 20);
      fire = (into % cyc) < du;
    }
    if (fire) {
      const off = Math.max(0, Math.min(5, r.offset == null ? 2 : r.offset));
      for (const o of r.orders) desired[o] = Math.max(desired[o], off);
    }
  }
  weeklyOwned = covered;
  for (const o of covered) {
    try {
      const want = desired[o] >= 0 ? 'on' + desired[o] : 'idle';
      if (weeklyState[o] !== want) {
        const ok = desired[o] >= 0 ? await runOn([o], desired[o], silent) : await runOff([o], silent);
        if (ok) weeklyState[o] = want; // 적용 성공했을 때만 상태 확정 (실패 시 다음 틱 재시도)
      }
    } catch (e) { log('주간 방 처리 실패', o, e.message); } // 한 방 실패가 다른 방을 막지 않게
  }
  for (const k of Object.keys(weeklyState)) if (!covered.has(+k)) delete weeklyState[k];
}

// 방별 일회성 타이머: 정해진 시각이 되면 그 방 전원을 끈다 (반복/주간과 별개)
async function timerTick(silent = false) {
  if (!sched.timers || !Object.keys(sched.timers).length) return;
  const nowMs = Date.now();
  const due = Object.keys(sched.timers).filter((k) => nowMs >= sched.timers[k]);
  if (!due.length) return;
  for (const k of due) {
    const ok = await runOff([+k], silent); // 전원은 유지하고 현재-2도로 낮춤 (동파방지)
    if (!ok) continue; // 보일러 연결 안 됨 → 타이머 유지하고 다음 틱 재시도
    log(`방 ${k} 타이머 종료: 현재-${IDLE_DROP}도 (전원 유지)`);
    delete sched.timers[k];
  }
  saveSched();
}

// 원탭 루틴: 예약 시각에 1회 가동 → durationMin 뒤 자동 쉼(타이머 재사용)
async function oneshotTick(silent = false) {
  if (!Array.isArray(sched.oneshots) || !sched.oneshots.length) return;
  const now = Date.now();
  const due = sched.oneshots.filter((r) => now >= r.atMs);
  if (!due.length) return;
  let changed = false;
  for (const r of due) {
    if (now > r.atMs + 60 * 60000) { // 서버가 꺼져있던 사이 1시간 넘게 지난 예약은 놓침 처리
      sched.oneshots = sched.oneshots.filter((x) => x.id !== r.id); changed = true;
      log(`원탭 루틴 '${r.label || ''}' 놓침(서버 꺼져있던 듯) → 건너뜀`);
      continue;
    }
    const ok = await runOn(r.orders, r.offset, silent);
    if (!ok) continue; // 보일러 연결 실패 → 다음 틱 재시도
    if (!sched.timers) sched.timers = {};
    const off = Date.now() + Math.max(1, r.durationMin) * 60000;
    for (const o of r.orders) sched.timers[o] = off;
    sched.oneshots = sched.oneshots.filter((x) => x.id !== r.id); changed = true;
    log(`원탭 루틴 '${r.label || ''}' 가동: 방 ${r.orders.join(',')} +${r.offset}도, ${r.durationMin}분 뒤 쉼`);
  }
  if (changed) saveSched();
}

let firstTick = true; // 재시작 후 첫 tick 여부
async function tick() {
  const silent = firstTick; firstTick = false; // 재시작 직후 첫 점검: 보일러 상태만 맞추고 알림은 생략(중복 쉼/가동 알림 방지)
  await weeklyTick(silent).catch((e) => log('weekly err', e.message));
  await timerTick(silent).catch((e) => log('timer err', e.message));
  await oneshotTick(silent).catch((e) => log('oneshot err', e.message));
  // 아침 자동 종료: 밤에 켠 예약을 정한 아침 시각에 자동으로 끔
  if (sched.enabled && sched.autoStop && sched.autoStop.enabled && sched.anchor) {
    const d = new Date();
    const target = new Date(d); target.setHours(sched.autoStop.hour, 0, 0, 0);
    const tt = target.getTime();
    if (sched.anchor < tt && d.getTime() >= tt && d.getTime() < tt + 2 * 3600000) {
      const prevOrders = sched.orders.slice();
      const wasRunning = sched.phase === 'running';
      if (wasRunning) { const ok = await runOff(prevOrders); if (!ok) { log('아침 종료 보류: 보일러 연결 안 됨, 다음 틱 재시도'); return; } }
      sched.enabled = false; sched.anchor = 0; sched.phase = 'idle'; sched.savedTemps = {};
      saveSched();
      log(`아침 ${sched.autoStop.hour}시 자동 종료`);
      return;
    }
  }
  if (!sched.enabled || !sched.orders.length) { sched.phase = 'idle'; return; }
  // 주간 스케줄이 맡은 방은 제외 (두 엔진이 같은 방을 동시에 건드리지 않도록)
  const intOrders = sched.orders.filter((o) => !weeklyOwned.has(o) && !(o in (sched.timers || {})));
  if (!intOrders.length) { sched.phase = 'idle'; return; }
  const now = Date.now();
  const cycle = sched.intervalMin * 60000;
  const dur = sched.durationMin * 60000;
  if (!sched.anchor) sched.anchor = now;
  const into = (now - sched.anchor) % cycle; // ms into current cycle
  const shouldRun = into < dur;
  const wantPhase = shouldRun ? 'running' : 'idle';
  if (wantPhase !== sched.phase) {
    // 보일러에 실제로 적용된 뒤에만 phase 를 바꾼다. 실패(연결 안 됨)하면
    // phase 를 그대로 두어 다음 틱(15초 뒤)에 재시도 → 재시작 직후 누락 방지.
    const ok = shouldRun ? await runOn(intOrders, sched.offset, silent) : await runOff(intOrders, silent);
    if (ok) { sched.phase = wantPhase; saveSched(); }
    else log(`전환 보류(${wantPhase}): 보일러 연결 안 됨, 다음 틱 재시도`);
  }
}
function startEngine() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(() => tick().catch((e) => log('tick err', e.message)), 15000);
  tick().catch(() => {});
}

// ---- 수동 가동 깜빡 알림 (Termux:API) ----
const onSince = {};     // order -> 켜진 것을 처음 본 시각
const lastNotify = {};  // order -> 마지막 알림 시각
let notifyWarned = false;
function genTopic() { return 'boiler-' + crypto.randomBytes(8).toString('hex'); }
// ntfy.sh 로 푸시 (JSON 본문이라 한글 제목/내용 OK)
function pushNtfy(topic, title, message, tags) {
  const body = Buffer.from(JSON.stringify({ topic, title, message, tags: tags ? [tags] : undefined, priority: 4 }), 'utf8');
  const req = https.request(
    { hostname: 'ntfy.sh', path: '/', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
    (res) => { res.resume(); }
  );
  req.on('error', (e) => { if (!notifyWarned) { notifyWarned = true; log('ntfy 알림 실패:', e.message); } });
  req.write(body); req.end();
}
function sendNotification(title, content, id = 'boiler-on') {
  const topic = sched.notify && sched.notify.ntfyTopic;
  if (topic) { pushNtfy(topic, title, content, id === 'boiler-rest' ? 'zzz' : 'fire'); return; }
  // ntfy 주소가 없을 때만 Termux:API 시도 (fallback)
  execFile('termux-notification', ['--title', title, '--content', content, '--id', id, '--priority', 'high'], (e) => {
    if (e && !notifyWarned) { notifyWarned = true; log('알림 실패: ntfy 주소를 설정하거나 Termux:API를 설치하세요.'); }
  });
}
// 수동으로 온도를 올리거나 전원을 켜서 '가열 시작'될 때 즉시 알림 (깜빡 알림 켜져 있을 때)
function notifyHeatStart(zoneName, from, to) {
  if (sched.notify && sched.notify.enabled) {
    sendNotification('🔥 가열 시작', `${zoneName} ${from}→${to}℃ 데우기 시작`, 'boiler-fire');
  }
}

async function monitor() {
  if (!sched.notify || !sched.notify.enabled) return;
  const all = await commax.listBoilers().catch(() => []);
  const now = Date.now();
  const thr = sched.notify.thresholdMin, rep = sched.notify.repeatMin;
  for (const b of all) {
    if (b.order === 0) continue;
    // 예약으로 관리 중인 방(반복·주간·타이머)은 깜빡 알림 대상이 아님
    const managed = (sched.enabled && sched.orders.includes(b.order)) || weeklyOwned.has(b.order) || (b.order in (sched.timers || {}));
    // 실제 가열 중 = 전원 ON 이면서 설정온도 > 현재온도 (설정 ≤ 현재면 전원만 켜져있고 안 탐)
    const heating = b.power === 'on' && Number(b.requested) > Number(b.current);
    if (heating && !managed) {
      if (!onSince[b.order]) onSince[b.order] = now;
      const mins = (now - onSince[b.order]) / 60000;
      if (mins >= thr && (!lastNotify[b.order] || (now - lastNotify[b.order]) / 60000 >= rep)) {
        lastNotify[b.order] = now;
        sendNotification('🔥 보일러 가열 중', `${b.zoneName} ${b.current}→${b.requested}℃, ${Math.floor(mins)}분째 가열 중이에요. 끄는 걸 잊으셨나요?`);
        log(`알림: ${b.zoneName} ${Math.floor(mins)}분째 가열 중`);
      }
    } else {
      delete onSince[b.order];
      delete lastNotify[b.order];
    }
  }
}

// ---- 가동 이력 (오늘 실제 가열 시간) ----
// 1분마다 실제 가열 중(전원 ON + 설정>현재)인 방에 1분씩 누적. 어떤 엔진이 돌렸든 실측.
const todayStr = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD(로컬)
const USAGE_KEEP_DAYS = 14;
async function sampleUsage() {
  const all = await commax.listBoilers().catch(() => []);
  if (!all.length) return;
  const day = todayStr();
  if (!sched.usage) sched.usage = {};
  if (!sched.usage[day]) sched.usage[day] = {};
  let any = false;
  for (const b of all) {
    if (b.order === 0) continue;
    if (b.power === 'on' && Number(b.requested) > Number(b.current)) {
      sched.usage[day][b.order] = (sched.usage[day][b.order] || 0) + 1;
      any = true;
    }
  }
  const days = Object.keys(sched.usage).sort();
  while (days.length > USAGE_KEEP_DAYS) delete sched.usage[days.shift()];
  if (any) saveSched();
}

// ---- tiny HTTP helpers ----
function sendJson(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
  });
}

function nextCycleInfo() {
  if (!sched.enabled || !sched.anchor) return null;
  const cycle = sched.intervalMin * 60000;
  const dur = sched.durationMin * 60000;
  const into = (Date.now() - sched.anchor) % cycle;
  if (into < dur) return { running: true, remainMin: Math.max(1, Math.ceil((dur - into) / 60000)) };
  return { running: false, remainMin: Math.max(1, Math.ceil((cycle - into) / 60000)) };
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/api/log') {
      let lines = [];
      try { lines = fs.readFileSync(LOG_FILE, 'utf8').replace(/\n$/, '').split('\n'); } catch { /* no log yet */ }
      const n = Math.min(400, Math.max(1, parseInt(u.searchParams.get('n'), 10) || 150));
      return sendJson(res, 200, { lines: lines.slice(-n) });
    }
    if (u.pathname === '/api/usage') {
      const all = await commax.listBoilers().catch(() => []);
      const names = {}; for (const b of all) names[b.order] = b.zoneName;
      const day = todayStr();
      const today = (sched.usage && sched.usage[day]) ? sched.usage[day] : {};
      const rooms = Object.keys(today)
        .map((o) => ({ order: +o, name: names[o] || ('방' + o), min: today[o] }))
        .filter((r) => r.min > 0)
        .sort((a, b) => b.min - a.min);
      const total = rooms.reduce((s, r) => s + r.min, 0);
      return sendJson(res, 200, { day, total, rooms });
    }
    if (u.pathname === '/api/boilers') {
      const bs = (await commax.listBoilers()).filter((b) => b.order !== 0);
      const nowMs = Date.now();
      for (const b of bs) { const t = sched.timers && sched.timers[b.order]; b.timerOffAt = (t && t > nowMs) ? t : 0; }
      return sendJson(res, 200, bs);
    }
    if (u.pathname === '/api/timer' && req.method === 'POST') {
      const { order, minutes } = await readBody(req);
      const o = Number(order);
      const all = await commax.listBoilers();
      const b = all.find((x) => x.order === o);
      if (!b) return sendJson(res, 404, { error: 'no zone' });
      if (!sched.timers) sched.timers = {};
      const m = Math.max(0, Math.min(720, parseInt(minutes, 10) || 0));
      if (m > 0) {
        const target = Math.max(10, Math.min(40, b.current + 3));
        await commax.setBoiler(b, 'temp', target).catch(() => {});
        await sleep(800);
        await commax.setBoiler(b, 'power', true).catch(() => {});
        if (target > Number(b.current)) notifyHeatStart(b.zoneName, b.current, target);
        sched.timers[o] = Date.now() + m * 60000;
        log(`방 ${o} 타이머 시작: ${m}분 (설정 ${target}℃, 전원 ON)`);
      } else {
        delete sched.timers[o];
        await runOff([o]); // 전원 유지, 현재-2도 (다른 설정과 동일)
        log(`방 ${o} 타이머 취소: 현재-${IDLE_DROP}도 (전원 유지)`);
      }
      saveSched();
      return sendJson(res, 200, { ok: true, offAt: sched.timers[o] || 0 });
    }
    if (u.pathname === '/api/routine' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.cancel) {
        sched.oneshots = (sched.oneshots || []).filter((x) => x.id !== body.cancel);
        saveSched();
        return sendJson(res, 200, { ok: true, oneshots: sched.oneshots });
      }
      const orders = Array.isArray(body.orders) ? body.orders.map(Number).filter((n) => Number.isFinite(n)) : [];
      if (!orders.length) return sendJson(res, 400, { error: 'no orders' });
      const offset = Math.max(0, Math.min(5, parseInt(body.offset, 10) ?? 2));
      const durationMin = Math.max(1, Math.min(240, parseInt(body.durationMin, 10) || 40));
      const label = String(body.label || '').slice(0, 20);
      const atMin = (body.atMin == null || body.atMin === '') ? null : Math.max(0, Math.min(1439, parseInt(body.atMin, 10)));
      if (atMin == null) { // 즉시 가동
        const ok = await runOn(orders, offset);
        if (!ok) return sendJson(res, 502, { error: 'boiler' });
        if (!sched.timers) sched.timers = {};
        const off = Date.now() + durationMin * 60000;
        for (const o of orders) sched.timers[o] = off;
        saveSched();
        log(`원탭 루틴 '${label}' 즉시 가동: 방 ${orders.join(',')} +${offset}도, ${durationMin}분`);
        return sendJson(res, 200, { ok: true, immediate: true, offAt: off });
      }
      // 예약: 다음 해당 시각(오늘 안 지났으면 오늘, 지났으면 내일)
      const nowD = new Date();
      const at = new Date(nowD); at.setHours(Math.floor(atMin / 60), atMin % 60, 0, 0);
      if (at.getTime() <= nowD.getTime()) at.setDate(at.getDate() + 1);
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      if (!Array.isArray(sched.oneshots)) sched.oneshots = [];
      sched.oneshots.push({ id, atMs: at.getTime(), orders, offset, durationMin, label });
      saveSched();
      log(`원탭 루틴 '${label}' 예약: ${at.toLocaleString('ko-KR')} 방 ${orders.join(',')} ${durationMin}분`);
      return sendJson(res, 200, { ok: true, scheduled: true, atMs: at.getTime(), id });
    }
    if (u.pathname === '/api/power' && req.method === 'POST') {
      const { order, on } = await readBody(req);
      const all = await commax.listBoilers();
      const b = all.find((x) => x.order === order);
      if (!b) return sendJson(res, 404, { error: 'no zone' });
      const ok = await commax.setBoiler(b, 'power', !!on);
      log(`${b.zoneName} 전원 ${on ? 'ON' : 'OFF'} (손으로 조작)`);
      if (!!on && Number(b.requested) > Number(b.current)) notifyHeatStart(b.zoneName, b.current, b.requested);
      return sendJson(res, 200, { ok });
    }
    if (u.pathname === '/api/temp' && req.method === 'POST') {
      const { order, temp } = await readBody(req);
      const all = await commax.listBoilers();
      const b = all.find((x) => x.order === order);
      if (!b) return sendJson(res, 404, { error: 'no zone' });
      const t = Math.max(10, Math.min(40, parseInt(temp, 10)));
      const wasHeating = b.power === 'on' && Number(b.requested) > Number(b.current);
      const ok = await commax.setBoiler(b, 'temp', t);
      log(`${b.zoneName} 온도 ${t}℃ 설정 (손으로 조작, 현재 ${b.current}℃)`);
      if (b.power === 'on' && t > Number(b.current) && !wasHeating) notifyHeatStart(b.zoneName, b.current, t);
      return sendJson(res, 200, { ok, temp: t });
    }
    if (u.pathname === '/api/schedule') {
      if (req.method === 'POST') {
        const body = await readBody(req);
        // 끄기 직전에 가동 중이었다면, 그 방들을 끄고 원래온도 복원
        const wasEnabled = sched.enabled;
        const wasRunning = sched.enabled && sched.phase === 'running';
        const prevOrders = sched.orders.slice();
        const nextEnabled = !!body.enabled;
        // 실행 유지 변경: 이미 켜져 있고 계속 켠 채, 주기 기준(anchor)·현재 단계(phase)를 그대로 두고
        // 간격/가동시간/온도만 바꾼다. 다음 주기부터 새 설정이 적용됨(즉시 재가열·카운트 리셋 없음).
        const keep = !!body.keepAnchor && wasEnabled && nextEnabled && !!sched.anchor;
        sched.intervalMin = Math.max(5, parseInt(body.intervalMin, 10) || 240);
        sched.durationMin = Math.max(1, parseInt(body.durationMin, 10) || 20);
        sched.offset = Math.max(0, Math.min(5, parseInt(body.offset, 10) ?? 2));
        sched.autoStop = { enabled: !!body.autoStopEnabled, hour: Math.max(0, Math.min(23, parseInt(body.autoStopHour, 10) ?? 7)) };
        sched.orders = Array.isArray(body.orders) ? body.orders.map(Number) : [];
        if (!nextEnabled && wasRunning) {
          await runOff(prevOrders); // 진행 중이던 가동 종료 + 복원 (savedTemps 사용)
        }
        sched.enabled = nextEnabled;
        if (keep) {
          if (!sched.anchor) sched.anchor = Date.now(); // 안전장치(정상적으론 유지)
        } else {
          sched.anchor = nextEnabled ? Date.now() : 0;
          sched.phase = 'idle';
          sched.savedTemps = {};
        }
        saveSched();
        startEngine();
      }
      return sendJson(res, 200, { ...sched, info: nextCycleInfo() });
    }
    if (u.pathname === '/api/weekly') {
      if (req.method === 'POST') {
        const body = await readBody(req);
        const rules = (Array.isArray(body.rules) ? body.rules : []).map((r) => ({
          days: Array.isArray(r.days) ? [...new Set(r.days.map(Number).filter((d) => d >= 0 && d <= 6))] : [],
          start: /^\d{1,2}:\d{2}$/.test(r.start) ? r.start : '18:00',
          end: /^\d{1,2}:\d{2}$/.test(r.end) ? r.end : '22:00',
          orders: Array.isArray(r.orders) ? [...new Set(r.orders.map(Number))] : [],
          offset: Math.max(0, Math.min(5, parseInt(r.offset, 10) ?? 2)),
          mode: r.mode === 'cycle' ? 'cycle' : 'cont',
          intervalMin: Math.max(5, parseInt(r.intervalMin, 10) || 240),
          durationMin: Math.max(1, parseInt(r.durationMin, 10) || 20),
        }));
        sched.weekly = { enabled: !!body.enabled, rules };
        saveSched();
        for (const k of Object.keys(weeklyState)) delete weeklyState[k]; // 상태 초기화 후 즉시 재평가
        startEngine();
      }
      return sendJson(res, 200, sched.weekly);
    }
    if (u.pathname === '/api/all' && req.method === 'POST') {
      const { action, temp } = await readBody(req);
      const rooms = (await commax.listBoilers()).filter((b) => b.order !== 0);
      const heatMsgs = [];
      for (const b of rooms) {
        if (action === 'on') {
          const t = Math.max(10, Math.min(40, parseInt(temp, 10) || 23));
          const wasHeating = b.power === 'on' && Number(b.requested) > Number(b.current);
          await commax.setBoiler(b, 'temp', t).catch(() => {});
          await sleep(800);
          await commax.setBoiler(b, 'power', true).catch(() => {});
          log(`${b.zoneName} 전체데우기: ${t}℃ 켜짐`);
          if (t > Number(b.current) && !wasHeating) heatMsgs.push(`${b.zoneName} ${b.current}→${t}℃`);
        } else {
          await commax.setBoiler(b, 'power', false).catch(() => {});
          log(`${b.zoneName} 전체끄기`);
        }
        await sleep(300);
      }
      if (heatMsgs.length && sched.notify && sched.notify.enabled) {
        sendNotification('🔥 가열 시작', `${heatMsgs.join(', ')} 데우기 시작`, 'boiler-fire');
      }
      return sendJson(res, 200, { ok: true });
    }
    if (u.pathname === '/api/notify') {
      if (req.method === 'POST') {
        const body = await readBody(req);
        sched.notify.enabled = !!body.enabled;
        sched.notify.thresholdMin = Math.max(5, parseInt(body.thresholdMin, 10) || 30);
        sched.notify.repeatMin = Math.max(5, parseInt(body.repeatMin, 10) || 30);
        if (body.onFire != null) sched.notify.onFire = !!body.onFire;
        if (body.regenTopic) sched.notify.ntfyTopic = genTopic();
        saveSched();
        monitor().catch(() => {});
      }
      if (!sched.notify.ntfyTopic) { sched.notify.ntfyTopic = genTopic(); saveSched(); } // 최초 1회 주소 생성
      return sendJson(res, 200, sched.notify);
    }
    if (u.pathname === '/api/notify-test' && req.method === 'POST') {
      if (!sched.notify.ntfyTopic) { sched.notify.ntfyTopic = genTopic(); saveSched(); }
      sendNotification('🔔 테스트 알림', '난방 앱 알림이 잘 와요!', 'boiler-fire');
      return sendJson(res, 200, { ok: true, topic: sched.notify.ntfyTopic });
    }
    if (u.pathname === '/api/version') {
      return execFile('git', ['-C', __dirname, 'log', '-1', '--format=%h %cd', '--date=format:%m/%d %H:%M'], (e, out) => {
        sendJson(res, 200, { version: e ? 'unknown' : out.trim() });
      });
    }
    if (u.pathname === '/api/update' && req.method === 'POST') {
      return execFile('git', ['-C', __dirname, 'pull', '--ff-only'], { timeout: 30000 }, (e, out, err) => {
        const log = (out || '') + (err || '');
        if (e) return sendJson(res, 200, { ok: false, log: log || e.message });
        const changed = !/Already up to date|이미 업데이트|최신/i.test(log);
        sendJson(res, 200, { ok: true, changed, log });
        if (changed) { log && console.log('업데이트 적용, 재시작합니다…'); setTimeout(() => process.exit(0), 600); }
      });
    }
    if (u.pathname === '/api/ferry') { // 씨플라워 선사 공지에서 해당 날짜 결항/변경 확인
      const d = u.searchParams.get('date') || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return sendJson(res, 400, { error: 'date=YYYY-MM-DD' });
      return require('./ferry').check(d).then((r) => sendJson(res, 200, r), (e) => sendJson(res, 502, { error: e.message }));
    }
    // static files
    let f = u.pathname === '/' ? '/index.html' : u.pathname;
    const fp = path.join(__dirname, 'public', path.normalize(f).replace(/^(\.\.[\/\\])+/, ''));
    if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      const ext = path.extname(fp);
      const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      return fs.createReadStream(fp).pipe(res);
    }
    res.writeHead(404); res.end('not found');
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
});

// 포트 이미 사용 중(중복 실행)이면 스택 도배 대신 한 줄 남기고 조용히 종료 — 다른 인스턴스가 서비스함
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    log(`⚠️ 포트 ${PORT} 이미 사용 중 — 다른 인스턴스가 떠 있어 이 프로세스는 종료합니다.`);
    process.exit(0);
  }
  log('서버 에러:', (e && e.message) || String(e));
});

server.listen(PORT, () => {
  log(`난방 웹앱 실행: http://localhost:${PORT}`);
  startEngine();
  setInterval(() => monitor().catch((e) => log('monitor err', e.message)), 120000); // 2분마다 감시
  setInterval(() => sampleUsage().catch((e) => log('usage err', e.message)), 60000); // 1분마다 가동 이력
});
