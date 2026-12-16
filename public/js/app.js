/* ═══════════════════════════════════════════════════════════
   МОРОЗ — панель публичных VPN-линий
   ═══════════════════════════════════════════════════════════ */
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ───────────────────────── состояние ───────────────────────── */
const S = {
  servers: [],            // лёгкие записи с сервера
  pings: new Map(),       // id -> { alive, ms, t } | { alive:null, source:'vpngate', t }
  selected: null,
  busy: false,
  probe: { available: false, reason: '' },
  vpn: { state: 'idle', platform: null, elevated: false, client: { found: false } },
  filters: { q: '', country: '', proto: 'all', sort: 'ping' },
  favs: new Set(JSON.parse(localStorage.getItem('morozy.favs') || '[]')),
  meta: { source: 'snapshot', updated_at: null, count: 0 },
  theme: localStorage.getItem('morozy.theme') || 'ny',
};

/* ───────────────────────── утилиты ───────────────────────── */
const flagOf = (cc) => {
  if (!cc || cc.length !== 2) return '🏳';
  const A = 0x1f1e6;
  return String.fromCodePoint(A + cc.charCodeAt(0) - 65, A + cc.charCodeAt(1) - 65);
};

const fmtSpeed = (bps) => {
  if (bps == null) return null;
  const mbps = bps / 1e6;              // speed_bps зеркала — биты в секунду
  if (mbps >= 100) return { v: Math.round(mbps), u: 'Мбит/с' };
  if (mbps >= 10) return { v: mbps.toFixed(0), u: 'Мбит/с' };
  if (mbps >= 1) return { v: mbps.toFixed(1), u: 'Мбит/с' };
  return { v: Math.round(bps / 1e3), u: 'Кбит/с' };
};

const fmtTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
};

const pingClass = (srv, p) => {
  if (!p) return 'src';                       // данных живой проверки нет — пунктир с пингом VPN Gate
  if (p.alive === false) return 'bad';        // живая проверка: соединения нет
  if (p.alive === null) return 'src';         // UDP — данные зеркала
  const ms = p.ms ?? srv.ping ?? 9999;        // живой замер, иначе пинг VPN Gate
  if (ms < 100) return 'good';
  if (ms < 250) return 'mid';
  return 'bad';
};

const pingText = (srv, p) => {
  if (p && p.alive === false) return 'нет';
  if (p && p.ms != null) return String(p.ms);
  return srv.ping != null ? String(srv.ping) : '—';
};

const pingTitle = (srv, p) => {
  if (p && p.alive === false) return 'живая проверка: соединение не установлено';
  if (p && p.alive === true && p.ms != null) return `живой замер: ${p.ms} мс (RTT этого узла)`;
  if (p && p.alive === true) return 'живая проверка: соединение установлено';
  if (p && p.alive === null) return 'UDP нельзя проверить TCP-соединением — данные мониторинга VPN Gate';
  return 'данные мониторинга VPN Gate · прямая проверка недоступна из этой сети';
};

const effPing = (srv) => {
  const p = S.pings.get(srv.id);
  if (p && p.alive === false) return 100000;  // мёртвые — в конец списка
  if (p && p.ms != null) return p.ms;
  return srv.ping != null ? srv.ping : 99999;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ───────────────────────── тосты ───────────────────────── */
function toast(msg, kind = 'info', ms = 4200) {
  const el = document.createElement('div');
  el.className = `toast ${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''}`;
  const icon = kind === 'ok' ? '#i-check' : kind === 'err' ? '#i-x' : '#i-bolt';
  el.innerHTML = `<svg class="ic" aria-hidden="true"><use href="${icon}"/></svg><span></span>`;
  el.lastElementChild.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, ms);
}

/* ───────────────────────── тема ───────────────────────── */
function applyTheme(theme) {
  S.theme = theme;
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('morozy.theme', theme);
  if (theme === 'ny') startSnow(); else stopSnow();
}
$('#theme-toggle').addEventListener('click', () => {
  applyTheme(S.theme === 'ny' ? 'classic' : 'ny');
});

/* ───────────────────────── снег ───────────────────────── */
const snowCv = $('#snow');
const snowCtx = snowCv.getContext('2d');
let flakes = [], snowRaf = 0, snowOn = false;

function resizeSnow() {
  snowCv.width = innerWidth * devicePixelRatio;
  snowCv.height = innerHeight * devicePixelRatio;
}
function makeFlakes() {
  const n = Math.min(120, Math.round(innerWidth / 12));
  flakes = Array.from({ length: n }, () => ({
    x: Math.random() * innerWidth,
    y: Math.random() * innerHeight,
    r: 0.8 + Math.random() * 2.2,
    vy: 0.25 + Math.random() * 0.7,
    ph: Math.random() * Math.PI * 2,
    sw: 0.3 + Math.random() * 0.7,
    op: 0.25 + Math.random() * 0.5,
  }));
}
function snowFrame() {
  if (!snowOn) return;
  const w = innerWidth, h = innerHeight;
  snowCtx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  snowCtx.clearRect(0, 0, w, h);
  snowCtx.fillStyle = '#fff';
  for (const f of flakes) {
    f.y += f.vy;
    f.ph += 0.01;
    f.x += Math.sin(f.ph) * f.sw;
    if (f.y > h + 6) { f.y = -6; f.x = Math.random() * w; }
    if (f.x > w + 6) f.x = -6;
    if (f.x < -6) f.x = w + 6;
    snowCtx.globalAlpha = f.op;
    snowCtx.beginPath();
    snowCtx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
    snowCtx.fill();
  }
  snowCtx.globalAlpha = 1;
  snowRaf = requestAnimationFrame(snowFrame);
}
function startSnow() {
  if (REDUCED || snowOn) return;
  snowOn = true;
  resizeSnow(); makeFlakes(); snowFrame();
}
function stopSnow() {
  snowOn = false;
  cancelAnimationFrame(snowRaf);
  snowCtx.clearRect(0, 0, snowCv.width, snowCv.height);
}
addEventListener('resize', () => { if (snowOn) { resizeSnow(); makeFlakes(); } });

/* ───────────────────────── гирлянда ───────────────────────── */
function buildGarland() {
  const path = $('#garland-path');
  const holder = $('#bulbs');
  if (!path || !holder) return;
  const len = path.getTotalLength();
  const colors = ['#ff5c5c', '#ffd166', '#6ee7ff', '#5ce0a0'];
  const step = 52;
  let i = 0;
  for (let d = 14; d < len - 10; d += step, i++) {
    const pt = path.getPointAtLength(d);
    const b = document.createElement('span');
    b.className = 'bulb';
    b.style.left = `${(pt.x / 1200) * 100}%`;
    b.style.top = `${(pt.y / 46) * 100}%`;
    b.style.setProperty('--c', colors[i % colors.length]);
    b.style.setProperty('--d', `${(i % 7) * 0.27}s`);
    holder.appendChild(b);
  }
}

/* ───────────────────────── обратный отсчёт ───────────────────────── */
function tickCountdown() {
  const el = $('#cd-value');
  if (!el) return;
  const now = new Date();
  const target = new Date(now.getFullYear() + 1, 0, 1);
  // уже наступивший Новый год (1–1 января) — показываем поздравление
  if (now.getMonth() === 0 && now.getDate() === 1) {
    el.textContent = 'с Новым годом! 🎄';
    return;
  }
  let diff = Math.max(0, target - now);
  const d = Math.floor(diff / 864e5); diff -= d * 864e5;
  const h = Math.floor(diff / 36e5); diff -= h * 36e5;
  const m = Math.floor(diff / 6e4); diff -= m * 6e4;
  const s = Math.floor(diff / 1e3);
  const text = `${d} дн ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  if (el.textContent !== text) {
    el.textContent = text;
    el.classList.remove('tick');
    void el.offsetWidth;
    el.classList.add('tick');
  }
}

/* ───────────────────────── конфетти ───────────────────────── */
const fxCv = $('#fx');
const fxCtx = fxCv.getContext('2d');
let fxParticles = [], fxFrames = 0;

function confettiBurst(x, y) {
  if (REDUCED) return;
  fxCv.width = innerWidth * devicePixelRatio;
  fxCv.height = innerHeight * devicePixelRatio;
  const colors = ['#f2c14e', '#ff9f43', '#7fd4ff', '#3ddc84', '#ff5c5c', '#ffffff'];
  for (let i = 0; i < 130; i++) {
    const a = Math.random() * Math.PI * 2;
    const sp = 3 + Math.random() * 8.5;
    fxParticles.push({
      x, y,
      vx: Math.cos(a) * sp,
      vy: Math.sin(a) * sp - 3.5,
      rot: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 0.35,
      w: 5 + Math.random() * 6,
      h: 3 + Math.random() * 4,
      c: colors[(Math.random() * colors.length) | 0],
      life: 1,
      round: Math.random() < 0.35,
    });
  }
  if (!fxFrames) fxLoop();
}
function fxLoop() {
  fxCtx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  fxCtx.clearRect(0, 0, innerWidth, innerHeight);
  fxParticles = fxParticles.filter((p) => p.life > 0);
  if (!fxParticles.length) { fxFrames = 0; return; }
  fxFrames = 1;
  for (const p of fxParticles) {
    p.vy += 0.16;
    p.vx *= 0.99;
    p.x += p.vx;
    p.y += p.vy;
    p.rot += p.vr;
    p.life -= 0.0075;
    fxCtx.save();
    fxCtx.translate(p.x, p.y);
    fxCtx.rotate(p.rot);
    fxCtx.globalAlpha = Math.max(0, Math.min(1, p.life));
    fxCtx.fillStyle = p.c;
    if (p.round) {
      fxCtx.beginPath();
      fxCtx.arc(0, 0, p.w / 2.4, 0, Math.PI * 2);
      fxCtx.fill();
    } else {
      fxCtx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
    }
    fxCtx.restore();
  }
  requestAnimationFrame(fxLoop);
}

/* ───────────────────────── состояние UI ───────────────────────── */
function setState(kind, title, sub) {
  const dot = $('#status-dot');
  const t = $('#state-title');
  const s = $('#state-sub');
  dot.dataset.state = kind === 'ready' ? 'ready' : kind === 'work' ? 'work' : 'off';
  t.dataset.state = kind === 'ready' ? 'ready' : kind === 'work' ? 'work' : 'off';
  t.textContent = title;
  if (sub != null) s.innerHTML = sub;
}

function setProgress(frac) {
  const C = 339.3;
  $('.power-progress .bar').style.strokeDashoffset = String(C * (1 - frac));
}

function resetSteps() {
  $$('#steps li').forEach((li) => li.classList.remove('active', 'done', 'fail'));
  setProgress(0);
}

function markStep(name, status) {
  const li = $(`#steps li[data-step="${name}"]`);
  if (!li) return;
  li.classList.remove('active', 'done', 'fail');
  li.classList.add(status);
}

function renderPicked() {
  const srv = S.servers.find((x) => x.id === S.selected);
  const empty = $('#picked-empty');
  const card = $('#picked-card');
  $('#btn-download').disabled = !srv;
  if (!srv) {
    empty.hidden = false;
    card.hidden = true;
    return;
  }
  empty.hidden = true;
  card.hidden = false;
  $('#pk-flag').textContent = flagOf(srv.cc);
  $('#pk-country').textContent = srv.country;
  $('#pk-ip').textContent = `${srv.ip}:${srv.port ?? '—'} · ${srv.host}`;
  const chip = $('#pk-proto');
  chip.textContent = srv.proto === 'udp' ? `UDP ${srv.port ?? ''}`.trim() : `TCP ${srv.port ?? ''}`.trim();
  chip.className = `proto-chip ${srv.proto === 'udp' ? 'udp' : srv.port === 443 ? 'p443' : ''}`;
  const p = S.pings.get(srv.id);
  const pill = $('#pk-ping');
  pill.className = `ping-pill ${pingClass(srv, p)}`;
  const base = pingText(srv, p);
  pill.textContent = base === 'нет' || base === '—' ? base : `${base} мс`;
  pill.title = pingTitle(srv, p);
}

/* ───────────────────────── список ───────────────────────── */
function filtered() {
  const { q, country, proto, sort } = S.filters;
  const qq = q.trim().toLowerCase();
  let list = S.servers.filter((s) => {
    if (country && s.cc !== country) return false;
    if (proto === 'udp' && s.proto !== 'udp') return false;
    if (proto === 'tcp' && s.proto !== 'tcp') return false;
    if (proto === 'tcp443' && !(s.proto === 'tcp' && s.port === 443)) return false;
    if (qq) {
      const hay = `${s.country} ${s.ip} ${s.host} ${s.cc}`.toLowerCase();
      if (!hay.includes(qq)) return false;
    }
    return true;
  });
  const by = {
    ping: (a, b) => effPing(a) - effPing(b),
    speed: (a, b) => (b.speed ?? -1) - (a.speed ?? -1),
    sessions: (a, b) => (b.sessions ?? -1) - (a.sessions ?? -1),
    country: (a, b) => a.country.localeCompare(b.country, 'ru') || effPing(a) - effPing(b),
  };
  list.sort(by[sort] || by.ping);
  // избранное — наверх, если включена сортировка по пингу? нет, просто сортировка
  return list;
}

function rowHTML(s, i) {
  const p = S.pings.get(s.id);
  const speed = fmtSpeed(s.speed);
  const protoCls = s.proto === 'udp' ? 'udp' : s.port === 443 ? 'p443' : '';
  const protoTxt = s.proto === 'udp' ? `UDP ${s.port ?? ''}`.trim() : `TCP ${s.port ?? ''}`.trim();
  const fav = S.favs.has(s.id) ? ' on' : '';
  const sel = S.selected === s.id ? ' sel' : '';
  const pcls = pingClass(s, p);
  const ptxt = pingText(s, p);
  const ptitle = pingTitle(s, p);
  return `<div class="row${sel}" role="row" tabindex="0" data-id="${s.id}" style="--i:${i}">
    <span class="c-flag" role="cell"><span class="flag">${flagOf(s.cc)}</span></span>
    <span class="c-name" role="cell">
      <span class="r-country">${s.country}</span>
      <span class="r-ip">${s.ip} · ${s.host}</span>
    </span>
    <span class="c-proto" role="cell"><span class="proto-chip ${protoCls}">${protoTxt}</span></span>
    <span class="c-sess num" role="cell"><svg class="ic" aria-hidden="true"><use href="#i-users"/></svg>${s.sessions ?? '—'}</span>
    <span class="c-speed num" role="cell">${speed ? `<b>${speed.v}</b><em>${speed.u}</em>` : '<b>—</b>'}</span>
    <span class="c-ping num" role="cell"><span class="ping-pill ${pcls}" title="${ptitle}">${ptxt}</span></span>
    <span class="c-act" role="cell">
      <button class="act-btn star${fav}" type="button" data-act="fav" title="В избранное" aria-label="В избранное"><svg class="ic"><use href="#i-star"/></svg></button>
      <button class="act-btn dl" type="button" data-act="dl" title="Скачать .ovpn" aria-label="Скачать конфиг"><svg class="ic"><use href="#i-download"/></svg></button>
    </span>
  </div>`;
}

function renderList() {
  const holder = $('#rows');
  const prevScroll = holder.scrollTop;
  const list = filtered();
  if (!list.length) {
    holder.innerHTML = `<div class="empty">
      <svg class="ic" aria-hidden="true"><use href="#i-snowflake"/></svg>
      <b>Ничего не найдено</b>
      Попробуйте другой запрос или сбросьте фильтры
    </div>`;
    return;
  }
  holder.innerHTML = list.map(rowHTML).join('');
  holder.scrollTop = prevScroll;
  // первая отрисовка — со ступенчатой анимацией, дальше только без неё
  if (holder.dataset.done) holder.classList.add('no-anim');
  else holder.dataset.done = '1';
}

function refreshListSub() {
  const { source, updated_at, count } = S.meta;
  const srcLabel = source === 'live' ? '<span class="src-live">live</span>'
    : source === 'cache' ? '<span class="src-cache">кеш</span>'
    : '<span class="src-snapshot">снимок</span>';
  $('#list-sub').innerHTML =
    `${count} линий <span class="dot">·</span> зеркало VPN&nbsp;Gate <span class="dot">·</span> ${srcLabel} ${fmtTime(updated_at)}`;
}

function fillCountrySelect() {
  const sel = $('#f-country');
  const counts = new Map();
  for (const s of S.servers) counts.set(s.cc, (counts.get(s.cc) || 0) + 1);
  const entries = [...counts.entries()].sort((a, b) =>
    (S.servers.find((s) => s.cc === a[0])?.country || '').localeCompare(
      S.servers.find((s) => s.cc === b[0])?.country || '', 'ru'));
  sel.innerHTML = '<option value="">Все страны</option>' +
    entries.map(([cc, n]) => {
      const name = S.servers.find((s) => s.cc === cc)?.country || cc;
      return `<option value="${cc}">${flagOf(cc)} ${name} (${n})</option>`;
    }).join('');
}

function updateMiniStats() {
  $('#st-servers').textContent = S.servers.length;
  $('#st-countries').textContent = new Set(S.servers.map((s) => s.cc)).size;
  $('#st-updated').textContent = fmtTime(S.meta.updated_at);
}

/* ───────────────────────── проверка линий ───────────────────────── */
function applyProbeAvailability() {
  const btn = $('#btn-probe-all');
  const note = $('#foot-probe-note');
  const stepText = $('#steps li[data-step="check"] span');
  if (S.probe.available) {
    btn.disabled = false;
    btn.title = 'Открыть соединение с каждой TCP-линией и проверить живость';
    if (note) note.textContent = 'Прямая проверка доступна: пинг без пунктира — живое соединение подтверждено, мс — RTT этого узла.';
    if (stepText) stepText.textContent = 'Проверка линии';
  } else {
    btn.disabled = true;
    btn.title = S.probe.reason || 'Прямая проверка недоступна из этой сети';
    if (note) note.textContent = S.probe.reason
      ? `Прямая проверка недоступна: ${S.probe.reason}.`
      : 'Прямая проверка недоступна из этой сети.';
    if (stepText) stepText.textContent = 'Проверка конфига';
  }
}

async function probe(ids) {
  if (!ids.length) return {};
  const res = await fetch('/api/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
  if (!res.ok) throw new Error(`probe HTTP ${res.status}`);
  const data = await res.json();
  if (data.available === false) {
    S.probe = { available: false, reason: data.reason || '' };
    applyProbeAvailability();
    return null;
  }
  const now = Date.now();
  for (const [id, r] of Object.entries(data.results || {})) {
    if (r.source === 'vpngate') {
      S.pings.set(id, { alive: null, source: true, t: now });            // UDP — данные зеркала
    } else {
      S.pings.set(id, {
        alive: !!r.alive,
        ms: typeof r.ms === 'number' ? r.ms : null,
        t: now,
      });
    }
  }
  return data.results || {};
}

function updateRowPing(id) {
  const row = $(`#rows .row[data-id="${CSS.escape(id)}"]`);
  if (!row) return;
  const srv = S.servers.find((x) => x.id === id);
  const p = S.pings.get(id);
  const pill = row.querySelector('.ping-pill');
  if (!pill || !srv) return;
  pill.className = `ping-pill ${pingClass(srv, p)}`;
  pill.textContent = pingText(srv, p);
  pill.title = pingTitle(srv, p);
}

async function probeAll() {
  if (S.busy) return;
  if (!S.probe.available) { toast(S.probe.reason || 'Прямая проверка недоступна из этой сети', 'err'); return; }
  const targets = S.servers.filter((s) => s.proto === 'tcp').map((s) => s.id);
  if (!targets.length) { toast('Проверять нечего — UDP-линии идут с данными зеркала', 'info'); return; }
  S.busy = true;
  $('#btn-probe-all').disabled = true;
  const wrap = $('#probe-progress');
  const bar = $('#probe-bar');
  const label = $('#probe-label');
  wrap.hidden = false;
  const CHUNK = 55;
  let done = 0;
  try {
    for (let i = 0; i < targets.length; i += CHUNK) {
      const chunk = targets.slice(i, i + CHUNK);
      const results = await probe(chunk);
      if (results === null) break;                 // среда не позволяет — выходим честно
      for (const id of chunk) updateRowPing(id);
      done += chunk.length;
      bar.style.width = `${Math.round((done / targets.length) * 100)}%`;
      label.textContent = `${done} / ${targets.length}`;
      if (S.selected && chunk.includes(S.selected)) renderPicked();
    }
    renderList();
    toast(`Проверено линий: ${done}`, 'ok');
  } catch (e) {
    toast(`Не удалось проверить: ${e.message}`, 'err');
  } finally {
    S.busy = false;
    $('#btn-probe-all').disabled = false;
    setTimeout(() => { wrap.hidden = true; bar.style.width = '0%'; }, 900);
  }
}

async function autoProbeTop(n = 12) {
  if (!S.probe.available) return;
  const top = S.servers
    .filter((s) => s.proto === 'tcp' && s.ping != null)
    .sort((a, b) => a.ping - b.ping)
    .slice(0, n)
    .map((s) => s.id);
  try {
    const results = await probe(top);
    if (!results) return;
    for (const id of top) updateRowPing(id);
    renderPicked();
  } catch { /* тихо: список и так работает на данных зеркала */ }
}

/* ───────────────────────── состояние VPN-подключения ───────────────────────── */
async function postJSON(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

function fmtUptime(sec) {
  if (sec == null) return '—';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h} ч ` : '') + `${String(m).padStart(2, '0')} мин ${String(s).padStart(2, '0')} с`;
}

function fmtBytes(b) {
  if (!b) return '0 КБ';
  if (b < 1024) return `${b} Б`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} КБ`;
  if (b < 1073741824) return `${(b / 1048576).toFixed(1)} МБ`;
  return `${(b / 1073741824).toFixed(2)} ГБ`;
}

function updateTunnelCard() {
  const v = S.vpn;
  const exit = $('#tc-exit');
  if (v.exit_ip) {
    exit.textContent = v.exit_changed ? v.exit_ip : `${v.exit_ip} · не изменился`;
    exit.title = v.exit_changed
      ? 'IP сменился — трафик идёт через VPN'
      : 'IP не изменился: возможно, только часть трафика через туннель (split-tunnel)';
  } else exit.textContent = '—';
  $('#tc-tun').textContent = v.tunnel_ip || v.remote_ip || '—';
  const extra = v._at ? Math.floor((Date.now() - v._at) / 1000) : 0;
  $('#tc-uptime').textContent = fmtUptime(
    v.state === 'connected' && v.uptime_s != null ? v.uptime_s + extra : null);
  $('#tc-bytes').textContent = `${fmtBytes(v.rx)} ↓ / ${fmtBytes(v.tx)} ↑`;
}

function renderConnected(celebrate) {
  const power = $('#power');
  power.classList.remove('working');
  power.classList.add('ready');
  power.title = 'Отключить VPN';
  const srv = S.vpn.server;
  const where = srv ? `${srv.country} · ${srv.ip}` : '';
  const ipNote = S.vpn.exit_changed && S.vpn.exit_ip
    ? `выходной IP сменился на <b>${S.vpn.exit_ip}</b>`
    : S.vpn.tunnel_ip ? `адрес туннеля <b>${S.vpn.tunnel_ip}</b>` : '';
  setState('ready', 'ПОДКЛЮЧЕНО',
    `Туннель активен${where ? ` — ${where}` : ''}${ipNote ? ` · ${ipNote}` : ''}. Нажмите кнопку, чтобы отключиться.`);
  $('#tunnel-card').hidden = false;
  updateTunnelCard();
  $$('#steps li').forEach((li) => { li.classList.remove('active', 'fail'); li.classList.add('done'); });
  setProgress(1);
  if (celebrate) {
    confettiBurst(power.getBoundingClientRect().left + power.offsetWidth / 2,
      power.getBoundingClientRect().top + power.offsetHeight / 2);
    toast('VPN подключён — туннель поднят', 'ok');
  }
}

function goOffline(sub) {
  const power = $('#power');
  power.classList.remove('working', 'ready');
  power.title = '';
  $('#tunnel-card').hidden = true;
  resetSteps();
  setState('off', 'ОФФЛАЙН', sub || 'Нажмите кнопку — подберём живую линию, проверим её и поднимем настоящий туннель');
}

function refreshPowerState() {
  if (S.vpn.state === 'connected') renderConnected(false);
}

async function pollVpnStatus() {
  try {
    const r = await fetch('/api/vpn/status', { cache: 'no-store' });
    if (!r.ok) return;
    const v = await r.json();
    v._at = Date.now();
    const prev = S.vpn.state;
    S.vpn = v;
    if (prev === v.state) {
      if (v.state === 'connected') updateTunnelCard();
      return;
    }
    /* переходы состояния, которые случаются вне флоу */
    if (v.state === 'connected' && !S.busy) renderConnected(false);
    if (prev === 'connected' && v.state === 'idle' && !S.busy) {
      goOffline('Соединение закрыто. Нажмите кнопку, чтобы подключиться снова.');
    }
    if (v.state === 'error' && !S.busy) {
      goOffline(`Ошибка туннеля: ${v.error || 'подробности в логе'}`);
      toast(v.error || 'Туннель упал', 'err', 6000);
      const tail = (v.log_tail || []).filter((l) => /error|fatal|failed/i.test(l)).pop();
      if (tail) toast(`лог: ${tail.slice(0, 160)}`, 'info', 8000);
    }
    if (prev === 'installing' && v.state === 'idle' && v.client?.found) {
      toast('OpenVPN установлен — подключаем линию…', 'ok');
      resumePending();
    }
  } catch { /* сервер перезапускается — молчим */ }
}

async function waitForVpn(targets, timeoutMs = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (targets.includes(S.vpn.state)) return S.vpn.state;
    await pollVpnStatus();
    if (targets.includes(S.vpn.state)) return S.vpn.state;
    await sleep(700);
  }
  return S.vpn.state;
}

async function waitForServer(timeoutMs = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch('/api/health', { cache: 'no-store' });
      if (r.ok) return true;
    } catch { /* сервер ещё не поднялся */ }
    await sleep(600);
  }
  return false;
}

function savePending(id) { try { localStorage.setItem('morozy.pending', id); } catch { /* приватный режим */ } }
function clearPending() { try { localStorage.removeItem('morozy.pending'); } catch { /* приватный режим */ } }

async function resumePending() {
  let id = null;
  try { id = localStorage.getItem('morozy.pending'); } catch { /* нет доступа */ }
  if (!id) return;
  clearPending();
  if (!S.servers.find((s) => s.id === id)) return;
  selectServer(id, { probeNow: false });
  await sleep(500);
  powerFlow();
}

/* ───────────────────────── блок действий (установка / права) ───────────────────────── */
function hideActionBlock() { $('#action-block').hidden = true; }

function showActionBlock(kind, data = {}) {
  const block = $('#action-block');
  const title = $('#ab-title');
  const text = $('#ab-text');
  const cmd = $('#ab-cmd');
  const cmdText = $('#ab-cmd-text');
  const primary = $('#ab-primary');
  const secondary = $('#ab-secondary');
  block.hidden = false;
  secondary.hidden = false;
  secondary.textContent = 'Скачать .ovpn вручную';   // сброс прошлой надписи
  cmd.hidden = true;
  primary.disabled = false;

  if (kind === 'admin') {
    const win = data.platform === 'win32' || S.vpn.platform === 'win32';
    title.textContent = win ? 'Нужны права администратора' : 'Нужны права root';
    text.textContent = win
      ? 'Создание сетевого туннеля и маршрутов — привилегия Windows. Нажмите кнопку ниже и подтвердите вопрос («Да»). Если вопрос не появился — учётная запись, скорее всего, не администратор; тогда скачайте .bat и запустите его от имени администратора вручную.'
      : 'Туннель создаётся с правами root. Остановите панель и запустите её заново: sudo node server.js';
    if (win) {
      primary.hidden = false;
      primary.textContent = 'Перезапустить от администратора';
      primary.dataset.act = 'admin';
      secondary.hidden = false;
      secondary.textContent = 'Скачать .bat вместо авто-запуска';
      secondary.dataset.act = 'bat';
    } else {
      primary.hidden = true;
      cmd.hidden = false;
      cmdText.textContent = 'sudo node server.js';
      secondary.hidden = true;
    }
    return;
  }

  if (kind === 'install' || kind === 'installing') {
    const win = data.platform === 'win32' || S.vpn.platform === 'win32';
    const elevated = data.elevated ?? S.vpn.elevated;
    if (kind === 'installing') {
      title.textContent = 'Устанавливаем OpenVPN…';
      text.textContent = 'Идёт официальная установка клиента — это займёт около минуты. Панель сама продолжит подключение.';
      primary.hidden = false;
      primary.disabled = true;
      primary.textContent = 'Идёт установка…';
      primary.dataset.act = 'noop';
      secondary.hidden = true;
      return;
    }
    title.textContent = win ? 'Один раз — и VPN работает' : 'Нужен клиент OpenVPN';
    text.textContent = win
      ? (elevated
          ? 'Панель сама скачает официальный клиент и сразу подключит выбранную линию. Нужно лишь подтвердить установку.'
          : 'Сначала нужны права администратора — для установки и для самого туннеля. Нажмите кнопку и подтвердите вопрос Windows.')
      : 'На этом компьютере нет OpenVPN. Установите его командой ниже и нажмите кнопку питания ещё раз. (В превью-песочнице туннель запустить нельзя.)';
    if (win && !elevated) {
      primary.hidden = false;
      primary.textContent = 'Перезапустить от администратора';
      primary.dataset.act = 'admin';
      secondary.hidden = false;
      secondary.textContent = 'Скачать .bat вместо авто-запуска';
      secondary.dataset.act = 'bat';
      cmd.hidden = false;
      cmdText.textContent = data.winget || 'winget install -e --id OpenVPN.OpenVPN';
      return;
    } else if (win) {
      primary.hidden = false;
      primary.textContent = 'Установить OpenVPN';
      primary.dataset.act = 'install';
    } else {
      primary.hidden = true;
    }
    cmd.hidden = false;
    cmdText.textContent = win ? (data.winget || 'winget install -e --id OpenVPN.OpenVPN') : (data.apt || 'sudo apt install openvpn');
    secondary.dataset.act = 'dl';
    return;
  }
  block.hidden = true;
}

async function actionPrimary(btn) {
  const el = btn && btn.dataset ? btn : $('#ab-primary');
  const act = el.dataset.act;
  if (act === 'bat') {
    const a = document.createElement('a');
    a.href = '/api/vpn/elevate.bat';
    a.download = 'morozy-admin.bat';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('Файл скачан. Сначала закройте старое окно консоли сервера, затем запустите morozy-admin.bat двойным щелчком.', 'ok', 9000);
    return;
  }
  if (act === 'admin') {
    toast('Запрашиваем права администратора… ответьте «Да» в вопросе Windows', 'info');
    setState('work', 'ПЕРЕЗАПУСК', 'Ответьте «Да» в вопросе Windows — панель перезапустится с правами и продолжит подключение…');
    try {
      const r = await postJSON('/api/vpn/elevate', {});
      if (r.already) { hideActionBlock(); refreshPowerState(); return; }
      if (r.cancelled || r.error) {
        const msg = r.error || 'Права не получены';
        setState('off', 'НЕ ПОЛУЧИЛОСЬ', `${msg}. Попробуйте ещё раз или скачайте .bat — запустите его от имени администратора.`);
        toast(msg, 'err', 8000);
        return;
      }
      if (r.restarting) {
        $('#ab-primary').disabled = true;
        $('#ab-primary').textContent = 'Перезапускаемся…';
        await sleep(3000);                       // старая копия отдаёт порт
        const up = await waitForServer();
        if (!up) {
          setState('off', 'НЕ ПОЛУЧИЛОСЬ', 'Панель не поднялась после перезапуска — запустите morozy-admin.bat от администратора вручную.');
          toast('Панель не поднялась после перезапуска', 'err', 8000);
          return;
        }
        await pollVpnStatus();
        hideActionBlock();
        await resumePending();
      }
    } catch (e) {
      setState('off', 'НЕ ПОЛУЧИЛОСЬ', `${e.message}. Попробуйте ещё раз или скачайте .bat.`);
      toast(e.message, 'err');
    }
    return;
  }
  if (act === 'install') {
    $('#ab-primary').disabled = true;
    $('#ab-primary').textContent = 'Идёт установка…';
    try {
      const r = await postJSON('/api/vpn/install', {});
      if (r.need_admin) { showActionBlock('admin'); return; }
      if (r.error) { toast(r.error, 'err', 6000); showActionBlock('install', { platform: 'win32', elevated: true }); return; }
      if (r.already) { hideActionBlock(); await resumePending(); return; }
      S.vpn.state = 'installing';            // не даём поллингу решить, что уже всё стоит
      showActionBlock('installing');
      const fin = await waitForVpn(['idle', 'error'], 200000);
      if (fin === 'error') { toast(S.vpn.error || 'Установка не удалась', 'err', 7000); showActionBlock('install', { platform: 'win32', elevated: true }); return; }
      toast('OpenVPN установлен', 'ok');
      await resumePending();
    } catch (e) { toast(e.message, 'err'); }
    return;
  }
  if (act === 'dl') { downloadSelected(); }
}

async function disconnectFlow() {
  if (S.busy) return;
  S.busy = true;
  const power = $('#power');
  power.disabled = true;
  setState('work', 'ОТКЛЮЧЕНИЕ', 'Останавливаем туннель…');
  try {
    await postJSON('/api/vpn/disconnect', {});
    await waitForVpn(['idle'], 9000);
    goOffline('Отключено. Нажмите кнопку, чтобы подключиться снова.');
    toast('VPN отключён', 'ok');
  } catch (e) {
    toast(e.message, 'err');
    refreshPowerState();
  } finally {
    S.busy = false;
    power.disabled = false;
  }
}

/* ───────────────────────── скачивание конфига ───────────────────────── */
async function downloadConfig(id) {
  const srv = S.servers.find((x) => x.id === id);
  if (!srv) { toast('Сначала выберите линию', 'err'); return null; }
  const res = await fetch(`/api/config?id=${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error('конфиг не найден на сервере');
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') || '';
  const m = cd.match(/filename="([^"]+)"/);
  const filename = m ? m[1] : `morozy-${srv.cc.toLowerCase()}-${srv.ip}.ovpn`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 8000);
  return filename;
}

/* ───────────────────────── большой флоу ───────────────────────── */
async function pickBestCandidate(exclude = new Set()) {
  // сначала TCP с лучшим пингом зеркала
  const tcp = S.servers
    .filter((s) => s.proto === 'tcp' && !exclude.has(s.id))
    .sort((a, b) => (a.ping ?? 1e9) - (b.ping ?? 1e9))
    .slice(0, 8);

  if (S.probe.available && tcp.length) {
    // сеть честная — отбираем только по-настоящему живые
    const results = await probe(tcp.map((s) => s.id));
    if (results === null) return { srv: tcp[0], viaSource: false };  // проба стала недоступна
    let best = null;
    for (const s of tcp) {
      const r = results[s.id];
      if (r && r.alive && (!best || (s.ping ?? 1e9) < (best.ping ?? 1e9))) best = s;
    }
    if (best) return { srv: best, viaSource: false };
  } else if (tcp.length) {
    // прямая проверка недоступна — берём лучший по данным VPN Gate, проверит шаг 2
    return { srv: tcp[0], viaSource: false };
  }

  // запасной вариант: UDP по данным зеркала
  const udp = S.servers
    .filter((s) => s.proto === 'udp' && !exclude.has(s.id))
    .sort((a, b) => (a.ping ?? 1e9) - (b.ping ?? 1e9))[0];
  if (udp) return { srv: udp, viaSource: true };
  return null;
}

async function powerFlow() {
  if (S.busy) return;
  if (S.vpn.state === 'connected') { await disconnectFlow(); return; }
  if (S.vpn.state === 'connecting' || S.vpn.state === 'installing') return;
  S.busy = true;
  const power = $('#power');
  power.disabled = true;
  power.classList.remove('ready');
  power.classList.add('working');
  resetSteps();
  hideActionBlock();
  $('#tunnel-card').hidden = true;
  setState('work', 'ПОДБОР ЛИНИИ', 'Ищем живую линию рядом с вами…');

  const failed = new Set();
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      /* 1 — подбор линии */
      markStep('pick', 'active');
      let srv = S.servers.find((x) => x.id === S.selected);

      if (srv && attempt === 0) {
        if (srv.proto === 'tcp' && S.probe.available) {
          const r = await probe([srv.id]);
          if (r && !r[srv.id]?.alive) { failed.add(srv.id); srv = null; }
        }
      } else {
        srv = null;
      }

      if (!srv) {
        setState('work', 'ПОДБОР ЛИНИИ', 'Проверяем кандидатов…');
        const pick = await pickBestCandidate(failed);
        if (!pick) throw new Error('Ни одна линия не ответила — попробуйте позже');
        srv = pick.srv;
      }
      S.selected = srv.id;
      renderPicked();
      renderList();
      markStep('pick', 'done');
      setProgress(0.25);

      /* 2 — проверка линии: живая, если сеть честная; иначе — sha256 конфига */
      markStep('check', 'active');
      if (S.probe.available && srv.proto === 'tcp') {
        setState('work', 'ПРОВЕРКА ЛИНИИ', `Открываем соединение с ${srv.country}…`);
        const r = await probe([srv.id]);
        const alive = r ? !!r[srv.id]?.alive : true;
        updateRowPing(srv.id);
        renderPicked();
        if (alive === false) {
          markStep('check', 'fail');
          failed.add(srv.id);
          setState('work', 'ЛИНИЯ МЁРТВА', 'Порт не отвечает — пробуем соседнюю…');
          await sleep(450);
          continue;
        }
      } else {
        setState('work', 'ПРОВЕРКА ЛИНИИ', 'Сверяем конфиг с эталоном зеркала…');
        const v = await fetch(`/api/verify?id=${encodeURIComponent(srv.id)}`).then((x) => x.json())
          .catch(() => ({ ok: false }));
        if (!v.ok) {
          markStep('check', 'fail');
          failed.add(srv.id);
          setState('work', 'КОНФИГ НЕ СОШЁЛСЯ', 'Пробуем другую линию…');
          await sleep(450);
          continue;
        }
        renderPicked();
      }
      markStep('check', 'done');
      setProgress(0.5);

      /* 3 — клиент OpenVPN и запуск туннеля */
      markStep('client', 'active');
      setState('work', 'ПОДКЛЮЧЕНИЕ', `Запускаем туннель на линии ${srv.country}…`);
      const r = await postJSON('/api/vpn/connect', { id: srv.id });

      if (r.need_admin) {
        markStep('client', 'fail');
        showActionBlock('admin', { platform: r.platform });
        setState('off', 'НУЖНЫ ПРАВА', 'Туннель создаётся с правами администратора — нажмите кнопку ниже и подтвердите вопрос Windows.');
        savePending(srv.id);
        return;
      }
      if (r.need_install) {
        showActionBlock('install', r);
        setState('off', 'НУЖЕН КЛИЕНТ', 'Один раз поставьте OpenVPN — дальше панель подключает всё сама. Линия сохранена и подключится автоматически.');
        savePending(srv.id);
        return;
      }
      if (r.error) throw new Error(r.error);

      /* 4 — подъём туннеля: ждём, пока OpenVPN подтвердит соединение */
      S.vpn.state = (r.already && r.state) ? r.state : 'connecting';
      if (S.vpn.state !== 'connected') {
        markStep('tunnel', 'active');
        setState('work', 'ПОДКЛЮЧЕНИЕ', 'Ждём, пока туннель поднимется…');
        const fin = await waitForVpn(['connected', 'error', 'idle'], 50000);
        if (fin !== 'connected') {
          throw new Error(S.vpn.error || (fin === 'idle' ? 'подключение прервалось' : 'туннель не поднялся'));
        }
      }
      markStep('client', 'done');
      markStep('tunnel', 'done');
      setProgress(1);
      clearPending();
      renderConnected(true);
      break;
    }
  } catch (e) {
    power.classList.remove('working');
    resetSteps();
    setState('off', 'ОШИБКА', `${e.message}. <a href="#" id="err-log">Показать лог</a>`);
    $('#err-log')?.addEventListener('click', (ev) => {
      ev.preventDefault();
      const tail = (S.vpn.log_tail || []).slice(-4).join(' · ');
      toast(tail ? `лог: ${tail.slice(0, 180)}` : 'лог пока пуст', 'info', 9000);
    });
    toast(e.message, 'err', 6000);
  } finally {
    S.busy = false;
    power.disabled = false;
    if (S.vpn.state === 'connected') renderConnected(false);
  }
}

/* ───────────────────────── инструкция ───────────────────────── */
const GUIDES = {
  win: {
    link: { href: 'https://openvpn.net/client/download/windows/', text: 'Скачать OpenVPN Connect для Windows' },
    steps: [
      ['Установите клиент', 'Откройте страницу по ссылке, скачайте установщик и запустите его.'],
      ['Импортируйте конфиг', 'Откройте OpenVPN Connect → <b>File → Import file</b> и выберите скачанный <code>.ovpn</code>.'],
      ['Нажмите Connect', 'Согласитесь с сертификатом при первом подключении. Готово — трафик идёт через линию.'],
    ],
  },
  mac: {
    link: { href: 'https://openvpn.net/client/download/macos/', text: 'Скачать OpenVPN Connect для macOS' },
    steps: [
      ['Установите клиент', 'Скачайте <code>.dmg</code> с сайта OpenVPN и перетащите приложение в Applications.'],
      ['Импортируйте конфиг', 'Откройте клиент → <b>File → Import file</b> → выберите <code>.ovpn</code>.'],
      ['Подключитесь', 'Включите тумблер Connect. При запросе разрешений нажмите «Разрешить».'],
    ],
  },
  android: {
    link: { href: 'https://play.google.com/store/apps/details?id=net.openvpn.openvpn', text: 'OpenVPN Connect в Google Play' },
    steps: [
      ['Установите приложение', 'OpenVPN Connect из Google Play — или возьмите APK с сайта OpenVPN.'],
      ['Откройте файл', 'Найдите скачанный <code>.ovpn</code> в «Загрузках» и откройте его через OpenVPN Connect.'],
      ['Подключитесь', 'Профиль появится в списке → тап по нему → OK. В статусе появится «Connected».'],
    ],
  },
  ios: {
    link: { href: 'https://apps.apple.com/app/openvpn-connect/id590379981', text: 'OpenVPN Connect в App Store' },
    steps: [
      ['Установите приложение', 'OpenVPN Connect из App Store.'],
      ['Добавьте профиль', 'Откройте скачанный <code>.ovpn</code> → «Откройте в OpenVPN Connect» → согласитесь на импорт.'],
      ['Подключитесь', 'Тап по профилю, при запросе разрешения VPN — «Разрешить».'],
    ],
  },
  linux: {
    link: null,
    steps: [
      ['Поставьте OpenVPN', null, 'sudo apt install openvpn'],
      ['Запустите конфиг', 'Путь к файлу подставьте свой — обычно ~/Downloads/', 'sudo openvpn --config ~/Downloads/morozy-jp-1.2.3.4.ovpn'],
      ['Готово', 'Пока терминал открыт — вы в сети. Ctrl+C отключает.'],
    ],
  },
};

function renderGuide(os) {
  const g = GUIDES[os];
  const html = g.steps.map(([t, small, pre], i) => `
    <li style="--i:${i}">
      <b class="n">${i + 1}</b>
      <span class="t">${t}${small ? `<small>${small}</small>` : ''}${pre ? `<pre>${pre.replace(/</g, '&lt;')}</pre>` : ''}</span>
    </li>`).join('') +
    (g.link ? `<li style="--i:${g.steps.length}"><b class="n">↗</b><span class="t"><a href="${g.link.href}" target="_blank" rel="noopener">${g.link.text}</a><small>Ссылка на официальный сайт OpenVPN.</small></span></li>` : '');
  $('#guide-body').innerHTML = `<ol>${html}</ol>`;
}

function openGuide() {
  $('#modal').hidden = false;
  document.body.style.overflow = 'hidden';
}
function closeGuide() {
  $('#modal').hidden = true;
  document.body.style.overflow = '';
}

/* ───────────────────────── события ───────────────────────── */
function selectServer(id, { probeNow = true } = {}) {
  S.selected = id;
  $$('#rows .row').forEach((r) => r.classList.toggle('sel', r.dataset.id === id));
  renderPicked();
  const srv = S.servers.find((x) => x.id === id);
  if (!srv) return;
  if (S.busy) return;
  // свежий замер при выборе (не чаще раза в 45 секунд)
  const p = S.pings.get(id);
  const fresh = p && p.alive === true && Date.now() - p.t < 45000;
  if (probeNow && S.probe.available && srv.proto === 'tcp' && !fresh) {
    const pill = $(`#rows .row[data-id="${CSS.escape(id)}"] .ping-pill`);
    if (pill) { pill.className = 'ping-pill measuring'; pill.textContent = '…'; }
    probe([id]).then(() => { updateRowPing(id); renderPicked(); }).catch(() => updateRowPing(id));
  }
}

async function downloadSelected() {
  if (!S.selected) { toast('Сначала выберите линию в списке', 'err'); return; }
  try {
    const name = await downloadConfig(S.selected);
    if (name) toast(`Скачан ${name}`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

function bindUI() {
  $('#power').addEventListener('click', powerFlow);
  $('#btn-download').addEventListener('click', downloadSelected);
  $('#btn-guide').addEventListener('click', openGuide);
  $('#guide-dl').addEventListener('click', downloadSelected);
  $('#btn-probe-all').addEventListener('click', probeAll);

  $('#ab-primary').addEventListener('click', (e) => actionPrimary(e.currentTarget));
  $('#ab-secondary').addEventListener('click', (e) => actionPrimary(e.currentTarget));
  $('#ab-copy').addEventListener('click', async () => {
    const t = $('#ab-cmd-text').textContent;
    try {
      await navigator.clipboard.writeText(t);
      toast('Команда скопирована', 'ok');
    } catch {
      toast(`Скопируйте вручную: ${t}`, 'info', 7000);
    }
  });

  $('#q').addEventListener('input', (e) => { S.filters.q = e.target.value; renderList(); });
  $('#f-country').addEventListener('change', (e) => { S.filters.country = e.target.value; renderList(); });
  $('#sort').addEventListener('change', (e) => { S.filters.sort = e.target.value; renderList(); });
  $('#f-proto').addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    $$('#f-proto .chip').forEach((c) => c.classList.toggle('on', c === b));
    S.filters.proto = b.dataset.v;
    renderList();
  });

  $('#rows').addEventListener('click', (e) => {
    const row = e.target.closest('.row');
    if (!row) return;
    const id = row.dataset.id;
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'fav') {
      e.stopPropagation();
      if (S.favs.has(id)) S.favs.delete(id); else S.favs.add(id);
      localStorage.setItem('morozy.favs', JSON.stringify([...S.favs]));
      row.querySelector('.star').classList.toggle('on', S.favs.has(id));
      return;
    }
    if (act === 'dl') {
      e.stopPropagation();
      downloadConfig(id).then((n) => n && toast(`Скачан ${n}`, 'ok')).catch((err) => toast(err.message, 'err'));
      return;
    }
    selectServer(id);
  });
  $('#rows').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.row');
    if (!row) return;
    e.preventDefault();
    selectServer(row.dataset.id);
  });

  $('#guide-tabs').addEventListener('click', (e) => {
    const t = e.target.closest('.tab');
    if (!t) return;
    $$('#guide-tabs .tab').forEach((x) => x.classList.toggle('on', x === t));
    renderGuide(t.dataset.os);
  });
  $('#modal').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeGuide(); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal').hidden) closeGuide(); });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelAnimationFrame(snowRaf);
    else if (snowOn) snowFrame();
  });
}

/* ───────────────────────── загрузка ───────────────────────── */
async function boot() {
  applyTheme(S.theme);
  buildGarland();
  tickCountdown();
  setInterval(tickCountdown, 1000);
  bindUI();
  renderGuide('win');

  try {
    const res = await fetch('/api/servers');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    S.servers = data.servers || [];
    S.meta = { source: data.source, updated_at: data.updated_at, count: data.count };
    S.probe = data.probe || { available: false, reason: '' };
    applyProbeAvailability();
    updateMiniStats();
    refreshListSub();
    fillCountrySelect();
    renderList();
    setState('off', 'ОФФЛАЙН', 'Нажмите кнопку — подберём живую линию, проверим её и поднимем настоящий туннель');
    autoProbeTop(12);

    /* состояние VPN и автопродолжение прерванного подключения */
    await pollVpnStatus();
    refreshPowerState();
    setInterval(pollVpnStatus, 2000);
    setInterval(() => { if (S.vpn.state === 'connected') updateTunnelCard(); }, 1000);
    resumePending();
  } catch (e) {
    setState('off', 'НЕТ ДАННЫХ', 'Не удалось получить список линий. Обновите страницу.');
    toast(`Список недоступен: ${e.message}`, 'err', 6000);
    renderList();
  }
}

boot();
