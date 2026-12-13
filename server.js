// Commax 난방 web app: serves UI + API, runs the repeat scheduler server-side.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const commax = require('./commax');

const PORT = process.env.PORT || 8787;
const SCHED_FILE = path.join(__dirname, 'schedule.json');

// ---- schedule state (persisted) ----
// { enabled, intervalMin, durationMin, orders:[...], anchor: epoch ms of cycle start, phase:'idle'|'running' }
let sched = loadSched();
function loadSched() {
  try {
    const s = JSON.parse(fs.readFileSync(SCHED_FILE, 'utf8'));
    if (s.offset == null) s.offset = 2;
    if (!s.savedTemps) s.savedTemps = {};
    if (!s.notify) s.notify = { enabled: false, thresholdMin: 30, repeatMin: 30 };
    if (!s.autoStop) s.autoStop = { enabled: false, hour: 7 };
    return s;
  } catch {
    return { enabled: false, intervalMin: 240, durationMin: 20, offset: 2, orders: [], anchor: 0, phase: 'idle', savedTemps: {}, notify: { enabled: false, thresholdMin: 30, repeatMin: 30 }, autoStop: { enabled: false, hour: 7 } };
  }
}
function saveSched() { fs.writeFileSync(SCHED_FILE, JSON.stringify(sched, null, 2)); }

function log(...a) { console.log(new Date().toLocaleString('ko-KR'), ...a); }

// ---- scheduler engine ----
let tickTimer = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 가동 시작: 각 방 현재 온도를 읽어 +offset 도로 올려 보일러가 실제로 돌게 함.
// 온도를 올리면 전원이 자동으로 켜지지만, 확실히 하려고 전원 ON도 보냄 (마지막 동작=켜짐).
// 원래 설정온도는 savedTemps에 기억해 두었다가 끌 때 복원.
async function runOn(orders, offset) {
  const all = await commax.listBoilers().catch(() => []);
  for (const o of orders) {
    const b = all.find((x) => x.order === o);
    if (!b) continue;
    sched.savedTemps[o] = b.requested; // 원래 설정온도 기억
    const target = Math.max(10, Math.min(40, b.current + offset));
    await commax.setBoiler(b, 'temp', target).catch(() => {});
    await sleep(800);
    await commax.setBoiler(b, 'power', true).catch(() => {});
    log(`방 ${o} 가동 시작: 현재 ${b.current}℃ → 설정 ${target}℃, 전원 ON`);
  }
  saveSched();
}

// 가동 종료: 온도를 먼저 복원한 뒤 전원 OFF (온도 설정이 전원을 켜므로 전원 끄기를 마지막에).
async function runOff(orders) {
  const all = await commax.listBoilers().catch(() => []);
  for (const o of orders) {
    const b = all.find((x) => x.order === o);
    if (!b) continue;
    const orig = sched.savedTemps[o];
    if (orig != null) { await commax.setBoiler(b, 'temp', parseInt(orig, 10)).catch(() => {}); await sleep(800); }
    await commax.setBoiler(b, 'power', false).catch(() => {});
    log(`방 ${o} 가동 종료: 설정온도 ${orig}℃ 복원 후 전원 OFF`);
  }
}

async function tick() {
  // 아침 자동 종료: 밤에 켠 예약을 정한 아침 시각에 자동으로 끔
  if (sched.enabled && sched.autoStop && sched.autoStop.enabled && sched.anchor) {
    const d = new Date();
    const target = new Date(d); target.setHours(sched.autoStop.hour, 0, 0, 0);
    const tt = target.getTime();
    if (sched.anchor < tt && d.getTime() >= tt && d.getTime() < tt + 2 * 3600000) {
      const prevOrders = sched.orders.slice();
      const wasRunning = sched.phase === 'running';
      sched.enabled = false; sched.anchor = 0; sched.phase = 'idle';
      saveSched();
      if (wasRunning) await runOff(prevOrders);
      sched.savedTemps = {}; saveSched();
      log(`아침 ${sched.autoStop.hour}시 자동 종료`);
      return;
    }
  }
  if (!sched.enabled || !sched.orders.length) { sched.phase = 'idle'; return; }
  const now = Date.now();
  const cycle = sched.intervalMin * 60000;
  const dur = sched.durationMin * 60000;
  if (!sched.anchor) sched.anchor = now;
  const into = (now - sched.anchor) % cycle; // ms into current cycle
  const shouldRun = into < dur;
  const wantPhase = shouldRun ? 'running' : 'idle';
  if (wantPhase !== sched.phase) {
    sched.phase = wantPhase;
    saveSched();
    if (shouldRun) await runOn(sched.orders, sched.offset);
    else await runOff(sched.orders);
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
function sendNotification(title, content) {
  execFile('termux-notification', ['--title', title, '--content', content, '--id', 'boiler-on', '--priority', 'high'], (e) => {
    if (e && !notifyWarned) { notifyWarned = true; log('알림 실패: Termux:API가 필요합니다 (pkg install termux-api + Termux:API 앱).'); }
  });
}
async function monitor() {
  if (!sched.notify || !sched.notify.enabled) return;
  const all = await commax.listBoilers().catch(() => []);
  const now = Date.now();
  const thr = sched.notify.thresholdMin, rep = sched.notify.repeatMin;
  for (const b of all) {
    if (b.order === 0) continue;
    const scheduledNow = sched.enabled && sched.phase === 'running' && sched.orders.includes(b.order);
    if (b.power === 'on' && !scheduledNow) {
      if (!onSince[b.order]) onSince[b.order] = now;
      const mins = (now - onSince[b.order]) / 60000;
      if (mins >= thr && (!lastNotify[b.order] || (now - lastNotify[b.order]) / 60000 >= rep)) {
        lastNotify[b.order] = now;
        sendNotification('🔥 보일러 켜짐', `${b.zoneName} 보일러가 ${Math.floor(mins)}분째 켜져 있어요. 끄는 걸 잊으셨나요?`);
        log(`알림: ${b.zoneName} ${Math.floor(mins)}분째 가동중`);
      }
    } else {
      delete onSince[b.order];
      delete lastNotify[b.order];
    }
  }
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
    if (u.pathname === '/api/boilers') {
      const bs = (await commax.listBoilers()).filter((b) => b.order !== 0);
      return sendJson(res, 200, bs);
    }
    if (u.pathname === '/api/power' && req.method === 'POST') {
      const { order, on } = await readBody(req);
      const all = await commax.listBoilers();
      const b = all.find((x) => x.order === order);
      if (!b) return sendJson(res, 404, { error: 'no zone' });
      const ok = await commax.setBoiler(b, 'power', !!on);
      return sendJson(res, 200, { ok });
    }
    if (u.pathname === '/api/temp' && req.method === 'POST') {
      const { order, temp } = await readBody(req);
      const all = await commax.listBoilers();
      const b = all.find((x) => x.order === order);
      if (!b) return sendJson(res, 404, { error: 'no zone' });
      const t = Math.max(10, Math.min(40, parseInt(temp, 10)));
      const ok = await commax.setBoiler(b, 'temp', t);
      return sendJson(res, 200, { ok, temp: t });
    }
    if (u.pathname === '/api/schedule') {
      if (req.method === 'POST') {
        const body = await readBody(req);
        // 끄기 직전에 가동 중이었다면, 그 방들을 끄고 원래온도 복원
        const wasRunning = sched.enabled && sched.phase === 'running';
        const prevOrders = sched.orders.slice();
        const nextEnabled = !!body.enabled;
        sched.intervalMin = Math.max(5, parseInt(body.intervalMin, 10) || 240);
        sched.durationMin = Math.max(1, parseInt(body.durationMin, 10) || 20);
        sched.offset = Math.max(0, Math.min(5, parseInt(body.offset, 10) ?? 2));
        sched.autoStop = { enabled: !!body.autoStopEnabled, hour: Math.max(0, Math.min(23, parseInt(body.autoStopHour, 10) ?? 7)) };
        sched.orders = Array.isArray(body.orders) ? body.orders.map(Number) : [];
        if (!nextEnabled && wasRunning) {
          await runOff(prevOrders); // 진행 중이던 가동 종료 + 복원 (savedTemps 사용)
        }
        sched.enabled = nextEnabled;
        sched.anchor = nextEnabled ? Date.now() : 0;
        sched.phase = 'idle';
        sched.savedTemps = {};
        saveSched();
        startEngine();
      }
      return sendJson(res, 200, { ...sched, info: nextCycleInfo() });
    }
    if (u.pathname === '/api/all' && req.method === 'POST') {
      const { action, temp } = await readBody(req);
      const rooms = (await commax.listBoilers()).filter((b) => b.order !== 0);
      for (const b of rooms) {
        if (action === 'on') {
          const t = Math.max(10, Math.min(40, parseInt(temp, 10) || 23));
          await commax.setBoiler(b, 'temp', t).catch(() => {});
          await sleep(800);
          await commax.setBoiler(b, 'power', true).catch(() => {});
          log(`${b.zoneName} 전체데우기: ${t}℃ 켜짐`);
        } else {
          await commax.setBoiler(b, 'power', false).catch(() => {});
          log(`${b.zoneName} 전체끄기`);
        }
        await sleep(300);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (u.pathname === '/api/notify') {
      if (req.method === 'POST') {
        const body = await readBody(req);
        sched.notify.enabled = !!body.enabled;
        sched.notify.thresholdMin = Math.max(5, parseInt(body.thresholdMin, 10) || 30);
        sched.notify.repeatMin = Math.max(5, parseInt(body.repeatMin, 10) || 30);
        saveSched();
        monitor().catch(() => {});
      }
      return sendJson(res, 200, sched.notify);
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

server.listen(PORT, () => {
  log(`난방 웹앱 실행: http://localhost:${PORT}`);
  startEngine();
  setInterval(() => monitor().catch((e) => log('monitor err', e.message)), 120000); // 2분마다 감시
});
