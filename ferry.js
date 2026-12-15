// 대아고속해운(씨플라워) 공지에서 특정 날짜의 결항/운항변경 공지를 찾아온다.
const https = require('https');

const BASE = 'https://www.daea.com';
const cache = new Map(); // date -> { at, data }

function get(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 15000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).href));
      }
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b));
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('timeout')); });
  });
}

const text = (h) => h
  .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, '\n')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&quot;/g, "'")
  .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

const lists = {};
async function listPage(n) { // 목록은 5분간 재사용 (16일치 한꺼번에 확인할 때)
  const c = lists[n];
  if (c && Date.now() - c.at < 5 * 60 * 1000) return c.p;
  const p = get(`${BASE}/board/list/notice?page=${n}`);
  lists[n] = { at: Date.now(), p };
  p.catch(() => delete lists[n]);
  return p;
}

async function check(date) { // date: 'YYYY-MM-DD'
  const hit = cache.get(date);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;

  const [, m, d] = date.split('-').map(Number);
  const re = new RegExp(`(?<!\\d)${m}월\\s*${d}일`);
  const found = [];
  for (const page of [1, 2]) {
    const html = await listPage(page);
    const rx = /view\/notice\?idx=(\d+)[^"]*"[^>]*>\s*<span class="txt">([^<]+)/g;
    let x;
    while ((x = rx.exec(html))) if (re.test(x[2]) && !found.some((f) => f.idx === +x[1])) found.push({ idx: +x[1], title: x[2].trim() });
  }

  const notices = [];
  for (const f of found.sort((a, b) => b.idx - a.idx)) {
    const url = `${BASE}/board/view/notice?idx=${f.idx}`;
    const lines = text(await get(url));
    const start = lines.findIndex((l, i) => i > lines.indexOf(f.title) && /안내드리오니|변경전|변경후|결항|운항/.test(l));
    let end = lines.findIndex((l, i) => i > start && /^\[일반글\]|\.pdf$|^목록$/.test(l));
    const body = start < 0 ? [] : lines.slice(start, end < 0 ? start + 12 : end);
    // '변경후' 줄부터 사유/양해 문구 전까지가 실제 바뀐 내용
    const ai = body.findIndex((l) => /변경\s*후/.test(l));
    const seg = [];
    if (ai >= 0) for (let i = ai; i < body.length; i++) {
      if (i > ai && /변경\s*사유|양해|앞서|감사합니다/.test(body[i])) break;
      seg.push(body[i]);
    }
    const after = (seg.join(' ') || f.title).replace(/\s/g, '');
    const status = /조건부/.test(after) ? 'conditional' : /결항/.test(after) ? 'cancel' : 'changed';
    notices.push({ idx: f.idx, title: f.title, url, status, body });
  }

  const data = { date, checkedAt: Date.now(), status: notices[0] ? notices[0].status : 'none', notices };
  cache.set(date, { at: Date.now(), data });
  return data;
}

module.exports = { check };
