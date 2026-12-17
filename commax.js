// Commax boiler (난방) client over the complex's squid proxy, using gSOAP-style requests.
const http = require('http');
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const t = new URL(cfg.targetUrl); // 집 기기서버 주소 (config.json에서 읽음)

const ENV_OPEN =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"' +
  ' xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/"' +
  ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"' +
  ' xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:ns1="urn:cds">' +
  '<SOAP-ENV:Body SOAP-ENV:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">';
const ENV_CLOSE = '</SOAP-ENV:Body></SOAP-ENV:Envelope>';

function soapCall(bodyXml) {
  const payload = ENV_OPEN + bodyXml + ENV_CLOSE;
  const options = {
    host: cfg.proxyHost,
    port: cfg.proxyPort,
    method: 'POST',
    path: cfg.targetUrl, // absolute URI => proxy forwards to target
    headers: {
      Host: t.host,
      'User-Agent': 'gSOAP/2.7',
      proxy: cfg.proxyHeader,
      'Content-Type': 'text/xml; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      Connection: 'close',
      'Proxy-Authorization': cfg.proxyAuthorization,
      SOAPAction: '""',
    },
  };
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
      res.on('error', reject); // 응답 수신 중 연결 끊김(ECONNRESET 등) → 크래시 대신 reject
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.write(payload);
    req.end();
  });
}

const x = (body, tag) => {
  const m = body.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
  return m ? m[1] : null;
};

async function getBoiler(order) {
  const r = await soapCall(`<ns1:getBoilerItem><order>${order}</order></ns1:getBoilerItem>`);
  if (r.status !== 200 || !r.body.includes('getBoilerItemResponse')) return null;
  if (!r.body.includes('<return')) return null;
  // Real values come AFTER the <devBoilerProperty> range block; slice past it.
  const cut = r.body.indexOf('</devBoilerProperty>');
  const body = cut >= 0 ? r.body.slice(cut) : r.body;
  const names = cfg.zoneNames || {};
  return {
    order,
    zoneName: names[order] || x(body, 'boilerZoneName') || `방 ${order}`,
    requested: parseInt(x(body, 'boilerRequestedTemperature') || '0', 10),
    current: parseInt(x(body, 'boilerCurrentTemperature') || '0', 10),
    power: (x(body, 'boilerPower') || '').includes('-On') ? 'on' : 'off',
    outMode: (x(body, 'boilerOutMode') || '').includes('-Set') ? 'on' : 'off',
    model: x(body, 'model') || '',
    proto: x(r.body, 'proto') || 'protoCommax',
    intf: x(r.body, 'intf') || 'intfRS485',
  };
}

async function listBoilers() {
  const out = [];
  for (let o = 0; o < 12; o++) {
    const b = await getBoiler(o);
    if (b) out.push(b);
  }
  return out;
}

// func: "temp" | "power" | "outmode"
async function setBoiler(b, func, value) {
  const FUNC = { power: 'f-boilerPower', outmode: 'f-boilerOutMode', temp: 'f-boilerRequestedTemperature' };
  const reqTemp = func === 'temp' ? value : 0;
  const power = func === 'power' ? (value ? 'boilerPower-On' : 'boilerPower-Off') : 'boilerPower-Off';
  const outMode = func === 'outmode' ? (value ? 'boilerOutMode-Set' : 'boilerOutMode-Release') : 'boilerPower-Off';
  const body =
    '<ns1:setBoiler><in>' +
    '<dev>boiler</dev>' +
    `<proto>${b.proto}</proto>` +
    `<intf>${b.intf}</intf>` +
    `<order>${b.order}</order>` +
    `<boilerRequestedTemperature>${reqTemp}</boilerRequestedTemperature>` +
    '<boilerCurrentTemperature>0</boilerCurrentTemperature>' +
    '<boilerHeatingWaterTemperature>0</boilerHeatingWaterTemperature>' +
    '<model>boilerPower-Off</model>' +
    `<boilerPower>${power}</boilerPower>` +
    '<boilerHeatingPower>boilerPower-Off</boilerHeatingPower>' +
    `<boilerOutMode>${outMode}</boilerOutMode>` +
    '<boilerDipSwitchMode>boilerPower-Off</boilerDipSwitchMode>' +
    '<boilerDevError>devError-no</boilerDevError>' +
    `<func>${FUNC[func]}</func>` +
    '</in></ns1:setBoiler>';
  const r = await soapCall(body);
  return r.status === 200 && r.body.includes('setBoilerResponse');
}

module.exports = { soapCall, getBoiler, listBoilers, setBoiler };

// CLI: `node commax.js list`
if (require.main === module && process.argv[2] === 'list') {
  listBoilers().then((bs) => {
    console.log(JSON.stringify(bs, null, 2));
  }).catch((e) => console.error('ERR', e.message));
}
