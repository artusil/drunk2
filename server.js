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
const os = require('os');
const { spawn, execFile } = require('child_process');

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

/* ───────────────────── VPN-менеджер: реальный туннель ─────────────────────
   Панель не «выдаёт файл», а управляет настоящим подключением: сама находит
   (и при необходимости ставит) клиент OpenVPN, запускает его с конфигом
   выбранной линии, следит за логом через management-интерфейс и показывает
   состояние туннеля, адреса и трафик. Клиент и маршруты — привилегия ОС,
   поэтому от администратора требуются один раз понятные шаги. */

const IS_WIN = process.platform === 'win32';
const VPN = {
  state: 'idle',            // idle | installing | connecting | connected | error
  proc: null,
  mgmt: null,
  mgmtPort: null,
  serverId: null,
  lines: [],                // кольцевой буфер лога openvpn
  startedAt: null,
  connectStartedAt: null,
  tunnelIp: null,
  remoteIp: null,
  rx: 0,
  tx: 0,
  exitIp: null,
  originalIp: null,
  error: null,
  _elevated: null,
  _stopping: false,
  _timeout: null,
  _reapTimer: null,
};
const LOG_MAX = 400;

function vpnLog(line) {
  const s = String(line).replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  if (!s) return;
  VPN.lines.push(s);
  if (VPN.lines.length > LOG_MAX) VPN.lines.splice(0, VPN.lines.length - LOG_MAX);
  if (VPN.state === 'connecting') {
    if (/Initialization Sequence Completed/i.test(s)) markVpnConnected();
    if (/AUTH_FAILED|TLS handshake failed|Cannot resolve host address|FATAL:|Cannot assign requested address|ERROR: Cannot/i.test(s)) {
      VPN.error = s.slice(0, 200);
    }
  }
}

function resetVpnFields() {
  clearTimeout(VPN._timeout);
  VPN.startedAt = null;
  VPN.connectStartedAt = null;
  VPN.tunnelIp = null;
  VPN.remoteIp = null;
  VPN.rx = 0;
  VPN.tx = 0;
  VPN.error = null;
  VPN._stopping = false;
}

function markVpnConnected() {
  if (VPN.state !== 'connecting') return;
  clearTimeout(VPN._timeout);
  VPN.state = 'connected';
  VPN.startedAt = Date.now();
  vpnLog('✓ туннель поднят, линия активна');
  fetchPublicIp().then((ip) => { if (ip) VPN.exitIp = ip; });
}

function findOpenVpn() {
  const names = IS_WIN ? ['openvpn.exe'] : ['openvpn'];
  const dirs = IS_WIN
    ? [
        process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'OpenVPN', 'bin') : null,
        process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'OpenVPN', 'bin') : null,
        'C:\\Program Files\\OpenVPN\\bin',
        'C:\\Program Files (x86)\\OpenVPN\\bin',
      ].filter(Boolean)
    : ['/usr/sbin', '/usr/local/sbin', '/usr/bin', '/usr/local/bin', '/sbin'];
  const candidates = [...dirs.map((d) => names.map((n) => path.join(d, n))),
    ...(process.env.PATH || '').split(path.delimiter).flatMap((d) => names.map((n) => path.join(d, n)))];
  for (const p of candidates) {
    try { if (p && fs.existsSync(p)) return p; } catch { /* пропускаем */ }
  }
  return null;
}

async function checkElevated() {
  if (!IS_WIN) {
    VPN._elevated = typeof process.getuid === 'function' && process.getuid() === 0;
    return VPN._elevated;
  }
  if (VPN._elevated != null) return VPN._elevated;
  // каноничная проверка токена; net session на части редакций Windows врёт
  return new Promise((resolve) => {
    const ps = "(New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole('Administrators')";
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 8000 }, (err, stdout) => {
      if (!err && stdout) { VPN._elevated = stdout.trim() === 'True'; resolve(VPN._elevated); return; }
      execFile('net', ['session'], (e2) => { VPN._elevated = !e2; resolve(VPN._elevated); });
    });
  });
}

async function fetchPublicIp() {
  try {
    const t = (await httpsGet('https://api.ipify.org', {}, 5000)).trim();
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(t) ? t : null;
  } catch { return null; }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function connectMgmt(port) {
  let buf = '';
  let attempt = 0;
  const tryOnce = () => {
    if (VPN.state !== 'connecting' && VPN.state !== 'connected') return;
    if (VPN.mgmt) return;
    const s = net.connect(port, '127.0.0.1');
    s.setTimeout(3000);
    s.on('connect', () => {
      VPN.mgmt = s;
      vpnLog('management: подключён');
      try { s.write('state\n'); } catch { /* закрыт */ }
    });
    s.on('data', (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line || line.startsWith('>')) continue;
        if (line.startsWith('ENTER PASSWORD')) { try { s.write('\n'); } catch {} continue; }
        if (line.startsWith('SUCCESS:')) continue;
        if (line.startsWith('CONNECTED,SUCCESS')) {
          const f = line.split(',');
          if (f[3]) VPN.tunnelIp = f[3];
          if (f[4]) VPN.remoteIp = f[4];
          if (f[5] != null) VPN.rx = Number(f[5]) || 0;
          if (f[6] != null) VPN.tx = Number(f[6]) || 0;
          markVpnConnected();
        }
      }
    });
    const drop = () => {
      if (VPN.mgmt === s) VPN.mgmt = null;
      try { s.destroy(); } catch { /* уже закрыт */ }
      attempt += 1;
      if (attempt < 40 && (VPN.state === 'connecting' || VPN.state === 'connected')) {
        setTimeout(tryOnce, 800);
      }
    };
    s.on('error', drop);
    s.on('timeout', drop);
    s.on('close', () => { if (VPN.mgmt === s) VPN.mgmt = null; });
  };
  tryOnce();
}

async function vpnStatus() {
  if (VPN.mgmt && VPN.state === 'connected') {
    try { VPN.mgmt.write('state\n'); } catch { /* сокет умер */ }
  }
  await checkElevated();
  const bin = findOpenVpn();
  return {
    state: VPN.state,
    client: { found: !!bin, path: bin },
    elevated: !!VPN._elevated,
    platform: process.platform,
    server: VPN.serverId ? (state.light.find((r) => r.id === VPN.serverId) || null) : null,
    uptime_s: VPN.startedAt ? Math.round((Date.now() - VPN.startedAt) / 1000) : null,
    tunnel_ip: VPN.tunnelIp,
    remote_ip: VPN.remoteIp,
    rx: VPN.rx,
    tx: VPN.tx,
    exit_ip: VPN.exitIp,
    original_ip: VPN.originalIp,
    exit_changed: !!(VPN.exitIp && VPN.originalIp && VPN.exitIp !== VPN.originalIp),
    error: VPN.error,
    log_tail: VPN.lines.slice(-12),
  };
}

async function vpnConnect(id) {
  if (VPN.state === 'connecting' || VPN.state === 'connected') return { already: true, state: VPN.state };
  if (VPN.state === 'installing') return { installing: true };
  const rec = state.light.find((r) => r.id === id);
  const full = state.byId.get(id);
  if (!rec || !full) return { error: 'неизвестная линия' };

  VPN.error = null;
  await checkElevated();
  const bin = findOpenVpn();

  // порядок проверок: на Windows сначала права (и установка, и туннель — от админа),
  // затем наличие клиента; на Linux/macOS — сначала клиент, потом root
  if (IS_WIN && !VPN._elevated) return { need_admin: true, platform: process.platform };
  if (!bin) {
    return {
      need_install: true,
      platform: process.platform,
      elevated: !!VPN._elevated,
      winget: 'winget install -e --id OpenVPN.OpenVPN --accept-source-agreements --accept-package-agreements',
      apt: 'sudo apt install openvpn',
      brew: 'brew install --cask openvpn',
    };
  }
  if (!IS_WIN && !VPN._elevated) return { need_admin: true, platform: process.platform };

  const raw = Buffer.from(full.raw.openvpn_config_base64, 'base64');
  const cfgPath = path.join(os.tmpdir(), `morozy-${rec.ip.replace(/\./g, '_')}.ovpn`);
  try { fs.writeFileSync(cfgPath, raw); } catch (e) { return { error: `не удалось записать конфиг: ${e.message}` }; }

  VPN.serverId = id;
  VPN.state = 'connecting';
  VPN.connectStartedAt = Date.now();
  VPN._stopping = false;
  VPN.lines = [];
  vpnLog(`линия: ${rec.country} · ${rec.ip}:${rec.port} (${rec.proto})`);

  let proc;
  try {
    const mgmtPort = await freePort();
    proc = spawn(bin, ['--config', cfgPath, '--management', '127.0.0.1', String(mgmtPort), '--verb', '3'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    VPN.mgmtPort = mgmtPort;
  } catch (e) {
    VPN.state = 'error';
    VPN.error = `не удалось запустить OpenVPN: ${e.message}`;
    return { error: VPN.error };
  }
  VPN.proc = proc;

  proc.stdout.on('data', (d) => String(d).split(/\r?\n/).forEach(vpnLog));
  proc.stderr.on('data', (d) => String(d).split(/\r?\n/).forEach(vpnLog));
  proc.on('error', (e) => { vpnLog(`ошибка запуска: ${e.message}`); });
  proc.on('exit', (code, sig) => {
    vpnLog(`openvpn завершён (код ${code}, сигнал ${sig || '—'})`);
    const wasStopping = VPN._stopping;
    VPN.proc = null;
    if (VPN.mgmt) { try { VPN.mgmt.destroy(); } catch {} VPN.mgmt = null; }
    if (wasStopping) { VPN.state = 'idle'; resetVpnFields(); return; }
    if (VPN.state === 'connected' || VPN.state === 'connecting') {
      if (code === 0 || sig) { VPN.state = 'idle'; resetVpnFields(); }
      else {
        VPN.state = 'error';
        const tail = VPN.lines.filter((l) => /error|fatal|failed|refused/i.test(l)).pop();
        VPN.error = (tail || VPN.error || `OpenVPN завершился с кодом ${code}`).slice(0, 200);
      }
    }
  });

  connectMgmt(VPN.mgmtPort);
  VPN._timeout = setTimeout(() => {
    if (VPN.state !== 'connecting') return;
    VPN.state = 'error';
    const tail = VPN.lines.filter((l) => /error|fatal|failed|timeout/i.test(l)).pop();
    VPN.error = (tail || 'нет ответа от линии за 40 секунд').slice(0, 200);
    VPN._stopping = true;
    try { proc.kill(); } catch { /* уже умер */ }
    setTimeout(() => { VPN._stopping = false; }, 500);
  }, 40000);

  return { ok: true, state: VPN.state };
}

async function vpnDisconnect() {
  if (VPN.state === 'idle') return { ok: true };
  VPN._stopping = true;
  if (VPN.mgmt) { try { VPN.mgmt.write('signal SIGTERM\n'); } catch { /* закрыт */ } }
  if (VPN.proc) { try { VPN.proc.kill(); } catch { /* уже умер */ } }
  const t0 = Date.now();
  while (VPN.proc && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 120));
  if (VPN.proc) { try { VPN.proc.kill('SIGKILL'); } catch { /* уже умер */ } VPN.proc = null; }
  if (VPN.mgmt) { try { VPN.mgmt.destroy(); } catch {} VPN.mgmt = null; }
  vpnLog('✗ туннель отключён');
  VPN.state = 'idle';
  resetVpnFields();
  return { ok: true };
}

async function vpnInstall() {
  if (!IS_WIN) return { error: 'автоустановка поддерживается только на Windows' };
  await checkElevated();
  if (!VPN._elevated) return { need_admin: true };
  if (VPN.state === 'installing') return { installing: true };
  if (findOpenVpn()) return { ok: true, already: true };

  VPN.state = 'installing';
  VPN.error = null;
  VPN.lines = [];
  vpnLog('ставим OpenVPN через winget…');

  let ps;
  try {
    ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      'winget install -e --id OpenVPN.OpenVPN --accept-source-agreements --accept-package-agreements --disable-interactivity'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    VPN.state = 'error';
    VPN.error = `не удалось запустить установку: ${e.message}`;
    return { error: VPN.error };
  }
  ps.stdout.on('data', (d) => String(d).split(/\r?\n/).forEach(vpnLog));
  ps.stderr.on('data', (d) => String(d).split(/\r?\n/).forEach(vpnLog));
  ps.on('error', (e) => vpnLog(`winget: ${e.message}`));
  ps.on('exit', (code) => {
    vpnLog(`winget завершён (код ${code})`);
    if (findOpenVpn()) { VPN.state = 'idle'; return; }
    // клиент ставится с задержкой — ждём появления бинаря
    const t0 = Date.now();
    clearInterval(VPN._reapTimer);
    VPN._reapTimer = setInterval(() => {
      if (findOpenVpn()) {
        clearInterval(VPN._reapTimer);
        VPN._reapTimer = null;
        vpnLog('✓ OpenVPN установлен');
        if (VPN.state === 'installing') VPN.state = 'idle';
      } else if (Date.now() - t0 > 180000) {
        clearInterval(VPN._reapTimer);
        VPN._reapTimer = null;
        VPN.state = 'error';
        VPN.error = 'установка не завершилась за 3 минуты — проверьте winget или поставьте клиент вручную';
      }
    }, 2000);
  });
  return { ok: true, started: true };
}

async function vpnElevate() {
  if (!IS_WIN) return { error: 'автоповышение прав доступно только на Windows — запустите сервер от root' };
  await checkElevated();
  if (VPN._elevated) return { ok: true, already: true };

  const marker = path.join(DATA_DIR, '.elevated');
  try { fs.unlinkSync(marker); } catch { /* не было */ }

  const arg = `/c cd /d "${ROOT}" && set "PORT=${PORT}" && node server.js`;
  const command = `Start-Process -FilePath 'cmd.exe' -ArgumentList '${arg.replace(/'/g, "''")}' -Verb RunAs -PassThru | Out-Null`;
  console.log('[vpn] elevate: запрос прав администратора…');
  console.log('[vpn] elevate: PS →', command);

  let ps;
  let psOut = '';
  try {
    ps = spawn('powershell.exe', ['-NoProfile', '-Command', command],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  } catch (e) {
    console.log('[vpn] elevate: spawn failed:', e.message);
    return { error: `не удалось запросить права: ${e.message}` };
  }
  const collect = (d) => { psOut += String(d); if (psOut.length > 2000) psOut = psOut.slice(-2000); };
  ps.stdout.on('data', collect);
  ps.stderr.on('data', collect);
  ps.on('error', (e) => { console.log('[vpn] elevate: powershell error:', e.message); psOut += ` ${e.message}`; });
  ps.unref();

  return await new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearInterval(iv);
      clearTimeout(to);
      console.log('[vpn] elevate: результат →', JSON.stringify(v));
      resolve(v);
    };
    const iv = setInterval(() => {
      try {
        const st = fs.statSync(marker);
        if (Date.now() - st.mtimeMs < 120000) {
          console.log('[vpn] elevate: новая копия запущена — уступаем порт');
          done({ ok: true, restarting: true });
          setTimeout(() => process.exit(0), 1200);   // отдаём ответ и уступаем порт новой копии
        }
      } catch { /* маркера ещё нет */ }
    }, 400);
    ps.on('exit', (code) => {
      console.log('[vpn] elevate: powershell завершён, код', code, '|', psOut.trim().slice(-400));
      if (code && code !== 0) {
        done({
          cancelled: true,
          error: `Windows отклонила запуск (код ${code})${psOut.trim() ? `: ${psOut.trim().slice(-160)}` : ''}`,
        });
      }
    });
    const to = setTimeout(() => {
      done({ cancelled: true, error: 'новая копия панели не поднялась — посмотрите окно консоли или используйте .bat' });
    }, 30000);
  });
}

/** Однострочный .bat: запускает панель от имени администратора (UAC один раз).
 *  Флаг elevated в аргументе гарантирует отсутствие петли, даже если проверка
 *  прав ОС даст ложный результат. */
function elevateBatContent() {
  return [
    '@echo off',
    'chcp 65001 >nul',
    'title MOROZ VPN',
    'if "%~1"=="elevated" goto run',
    'powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -ArgumentList elevated -Verb RunAs"',
    'exit /b',
    ':run',
    `cd /d "${ROOT}"`,
    `set "PORT=${PORT}"`,
    'node server.js',
    'echo.',
    'echo Server stopped. Press any key...',
    'pause >nul',
  ].join('\r\n');
}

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
  // маркер новой копии процесса (нужен для смены прав на Windows)
  if (IS_WIN) {
    try {
      fs.writeFileSync(path.join(DATA_DIR, '.elevated'), `pid=${process.pid} ${new Date().toISOString()}`);
    } catch { /* нет прав на запись — не критично */ }
  }
  // запоминаем исходный IP — после подключения сравним и покажем, что он сменился
  fetchPublicIp().then((ip) => {
    if (ip) { VPN.originalIp = ip; console.log('[vpn] исходный IP:', ip); }
  });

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
      'Cache-Control': 'no-cache',   // панель обновляется часто — не кэшируем ничего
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

    /* ── управление настоящим VPN-подключением ── */
    if (p === '/api/vpn/status' && req.method === 'GET') {
      sendJson(res, 200, await vpnStatus());
      return;
    }
    if (p === '/api/vpn/connect' && req.method === 'POST') {
      const body = await readBody(req);
      let id;
      try { id = JSON.parse(body).id; } catch { id = null; }
      if (typeof id !== 'string') { sendJson(res, 400, { error: 'id ожидается' }); return; }
      sendJson(res, 200, await vpnConnect(id));
      return;
    }
    if (p === '/api/vpn/disconnect' && req.method === 'POST') {
      sendJson(res, 200, await vpnDisconnect());
      return;
    }
    if (p === '/api/vpn/install' && req.method === 'POST') {
      sendJson(res, 200, await vpnInstall());
      return;
    }
    if (p === '/api/vpn/elevate' && req.method === 'POST') {
      sendJson(res, 200, await vpnElevate());
      return;
    }
    if (p === '/api/vpn/elevate.bat' && req.method === 'GET') {
      const body = elevateBatContent();
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="morozy-admin.bat"',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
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

/* Слушаем порт с повторами: при автоповышении прав новая копия стартует,
   пока старая ещё держит порт — без ретраев она бы упала на EADDRINUSE. */
let listenAttempt = 0;
let isListening = false;
server.on('error', (e) => {
  if (isListening) { console.error('[morozy] server error:', e.message); return; }
  if (e.code === 'EADDRINUSE' && listenAttempt < 60) {
    listenAttempt += 1;
    if (listenAttempt === 1 || listenAttempt % 10 === 0) {
      console.log(`[morozy] порт ${PORT} занят — ждём и пробуем (${listenAttempt}/60)…`);
    }
    setTimeout(() => { server.listen(PORT, '0.0.0.0'); }, 500);
  } else {
    console.error('[morozy] не удалось слушать порт:', e.message);
    process.exit(1);
  }
});
server.listen(PORT, '0.0.0.0', () => {
  isListening = true;
  console.log(`[morozy] http://0.0.0.0:${PORT}`);
});
