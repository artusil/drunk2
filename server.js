#!/usr/bin/env node
/**
 * МОРОЗ — панель публичных VPN-линий.
 * Zero-dependency Node.js: статика + API зеркала VPN Gate + живая TCP-проверка линий.
 *
 * Источник данных: зеркало агрегата VPN Gate (github.com/GeorgeXie2333/vpngate-list-mirror),
 * обновляемое каждые 30 минут через GitHub Actions. Официальный сайт vpngate.net
 * может быть недоступен из вашей сети — зеркало решает это через api.github.com.
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

/* В некоторых средах (корпоративные/песочные прокси) TLS-трафик перехватывается
   собственным CA, который лежит в системном сторе, но отсутствует в собранном
   узлом Node. Добавляем системный CA к корневым, чтобы запросы к зеркалу
   не падали с UNABLE_TO_VERIFY_LEAF_SIGNATURE. */
const CA_BUNDLE = (() => {
  for (const p of [
    '/etc/ssl/certs/ca-certificates.crt',   // Debian/Ubuntu
    '/etc/pki/tls/certs/ca-bundle.crt',     // RHEL/CentOS
    '/etc/ssl/cert.pem',                    // Alpine
  ]) {
    try { if (fs.existsSync(p)) return fs.readFileSync(p); } catch { /* пробуем дальше */ }
  }
  return null;
})();
const CA_LIST = CA_BUNDLE ? [...tls.rootCertificates, CA_BUNDLE] : undefined;

/** GET через node:https с расширенным набором CA. Возвращает текст ответа. */
function httpsGet(url, headers = {}, timeoutMs = 25000, redirects = 0) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': 'morozy-vpn-panel/1.0', ...headers },
      ca: CA_LIST,
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 3) { reject(new Error('too many redirects')); return; }
        resolve(httpsGet(new URL(res.headers.location, u).href, headers, timeoutMs, redirects + 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`${u.hostname} -> HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const SNAPSHOT_FILE = path.join(DATA_DIR, 'servers.snapshot.json');
const CACHE_FILE = path.join(DATA_DIR, 'cache.json');

const MIRROR_CONTENTS_URL =
  'https://api.github.com/repos/GeorgeXie2333/vpngate-list-mirror/contents/data/servers.json';
const MIRROR_COMMITS_URL =
  'https://api.github.com/repos/GeorgeXie2333/vpngate-list-mirror/commits?path=data/servers.json&per_page=1';
const GH_HEADERS = {
  Accept: 'application/vnd.github.raw',
  'User-Agent': 'morozy-vpn-panel/1.0',
  'X-GitHub-Api-Version': '2022-11-28',
};

const REFRESH_MS = 30 * 60 * 1000; // перечитываем зеркало каждые 30 минут
const PROBE_TIMEOUT_MS = 3500;
const PROBE_HOLD_MS = 900;          // сколько держим открытое соединение для решения «живая»
const PROBE_CONCURRENCY = 10;
const PROBE_MAX_IDS = 60;

/* Имена стран на русском (снабжаем список здесь, чтобы клиенту хватало одного запроса). */
const COUNTRY_RU = {
  ID: 'Индонезия', JP: 'Япония', KR: 'Корея', PH: 'Филиппины', RO: 'Румыния',
  RU: 'Россия', TH: 'Таиланд', TW: 'Тайвань', VN: 'Вьетнам', US: 'США',
  DE: 'Германия', FR: 'Франция', NL: 'Нидерланды', GB: 'Великобритания', UK: 'Великобритания',
  CA: 'Канада', SG: 'Сингапур', HK: 'Гонконг', TR: 'Турция', UA: 'Украина',
  PL: 'Польша', SE: 'Швеция', NO: 'Норвегия', FI: 'Финляндия', CH: 'Швейцария',
  AT: 'Австрия', IT: 'Италия', ES: 'Испания', PT: 'Португалия', CZ: 'Чехия',
  BG: 'Болгария', RS: 'Сербия', MD: 'Молдова', KZ: 'Казахстан', BY: 'Беларусь',
  GE: 'Грузия', AM: 'Армения', AZ: 'Азербайджан', IN: 'Индия', AU: 'Австралия',
  NZ: 'Новая Зеландия', MX: 'Мексика', BR: 'Бразилия', AR: 'Аргентина', CL: 'Чили',
  IL: 'Израиль', AE: 'ОАЭ', SA: 'Саудовская Аравия', EG: 'Египет', ZA: 'ЮАР',
  IE: 'Ирландия', DK: 'Дания', BE: 'Бельгия', GR: 'Греция', HU: 'Венгрия',
  SK: 'Словакия', SI: 'Словения', HR: 'Хорватия', LT: 'Литва', LV: 'Латвия',
  EE: 'Эстония', IS: 'Исландия', LU: 'Люксембург', MY: 'Малайзия', PK: 'Пакистан',
  BD: 'Бангладеш', LK: 'Шри-Ланка', MM: 'Мьянма', KH: 'Камбоджа', LA: 'Лаос',
  MN: 'Монголия', TW2: '', NG: 'Нигерия', KE: 'Кения', CO: 'Колумбия', PE: 'Перу',
  UZ: 'Узбекистан', KG: 'Киргизия', TJ: 'Таджикистан', TM: 'Туркменистан',
  RS2: '', CY: 'Кипр', MT: 'Мальта', AL: 'Албания', MK: 'Северная Македония',
  BA: 'Босния и Герцеговина', ME: 'Черногория', SK2: '', BY2: '',
};

/* ─────────────────────────── состояние данных ─────────────────────────── */

const state = {
  light: [],               // лёгкие записи для списка (без base64-конфигов)
  byId: new Map(),         // id -> полная запись + распарсенный конфиг
  count: 0,
  source: 'snapshot',      // live | cache | snapshot
  updated_at: null,        // время снимка данных (из коммита зеркала)
  fetched_at: null,        // время, когда мы прочитали данные
  refreshing: false,
  probe: { available: false, reason: 'проверка сети ещё не выполнена', checked_at: null },
};

function parseConfigText(text) {
  const protoM = text.match(/^\s*proto\s+(\S+)/m);
  const remoteM = text.match(/^\s*remote\s+(\S+)\s+(\d+)/m);
  let proto = protoM ? protoM[1] : 'tcp';
  if (proto === 'tcp-client' || proto === 'tcp-server') proto = 'tcp';
  if (proto !== 'udp' && proto !== 'tcp') proto = 'tcp';
  return { proto, port: remoteM ? Number(remoteM[2]) : null };
}

function ingest(payload, meta) {
  if (!payload || !Array.isArray(payload.servers)) throw new Error('bad payload');
  const light = [];
  const byId = new Map();
  for (const s of payload.servers) {
    if (!s || !s.id || !s.ip || !s.openvpn_config_base64) continue;
    let cfg;
    try {
      const text = Buffer.from(s.openvpn_config_base64, 'base64').toString('utf8');
      cfg = parseConfigText(text);
    } catch { continue; }
    const rec = {
      id: s.id,
      cc: (s.country_code || '').toUpperCase(),
      country: COUNTRY_RU[(s.country_code || '').toUpperCase()] || s.country_name || '—',
      ip: s.ip,
      host: s.hostname || s.ip,
      sessions: Number.isFinite(s.num_vpn_sessions) ? s.num_vpn_sessions : null,
      speed: Number.isFinite(s.speed_bps) ? s.speed_bps : null,
      score: Number.isFinite(s.score) ? s.score : null,
      ping: Number.isFinite(s.ping_ms) ? s.ping_ms : null,
      proto: cfg.proto,
      port: cfg.port,
    };
    light.push(rec);
    byId.set(s.id, { raw: s, cfg });
  }
  if (!light.length) throw new Error('empty server list');
  state.light = light;
  state.byId = byId;
  state.count = light.length;
  state.source = meta.source;
  state.updated_at = meta.updated_at || null;
  state.fetched_at = new Date().toISOString();
}

async function refreshFromMirror() {
  if (state.refreshing) return false;
  state.refreshing = true;
  try {
    const [rawText, commitsText] = await Promise.all([
      httpsGet(MIRROR_CONTENTS_URL, GH_HEADERS),
      httpsGet(MIRROR_COMMITS_URL, { ...GH_HEADERS, Accept: 'application/vnd.github+json' })
        .catch(() => null),
    ]);
    const payload = JSON.parse(rawText);
    let commits = null;
    try { commits = commitsText ? JSON.parse(commitsText) : null; } catch { commits = null; }
    const updatedAt = commits?.[0]?.commit?.committer?.date || new Date().toISOString();
    ingest(payload, { source: 'live', updated_at: updatedAt });
    try {
      fs.writeFileSync(CACHE_FILE, JSON.stringify({
        updated_at: updatedAt, fetched_at: state.fetched_at, payload,
      }));
    } catch (e) { console.warn('cache write failed:', e.message); }
    console.log(`[data] live snapshot: ${state.count} servers, updated ${updatedAt}`);
    return true;
  } catch (e) {
    console.warn('[data] live fetch failed:', e.message);
    return false;
  } finally {
    state.refreshing = false;
  }
}

function loadInitialData() {
  // 1) живое зеркало → 2) локальный кеш прошлого запуска → 3) снимок из репозитория
  try {
    const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    ingest(c.payload, { source: 'cache', updated_at: c.updated_at });
    console.log(`[data] cache: ${state.count} servers`);
  } catch { /* нет кеша — нормально */ }

  let bootstrapped = state.count > 0;
  refreshFromMirror().then((ok) => {
    if (!ok && !bootstrapped) {
      try {
        const snap = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
        let mtime = null;
        try { mtime = fs.statSync(SNAPSHOT_FILE).mtime.toISOString(); } catch {}
        ingest(snap, { source: 'snapshot', updated_at: mtime });
        console.log(`[data] snapshot fallback: ${state.count} servers`);
      } catch (e) {
        console.error('[data] snapshot fallback failed:', e.message);
      }
    }
  });

  setInterval(() => { refreshFromMirror(); detectProbeEnv().catch(() => {}); }, REFRESH_MS);
  detectProbeEnv().catch((e) => console.warn('[probe] detect failed:', e.message));
}

/* ─────────────────────────── живая проверка TCP ─────────────────────────── */

/* ────────────────── детект среды: честная сеть или прокси ──────────────────
   Прозрачные TCP-прокси (корпоративные инспекторы, песочные контуры) принимают
   рукопожатие локально, ещё до того, как пакет дойдёт до хоста. Тогда «живой»
   становится любая адресация, и проба начала бы врать. Проверяем на заведомо
   несуществующих адресах TEST-NET: если соединение «устанавливается» — среда
   фейковит, и живые проверки отключаются честно, с объяснением в интерфейсе. */

function tryConnect(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: 2500 });
    let done = false;
    const end = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* уже закрыт */ }
      resolve(ok);
    };
    sock.once('connect', () => end(true));   // несуществующий адрес «поднялся» = прокси
    sock.once('error', () => end(false));
    sock.once('timeout', () => end(false));
  });
}

async function detectProbeEnv() {
  if (process.env.MOROZY_FORCE_PROBE === '1') {   // отладочный режим для тестов
    state.probe = { available: true, reason: 'принудительный режим (MOROZY_FORCE_PROBE)', checked_at: new Date().toISOString() };
    console.log('[probe]', state.probe.reason);
    return;
  }
  const hits = await Promise.all([
    tryConnect('198.51.100.7', 443),
    tryConnect('192.0.2.1', 80),
  ]);
  const fake = hits.some(Boolean);
  state.probe = {
    available: !fake,
    reason: fake
      ? 'сеть панели за прокси: прямые TCP-соединения поднимаются локально, проверка ничего не доказала'
      : 'прямые соединения честные — живая проверка доступна',
    checked_at: new Date().toISOString(),
  };
  console.log(`[probe] ${state.probe.reason}`);
}

/**
 * Честная проверка живости TCP-линии (работает только в честной сети).
 *
 * Реальный connect даёт настоящий RTT; затем держим сокет открытым
 * PROBE_HOLD_MS: настоящий OpenVPN-сервер молча ждёт клиентский hello,
 * мёртвый/закрытый хост отдаёт EOF или RESET. Если среда фейковит
 * соединения — см. detectProbeEnv, проба отключается на уровне API.
 */
function probeOne(ip, port) {
  return new Promise((resolve) => {
    let settled = false;
    let holdTimer = null;
    const t0 = Date.now();
    let rtt = null;
    const sock = net.connect({ host: ip, port, timeout: PROBE_TIMEOUT_MS });
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      if (holdTimer) clearTimeout(holdTimer);
      sock.removeAllListeners();
      sock.destroy();
      resolve({ alive, ms: alive ? rtt : null });
    };
    sock.once('connect', () => {
      rtt = Date.now() - t0;
      holdTimer = setTimeout(() => finish(true), PROBE_HOLD_MS);
    });
    sock.once('timeout', () => finish(false));  // connect не подоспел
    sock.once('close', () => finish(false));    // EOF/RESET от верхнего уровня
    sock.once('end', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

async function probeIds(ids) {
  if (!state.probe.available) return { available: false, reason: state.probe.reason, results: {} };
  const targets = [];
  for (const id of ids) {
    if (targets.length >= PROBE_MAX_IDS) break;
    const rec = state.light.find((r) => r.id === id);
    if (rec && rec.proto === 'tcp' && rec.port) targets.push(rec);
  }
  const results = {};
  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const rec = targets[cursor++];
      const { alive, ms } = await probeOne(rec.ip, rec.port);
      results[rec.id] = { alive, ms };
    }
  }
  await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, worker));
  // UDP-линии мы не можем проверить TCP-соединением — честно помечаем источником
  for (const id of ids) {
    if (!(id in results)) {
      const rec = state.light.find((r) => r.id === id);
      if (rec && rec.proto === 'udp') results[id] = { alive: null, source: 'vpngate' };
    }
  }
  return { available: true, results };
}

/* ─────────────────────────── HTTP ─────────────────────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/') rel = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (p === '/api/servers' && req.method === 'GET') {
      sendJson(res, 200, {
        source: state.source,
        updated_at: state.updated_at,
        fetched_at: state.fetched_at,
        count: state.count,
        refreshing: state.refreshing,
        probe: state.probe,
        servers: state.light,
      });
      return;
    }

    if (p === '/api/verify' && req.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      const rec = state.byId.get(id);
      const light = state.light.find((r) => r.id === id);
      if (!rec || !light) { sendJson(res, 404, { error: 'unknown server' }); return; }
      const raw = Buffer.from(rec.raw.openvpn_config_base64, 'base64');
      const sha = crypto.createHash('sha256').update(raw).digest('hex');
      const expected = rec.raw.openvpn_config_sha256 || null;
      const cfg = parseConfigText(raw.toString('utf8'));
      sendJson(res, 200, {
        ok: !!expected && sha === expected,
        sha16: sha.slice(0, 16),
        bytes: raw.length,
        bytes_expected: rec.raw.openvpn_config_bytes ?? null,
        proto: cfg.proto,
        port: cfg.port,
        ip: light.ip,
        country: light.country,
      });
      return;
    }

    if (p === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true, source: state.source, count: state.count,
        updated_at: state.updated_at, uptime_s: Math.round(process.uptime()),
      });
      return;
    }

    if (p === '/api/config' && req.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      const rec = state.byId.get(id);
      const light = state.light.find((r) => r.id === id);
      if (!rec || !light) { sendJson(res, 404, { error: 'unknown server' }); return; }
      const text = Buffer.from(rec.raw.openvpn_config_base64, 'base64').toString('utf8');
      const filename = `morozy-${(light.cc || 'xx').toLowerCase()}-${light.ip}.ovpn`;
      res.writeHead(200, {
        'Content-Type': 'application/x-openvpn-profile; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(text);
      return;
    }

    if (p === '/api/probe' && req.method === 'POST') {
      const body = await readBody(req);
      let ids;
      try { ids = JSON.parse(body).ids; } catch { ids = null; }
      if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) {
        sendJson(res, 400, { error: 'ids: string[] expected' });
        return;
      }
      sendJson(res, 200, await probeIds(ids));
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, p);
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
  } catch (e) {
    console.error('[http]', e);
    sendJson(res, 500, { error: 'internal error' });
  }
});

loadInitialData();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[morozy] http://0.0.0.0:${PORT}`);
});
