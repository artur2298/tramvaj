'use strict';
/* Ближайший трамвай — расписание Daugavpils satiksme.
   1) расписание (GTFS.zip)  2) поиск мест  3) поиск поездки  4) экран */

const OFFICIAL = 'https://satiksme.daugavpils.lv/saraksti/GTFS.zip';
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');

/* ---------- память телефона ---------- */
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('tr_' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tr_' + k, JSON.stringify(v)); } catch {} }
};

/* ---------- 1. Расписание ---------- */
// Достаёт текстовые файлы из zip
async function unzip(buf) {
  const v = new DataView(buf), out = {};
  let e = buf.byteLength - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('это не zip');
  let p = v.getUint32(e + 16, true);
  for (let n = v.getUint16(e + 10, true); n--;) {
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true);
    const at = v.getUint32(p + 42, true), dd = v.getUint16(p + 14, true);
    const name = new TextDecoder().decode(new Uint8Array(buf, p + 46, nl));
    const start = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true);
    if (name === 'stop_times.txt') out.when = new Date(1980 + (dd >> 9), (dd >> 5 & 15) - 1, dd & 31); // дата расписания
    if (name !== 'shapes.txt') {
      const part = new Blob([new Uint8Array(buf, start, size)]);
      out[name] = method ? await new Response(part.stream().pipeThrough(new DecompressionStream('deflate-raw'))).text() : await part.text();
    }
    p += 46 + nl + xl + cl;
  }
  return out;
}

function csv(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const cut = s => {
    if (!s.includes('"')) return s.split(',');
    const o = []; let c = '', q = false;
    for (let i = 0; i < s.length; i++) {
      const h = s[i];
      if (q) { if (h === '"') { if (s[i + 1] === '"') { c += h; i++; } else q = false; } else c += h; }
      else if (h === '"') q = true;
      else if (h === ',') { o.push(c); c = ''; }
      else c += h;
    }
    o.push(c); return o;
  };
  const head = cut(lines[0]);
  return { col: n => head.indexOf(n), rows: lines.slice(1).map(cut) };
}

let G = null; // разобранное расписание

function parse(f) {
  const stops = [], sIdx = {}, groups = {};
  let t = csv(f['stops.txt']);
  let [a, b, c, d] = ['stop_id', 'stop_name', 'stop_lat', 'stop_lon'].map(t.col);
  for (const r of t.rows) {
    const s = { n: r[b].replace(/^(\d)\.(?=\S)/, '$1. ').replace(/ PAGAIDU$/, ''), la: +r[c], lo: +r[d], tram: false, bus: false };
    sIdx[r[a]] = stops.length;
    (groups[s.n] ??= []).push(stops.length);
    stops.push(s);
  }
  t = csv(f['routes.txt']);
  const routes = {};
  [a, b, c] = ['route_id', 'route_short_name', 'route_type'].map(t.col);
  for (const r of t.rows) routes[r[a]] = { no: r[b], tram: r[c] === '0' };

  const days = {};
  t = csv(f['calendar_dates.txt']);
  [a, b, c] = ['service_id', 'date', 'exception_type'].map(t.col);
  let last = '0';
  for (const r of t.rows) if (r[c] === '1') { (days[r[b]] ??= new Set()).add(r[a]); }

  const trips = {}, svcUsed = new Set();
  t = csv(f['trips.txt']);
  [a, b, c] = ['route_id', 'service_id', 'trip_id'].map(t.col);
  for (const r of t.rows) { trips[r[c]] = { r: routes[r[a]], svc: r[b], raw: [] }; svcUsed.add(r[b]); }
  // последний день, на который есть настоящие рейсы
  for (const k in days) if (k > last && [...days[k]].some(s => svcUsed.has(s))) last = k;

  t = csv(f['stop_times.txt']);
  [a, b, c, d] = ['trip_id', 'departure_time', 'stop_id', 'stop_sequence'].map(t.col);
  for (const r of t.rows) {
    const [h, m] = r[b].split(':');
    const min = h * 60 + +m;
    if (min < 1800) trips[r[a]].raw.push([+r[d], sIdx[r[c]], min]); // в файле есть одна опечатка «39:03»
  }
  const list = [];
  for (const id in trips) {
    const x = trips[id];
    if (x.raw.length < 2) continue;
    x.raw.sort((p, q) => p[0] - q[0]);
    x.s = x.raw.map(p => p[1]); x.t = x.raw.map(p => p[2]); delete x.raw;
    x.end = stops[x.s[x.s.length - 1]].n;
    for (const i of x.s) stops[i][x.r.tram ? 'tram' : 'bus'] = true;
    list.push(x);
  }
  // соседние остановки для пересадки (до 250 м)
  const near = stops.map(s => stops.map((q, i) => [i, dist(s, q)]).filter(p => p[1] <= 250).map(p => [p[0], walk(p[1])]));
  return { stops, groups, days, trips: list, near, last, cache: {} };
}

const rad = Math.PI / 180;
function dist(p, q) { // метры по прямой
  const x = (q.lo - p.lo) * rad * Math.cos(55.88 * rad), y = (q.la - p.la) * rad;
  return Math.hypot(x, y) * 6371000;
}
const walk = m => m < 25 ? 0 : Math.ceil(m * 1.3 / 80); // минуты пешком, с запасом на повороты

async function loadLocal() {
  try { // память браузера бывает закрыта
    const cached = await caches.match('raspisanie', { cacheName: 'raspisanie' });
    if (cached) return await use(cached);
  } catch {}
  await use(await fetch('GTFS.zip'));
}
async function use(res) {
  const f = await unzip(await res.arrayBuffer());
  G = parse(f);
  G.when = f.when;
}
async function refresh() { // раз в 6 часов берёт свежее расписание с официального сайта
  if (Date.now() - store.get('checked', 0) < 6 * 3600e3) return;
  try {
    const res = await fetch(OFFICIAL, { cache: 'no-store', credentials: 'omit' });
    if (!res.ok) return;
    const copy = res.clone();
    const old = G;
    await use(res);
    if (!G.trips.length || !G.days[ymd(0)]) { G = old; return; } // пустое не берём
    try { await (await caches.open('raspisanie')).put('raspisanie', copy); } catch {}
    store.set('checked', Date.now());
    draw();
  } catch {} // нет интернета — работаем по сохранённому
}

/* ---------- время (всегда по Латвии) ---------- */
function riga(ms = Date.now()) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Riga', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(ms)) p[x.type] = +x.value;
  return p;
}
function base(k) { const p = riga(); return new Date(Date.UTC(p.year, p.month - 1, p.day + k)); }
const ymd = k => base(k).toISOString().slice(0, 10).replace(/-/g, '');
const nowMin = () => { const p = riga(); return p.hour * 60 + p.minute; };
const hhmm = m => { m = ((m % 1440) + 1440) % 1440; return (m / 60 | 0) + ':' + String(m % 60).padStart(2, '0'); };
const dayOf = m => Math.floor(m / 1440);
const WD = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
const dayName = k => k === 0 ? 'сегодня' : k === 1 ? 'завтра' : WD[base(k).getUTCDay()];

// рейсы, которые идут в день k (0 = сегодня)
function dayTrips(k) {
  const key = ymd(k);
  return G.cache[key] ??= G.trips.filter(t => G.days[key]?.has(t.svc));
}

/* ---------- 2. Места ---------- */
// Приводит русские и латышские буквы к одному виду: «балву», «Balvu» → balvu
const CYR = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'z', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'c', ш: 's', щ: 's', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'iu', я: 'ia' };
const fold = s => s.toLowerCase().replace(/[а-яё]/g, c => CYR[c]).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[jy]/g, 'i').replace(/w/g, 'v').replace(/ie/g, 'e').replace(/([a-z])\1/g, '$1').replace(/[^a-z0-9]+/g, ' ').trim();
const words = s => fold(s).split(' ').filter(w => w && !['ela', 'elas', 'ul', 'ulica', 'iela'].includes(w));

const KNOWN = [ // понятные названия → остановка
  ['Олимпийский центр', 'Balvu iela'], ['Вокзал', 'Stacija'], ['Автовокзал', 'Autoosta'], ['Крепость', 'Cietoksnis'],
  ['Рынок', 'Tirgus'], ['Университет', 'Universitāte'], ['Центр, Дом Единства', 'Vienības nams'], ['Озеро Стропы', 'Stropu ezers'],
  ['Дворец культуры', 'Kultūras pils'], ['Городская поликлиника', 'Pilsētas poliklīnika'], ['Городская больница', 'Pilsētas slimnīca'], ['Музей Ротко', 'Rotko muzejs']
];
let ADR = null;
async function loadAdr() {
  if (ADR) return;
  try {
    ADR = (await (await fetch('adreses.json')).json()).map(([n, a, b, h]) => ({ n, la: 55 + a / 1e4, lo: 26 + b / 1e4, w: words(n), h }));
  } catch { ADR = null; }
}

function near1(a, b) { // одна опечатка?
  if (Math.abs(a.length - b.length) > 1 || a.length < 4) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}
function score(q, w) { // 0 — не подходит, больше — лучше
  let sum = 0;
  for (const x of q) {
    let best = 0;
    for (const y of w) {
      if (y === x) best = Math.max(best, 4);
      else if (y.startsWith(x)) best = Math.max(best, 3);
      else if (x.length > 3 && near1(x, y.slice(0, x.length))) best = Math.max(best, 1.5);
      else if (x.length > 3 && near1(x, y)) best = Math.max(best, 1.5);
      else if (x.length > 3 && y.includes(x)) best = Math.max(best, 1);
    }
    if (!best) return 0;
    sum += best;
  }
  return sum / Math.max(q.length, 1) - w.length * 0.05;
}
const stopPlace = (n, label) => {
  const g = G.groups[n]; if (!g) return null;
  const m = k => g.reduce((s, i) => s + G.stops[i][k], 0) / g.length;
  return { n: label || n, stop: n, la: m('la'), lo: m('lo') };
};
function search(text) {
  const raw = text.trim(); if (!raw) return [];
  // номер дома в конце: «Balvu iela 5a»
  const m = raw.match(/^(.*\D[ ,]+)(\d+\s?[a-zA-Zа-яА-Я]?(?:\/\d+)?)$/);
  const q = words(raw), out = [];
  if (!q.length) return [];
  for (const [n, s] of KNOWN) { const v = score(q, words(n)); if (v && G.groups[s]) out.push({ ...stopPlace(s, n), kind: 'остановка ' + s, v: v + 0.6 }); }
  for (const n in G.groups) {
    const v = score(q, words(n));
    if (v) { const g = G.groups[n].map(i => G.stops[i]); out.push({ ...stopPlace(n), kind: 'остановка: ' + [g.some(s => s.tram) && 'трамвай', g.some(s => s.bus) && 'автобус'].filter(Boolean).join(', '), v: v + 0.5 }); }
  }
  if (ADR) {
    const qs = m ? words(m[1]) : q;
    const want = m ? fold(m[2]).replace(/ /g, '') : null;
    for (const s of ADR) {
      const v = score(qs, s.w); if (!v) continue;
      if (want) {
        const hs = s.h.split(';').map(x => x.split(',')).filter(x => fold(x[0]).replace(/ /g, '').startsWith(want));
        hs.sort((a, b) => a[0].length - b[0].length);
        hs.slice(0, 4).forEach((h, i) => out.push({ n: s.n + ' ' + h[0], la: 55 + h[1] / 1e4, lo: 26 + h[2] / 1e4, kind: 'дом', v: v + 1 - i * 0.05 }));
        if (hs.length) continue;
      }
      out.push({ n: s.n, la: s.la, lo: s.lo, kind: want ? 'улица (такого дома в списке нет)' : s.h ? 'улица (допиши номер дома, так точнее)' : 'улица', v: want ? v - 0.5 : v });
    }
  }
  return out.sort((a, b) => b.v - a.v).slice(0, 12);
}

// остановки, до которых можно дойти: номер остановки → минуты
function reach(p) {
  const own = p.stop && G.groups[p.stop] || [];
  const all = G.stops.map((s, i) => [i, Math.min(dist(p, s), ...own.map(o => dist(G.stops[o], s)))]).sort((a, b) => a[1] - b[1]);
  let l = all.filter(x => x[1] <= 700);
  if (!l.length) l = all.slice(0, 4).filter(x => x[1] < 3000);
  return new Map(l.map(([i, m]) => [i, own.includes(i) ? 0 : walk(m)]));
}

/* ---------- 3. Поиск поездки ---------- */
// t — минута выхода (от полуночи сегодня). kind: all / tram / bus
function plan(from, to, t, kind) {
  const A = reach(from), B = reach(to), ok = r => kind === 'all' || (kind === 'tram') === r.tram;
  const direct = [];
  const k0 = dayOf(t);
  for (let k = k0 - 1; k <= k0 + 1; k++) for (const tr of dayTrips(k)) {
    if (!ok(tr.r)) continue;
    const off = k * 1440;
    if (tr.t[tr.t.length - 1] + off < t) continue;
    let best = null;
    for (let i = 0; i < tr.s.length; i++) {
      const wa = A.get(tr.s[i]); if (wa === undefined || tr.t[i] + off - wa < t) continue;
      for (let j = i + 1; j < tr.s.length; j++) {
        const wb = B.get(tr.s[j]); if (wb === undefined) continue;
        const leave = tr.t[i] + off - wa, arr = tr.t[j] + off + wb, cost = arr - leave + (wa + wb) * 0.5;
        if (!best || cost < best.cost) best = { cost, leave, arr, legs: [{ tr, off, i, j }], wa, wb };
      }
    }
    if (best) direct.push(best);
  }
  const all = [...direct, ...change(A, B, t, ok, direct)];
  const foot = walk(dist(from, to));
  // убираем поездку, если другая лучше: выходишь не раньше, приезжаешь не позже (лишняя ходьба считается минусом)
  const w = x => x.wa + x.wb + (x.wc || 0);
  // рейс прямо с твоей остановки не прячем ради далёкой, если разница меньше 20 минут
  const minus = (y, x) => Math.max(0, w(y) - w(x)) * 1.5 + (x.wa <= 3 && y.wa >= 8 ? 20 : 0);
  const res = all.filter(x => !all.some(y => y !== x && y.leave >= x.leave && y.arr + minus(y, x) <= x.arr && (y.leave > x.leave || y.arr < x.arr || y.cost < x.cost)));
  res.sort((x, y) => x.leave - y.leave || x.arr - y.arr);
  const fast = res.filter(x => x.arr - x.leave < foot + 5 && x.wa + x.wb < foot * 0.7);
  return { list: fast, foot };
}
// с одной пересадкой
function change(A, B, t, ok, direct) {
  const first = direct.length ? Math.min(...direct.map(d => d.leave)) : Infinity;
  const run = (t0, span) => {
    const got = G.stops.map(() => []), out = [], k0 = dayOf(t0), act = [];
    for (let k = k0 - 1; k <= k0 + 1; k++) for (const tr of dayTrips(k)) {
      const off = k * 1440;
      if (ok(tr.r) && tr.t[tr.t.length - 1] + off >= t0 && tr.t[0] + off <= t0 + span + 120) act.push([tr, off]);
    }
    for (const [tr, off] of act) {
      let bi = -1, bl = -1, bw = 0;
      for (let i = 0; i < tr.s.length; i++) {
        if (bi >= 0) got[tr.s[i]].push({ arr: tr.t[i] + off, leave: bl, wa: bw, leg: { tr, off, i: bi, j: i } });
        const w = A.get(tr.s[i]); if (w === undefined) continue;
        const l = tr.t[i] + off - w;
        if (l >= t0 && l <= t0 + span && l - w * 0.5 >= bl - bw * 0.5) { bi = i; bl = l; bw = w; }
      }
    }
    for (const [tr, off] of act) {
      let best = null;
      const ends = []; for (let j = 1; j < tr.s.length; j++) if (B.has(tr.s[j])) ends.push(j);
      if (!ends.length) continue;
      for (let i = 0; i < ends[ends.length - 1]; i++) for (const [q, w] of G.near[tr.s[i]]) for (const g of got[q]) {
        if (g.leg.tr.r === tr.r || g.arr + w + 2 > tr.t[i] + off) continue;
        for (const j of ends) if (j > i) {
          const wb = B.get(tr.s[j]), arr = tr.t[j] + off + wb, cost = arr - g.leave + (g.wa + wb + w) * 0.5 + 10;
          if (!best || cost < best.cost) best = { cost, leave: g.leave, arr, legs: [g.leg, { tr, off, i, j }], wa: g.wa, wb, wc: w };
        }
      }
      if (best) out.push(best);
    }
    return out;
  };
  let r = run(t, 180);
  if (!r.length && first === Infinity) r = run((dayOf(t) + (t % 1440 > 240 ? 1 : 0)) * 1440 + 270, 180);
  // пересадка нужна, только если заметно выгоднее прямого
  return r.filter(x => !direct.some(d => d.leave >= x.leave - 10 && d.arr <= x.arr + 10));
}

// куда едет: у кругового рейса называем самую дальнюю остановку, а не конец круга
function toward(tr, i) {
  const s = k => G.stops[tr.s[k]], end = tr.s.length - 1;
  let far = end;
  for (let k = i + 1; k <= end; k++) if (dist(s(i), s(k)) > dist(s(i), s(far))) far = k;
  return far !== end && dist(s(i), s(far)) > 1500 + 1.5 * dist(s(i), s(end)) ? s(far).n + ', потом ' + tr.end : tr.end;
}

// табло: всё, что уходит от места
function board(p, t, kind) {
  const own = p.stop && G.groups[p.stop], A = own ? new Map(own.map(i => [i, 0])) : reach(p), out = [];
  for (let k = dayOf(t) - 1; k <= dayOf(t) + 1; k++) for (const tr of dayTrips(k)) {
    if (kind !== 'all' && (kind === 'tram') !== tr.r.tram) continue;
    let b = null;
    for (let i = 0; i < tr.s.length - 1; i++) {
      const w = A.get(tr.s[i]), m = tr.t[i] + k * 1440;
      if (w === undefined || m < t + w) continue;
      // круговой рейс может пройти место дважды — берём ближайшую к месту остановку на каждый проход
      if (b && m - b.dep > 12) { out.push(b); b = null; }
      if (!b || w < b.w) b = { tr, off: k * 1440, i, dep: m, w };
    }
    if (b) out.push(b);
  }
  return out.sort((a, b) => a.dep - b.dep);
}

/* ---------- 4. Экран ---------- */
const S = {
  tab: 'go', from: store.get('from', null), to: store.get('to', null), at: null, kind: store.get('kind', 'all'),
  favs: store.get('favs', []), places: store.get('places', null), board: store.get('board', null), open: null, more: false
};
const save = () => ['from', 'to', 'kind', 'favs', 'places', 'board'].forEach(k => store.set(k, S[k]));
const same = (a, b) => a && b && Math.abs(a.la - b.la) < 1e-6 && Math.abs(a.lo - b.lo) < 1e-6;
const favIdx = () => S.favs.findIndex(f => same(f.a, S.from) && same(f.b, S.to));
const T0 = () => S.at ?? nowMin();

const ICON = {
  tram: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3h8M12 3v3M7 6h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2ZM5 12h14M8 18l-2 3M16 18l2 3"/><path d="M8.5 15h.01M15.500 15h.01"/></svg>',
  bus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h12a2 2 0 0 1 2 2v11H4V6a2 2 0 0 1 2-2ZM4 12h16M7 17v3M17 17v3"/><path d="M7.500 14.500h.01M16.500 14.500h.01"/></svg>',
  star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.500 2.600 5.400 5.900.8-4.300 4.100 1 5.900L12 16.900l-5.200 2.800 1-5.900L3.500 9.700l5.900-.8Z"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>'
};
const badge = r => `<span class="no ${r.tram ? 'tram' : 'bus'}">${ICON[r.tram ? 'tram' : 'bus']}<b>${esc(r.no)}</b></span>`;
const what = r => r.tram ? 'Трамвай' : 'Автобус';
const mins = n => n + ' мин';
const stopsWord = n => n + (n % 10 === 1 && n % 100 !== 11 ? ' остановка' : n % 10 > 1 && n % 10 < 5 && (n % 100 < 10 || n % 100 > 20) ? ' остановки' : ' остановок');
function inTime(m) { // «через 4 мин»
  const d = m - nowMin();
  if (d <= 0) return 'сейчас';
  if (d < 60) return mins(d);
  if (d < 600 && dayOf(m) === 0) return (d / 60 | 0) + ' ч ' + String(d % 60).padStart(2, '0');
  return hhmm(m);
}
const when = m => (dayOf(m) ? dayName(dayOf(m)) + ' в ' : '') + hhmm(m);
const depOf = x => x.legs[0].tr.t[x.legs[0].i] + x.legs[0].off;
const at = l => G.stops[l.tr.s[l.i]].n, off = l => G.stops[l.tr.s[l.j]].n;

function steps(x) {
  let h = '<ol class="steps">';
  const step = (tm, txt, c = '') => h += `<li class="${c}"><time>${tm}</time><div>${txt}</div></li>`;
  const map = l => { const s = G.stops[l.tr.s[l.i]]; return ` <a href="https://www.google.com/maps/dir/?api=1&travelmode=walking&destination=${s.la},${s.lo}" target="_blank" rel="noopener">как дойти</a>`; };
  if (x.wa) step(hhmm(x.leave), `Выйди и иди ${mins(x.wa)} до остановки <b>${esc(at(x.legs[0]))}</b>${map(x.legs[0])}`, 'foot');
  x.legs.forEach((l, n) => {
    if (n) step(hhmm(x.legs[0].tr.t[x.legs[0].j] + x.legs[0].off), `Пересадка${x.wc ? `, ${mins(x.wc)} пешком` : ''}. Жди на остановке <b>${esc(at(l))}</b>${map(l)}`, 'foot');
    const mid = l.tr.s.slice(l.i + 1, l.j).map(i => esc(G.stops[i].n));
    step(hhmm(l.tr.t[l.i] + l.off), `${badge(l.tr.r)} <b>${esc(at(l))}</b><br><small>едет до ${esc(toward(l.tr, l.i))}</small>
      ${mid.length ? `<details><summary>${stopsWord(l.j - l.i)} до выхода</summary>${mid.join(' · ')}</details>` : '<br><small>одна остановка</small>'}`, l.tr.r.tram ? 'tram' : 'bus');
    step(hhmm(l.tr.t[l.j] + l.off), `Выходи на <b>${esc(off(l))}</b>`);
  });
  if (x.wb) step(hhmm(x.arr), `Ты на месте, ещё ${mins(x.wb)} пешком`, 'foot');
  return h + '</ol>';
}

function drawResults() {
  const el = $('results');
  if (!S.from || !S.to) { el.innerHTML = ''; return; }
  if (same(S.from, S.to)) { el.innerHTML = '<p class="note">Это одно и то же место. Поменяй «Откуда» или «Куда».</p>'; return; }
  const { list, foot } = plan(S.from, S.to, T0(), S.kind);
  const kinds = [['all', 'Всё'], ['tram', 'Трамвай'], ['bus', 'Автобус']].map(([k, n]) => `<button data-kind="${k}" aria-pressed="${S.kind === k}">${n}</button>`).join('');
  let h = `<div class="kinds" role="group" aria-label="Чем ехать">${kinds}</div>`;
  if (!list.length) {
    h += foot <= 25 ? `<p class="note">Тут быстрее дойти пешком: примерно ${mins(foot)}.</p>`
      : `<p class="note">${S.kind === 'all' ? 'Не нашёл, как доехать, даже с одной пересадкой.' : `На ${S.kind === 'tram' ? 'трамвае' : 'автобусе'} сюда не доехать. Нажми «Всё».`}</p>`;
    el.innerHTML = h; return;
  }
  const x = list[0], l = x.legs[0], dep = depOf(x), go = x.leave - nowMin();
  h += `<article class="hero"><div class="led"><span class="lab">${what(l.tr.r)} ${dep > nowMin() && dep - nowMin() < 600 ? 'через' : ''}</span><strong>${inTime(dep)}</strong></div>
    <div class="hero-in"><p class="line">${x.legs.map(q => badge(q.tr.r)).join('<i>→</i>')}<span><b>${when(dep)}</b> с остановки ${esc(at(l))}</span></p>
    <p class="walk">${x.wa ? (go > 0 ? `Выходи ${go < 60 ? 'через <b>' + mins(go) + '</b>' : 'в <b>' + hhmm(x.leave) + '</b>'}, идти ${mins(x.wa)}. ` : `<b>Выходи сейчас</b>, идти ${mins(x.wa)}. `) : ''}На месте в <b>${hhmm(x.arr)}</b>.</p>
    ${steps(x)}</div></article>`;
  const rest = list.slice(1, S.more ? 16 : 6);
  if (rest.length) h += '<h2>Потом</h2><div class="list">' + rest.map(y => {
    const d = depOf(y), key = y.leave + '_' + y.arr;
    return `<details class="row" data-key="${key}" ${S.open === key ? 'open' : ''}><summary><span class="bs">${y.legs.map(q => badge(q.tr.r)).join('')}</span>
      <span class="mid"><b>${when(d)}</b><small>${esc(at(y.legs[0]))} · на месте в ${hhmm(y.arr)}${y.legs[1] ? ' · пересадка' : ''}</small></span><span class="in">${inTime(d)}</span></summary>${steps(y)}</details>`;
  }).join('') + '</div>';
  if (!S.more && list.length > 6) h += '<button class="ghost" id="more">Показать ещё</button>';
  if (foot <= 25) h += `<p class="note">Пешком туда примерно ${mins(foot)}.</p>`;
  // не перерисовываем, если ничего не изменилось — чтобы не закрывались раскрытые списки
  if (el.dataset.h !== h) { const opened = !!el.querySelector('.hero details[open]'); el.innerHTML = h; el.dataset.h = h; if (opened) el.querySelector('.hero details')?.setAttribute('open', ''); }
}

function drawFavs() {
  const cur = favIdx();
  $('star').setAttribute('aria-pressed', cur >= 0);
  $('star').disabled = !(S.from && S.to) || same(S.from, S.to);
  $('starText').textContent = cur >= 0 ? 'В избранном' : 'В избранное';
  // одно избранное, которое и так открыто, второй раз не показываем
  $('favs').innerHTML = S.favs.length > (cur >= 0 ? 1 : 0) ? S.favs.map((f, i) => {
    const L = plan(f.a, f.b, nowMin(), 'all').list, x = L[0];
    return `<button class="fav" data-fav="${i}" aria-pressed="${i === cur}"><span class="ttl">${esc(f.a.n)} → ${esc(f.b.n)}</span>
      ${x ? `<span class="fav-row">${x.legs.map(q => badge(q.tr.r)).join('')}<b class="big">${inTime(depOf(x))}</b></span>${L[1] ? `<small>потом ${hhmm(depOf(L[1]))}</small>` : ''}` : '<small>сейчас ничего не идёт</small>'}</button>`;
  }).join('') : '';
}

function drawBoard() {
  $('boardPick').querySelector('.v').textContent = S.board ? S.board.n : 'Выбери остановку или место';
  $('boardPick').classList.toggle('empty', !S.board);
  if (!S.board) { $('boardList').innerHTML = '<p class="note">Тут видно всё, что скоро уходит с остановки: номер, куда едет и через сколько.</p>'; return; }
  const l = board(S.board, nowMin(), 'all').slice(0, 25);
  $('boardList').innerHTML = l.length ? '<div class="list">' + l.map(b => `<div class="row flat"><span class="bs">${badge(b.tr.r)}</span><span class="mid"><b>${esc(toward(b.tr, b.i))}</b><small>${when(b.dep)} · следующая ${esc(G.stops[b.tr.s[b.i + 1]].n)}${b.w ? ` · ${esc(G.stops[b.tr.s[b.i]].n)}, ${mins(b.w)} пешком` : ''}</small></span><span class="in">${inTime(b.dep)}</span></div>`).join('') + '</div>' : '<p class="note">В ближайшие сутки отсюда ничего не идёт.</p>';
}

function drawPlaces() {
  $('placeList').innerHTML = S.places.map((p, i) => `<div class="place"><span><b>${esc(p.n)}</b><small>${esc(p.sub || '')}</small></span><button class="ic" data-del="${i}" aria-label="Убрать ${esc(p.n)}">${ICON.x}</button></div>`).join('') || '<p class="note">Пока пусто.</p>';
}

const HOLY = ['0101', '0501', '0504', '0623', '0624', '1118', '1224', '1225', '1226', '1231'];
function draw() {
  if (!G) return;
  for (const [id, p, e] of [['pickFrom', S.from, 'Откуда едешь?'], ['pickTo', S.to, 'Куда едешь?']]) {
    $(id).querySelector('.v').textContent = p ? p.n : e; $(id).classList.toggle('empty', !p);
  }
  $('clock').textContent = hhmm(nowMin());
  $('whenText').textContent = S.at === null ? 'Сейчас' : when(S.at);
  $('addHome').hidden = S.places.some(p => p.home);
  if (S.tab === 'go') { drawFavs(); drawResults(); }
  if (S.tab === 'board') drawBoard();
  if (S.tab === 'places') drawPlaces();
  const day = ymd(S.at === null ? 0 : dayOf(S.at));
  let w = '';
  if (HOLY.includes(day.slice(4))) w = 'Праздничный день: транспорт может ходить не так, как обычно. Проверь на сайте Daugavpils satiksme.';
  if (G.last < day) w = 'Расписание устарело. Включи интернет и открой сайт ещё раз.';
  $('warn').hidden = !w; $('warn').textContent = w;
  $('info').textContent = 'Расписание Daugavpils satiksme' + (G.when ? ' от ' + G.when.toLocaleDateString('ru-RU') : '') + '. Время может отличаться на пару минут.';
}
function tab(t) {
  S.tab = t;
  for (const s of ['go', 'board', 'places']) { $('tab-' + s).hidden = s !== t; document.querySelector(`nav [data-tab=${s}]`).setAttribute('aria-current', s === t ? 'page' : 'false'); }
  scrollTo(0, 0); draw();
}

/* окно выбора места */
let pickFor = null, found = [];
const TITLES = { from: 'Откуда?', to: 'Куда?', board: 'Какая остановка?', home: 'Где твой дом?', place: 'Новое место' };
function openPick(k) {
  pickFor = k; $('q').value = ''; $('pickTitle').textContent = TITLES[k]; $('gpsMsg').textContent = '';
  drawPick(); $('pick').showModal(); loadAdr().then(drawPick);
  $('q').focus();
}
function drawPick() {
  const q = $('q').value, own = pickFor === 'home' || pickFor === 'place';
  found = q.trim() ? search(q) : own ? [] : S.places;
  $('found').innerHTML = found.map((p, i) => `<button class="opt" data-i="${i}"><b>${esc(p.n)}</b><small>${esc(q.trim() ? p.kind : p.sub || '')}</small></button>`).join('')
    || `<p class="note">${q.trim() ? (ADR ? 'Не нашёл. Попробуй написать короче, хватит первых букв.' : 'Ищу…') : 'Пиши улицу с номером дома или остановку. Можно по-русски.'}</p>`;
}
function choose(p) {
  const c = { n: p.n, la: p.la, lo: p.lo, ...(p.stop && { stop: p.stop }) };
  if (pickFor === 'home') { S.places = [{ ...c, n: 'Дом', sub: p.n, home: true }, ...S.places.filter(x => !x.home)]; const H = S.places[0], isHome = p => p && p.n === 'Дом';
    // новый адрес дома сразу попадает и в избранное
    for (const f of S.favs) { if (isHome(f.a)) f.a = H; if (isHome(f.b)) f.b = H; }
    if (isHome(S.from)) S.from = H; if (isHome(S.to) || (S.from && !S.to)) S.to = H; }
  else if (pickFor === 'place') {
    const n = (prompt('Как назвать это место?', p.n) || p.n).trim().slice(0, 30);
    S.places.push({ ...c, n, sub: p.n });
  }
  else if (pickFor === 'board') S.board = c;
  else { S[pickFor] = c; S.more = false; S.open = null; }
  $('pick').close(); save(); draw();
  if (pickFor === 'from' && !S.to) openPick('to');
}
function gps() {
  $('gpsMsg').textContent = 'Ищу, где ты…';
  if (!navigator.geolocation) { $('gpsMsg').textContent = 'Телефон не даёт узнать место. Напиши улицу.'; return; }
  navigator.geolocation.getCurrentPosition(r => {
    const p = { la: r.coords.latitude, lo: r.coords.longitude };
    const s = G.stops.map(q => [dist(p, q), q.n]).sort((a, b) => a[0] - b[0])[0];
    if (s[0] > 5000) { $('gpsMsg').textContent = 'Ты далеко от Даугавпилса, рядом нет остановок.'; return; }
    choose({ ...p, n: pickFor === 'home' || pickFor === 'place' ? 'Рядом с ' + s[1] : 'Я здесь' });
  }, () => { $('gpsMsg').textContent = 'Не получилось. Разреши сайту видеть место или напиши улицу.'; }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
}

/* нажатия */
function wire() {
  document.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    const d = b.dataset;
    if (d.tab) tab(d.tab);
    else if (d.pick) openPick(d.pick);
    else if (d.i !== undefined) choose(found[+d.i]);
    else if (d.kind) { S.kind = d.kind; save(); draw(); }
    else if (d.fav !== undefined) {
      const f = S.favs[+d.fav];
      S.from = f.a; S.to = f.b; S.at = null; S.more = false; S.open = null; save(); draw();
    }
    else if (d.del !== undefined) { const p = S.places[+d.del]; if (confirm(`Убрать «${p.n}» из моих мест?`)) { S.places.splice(+d.del, 1); save(); draw(); } }
  });
  $('results').addEventListener('click', e => { if (e.target.id === 'more') { S.more = true; draw(); } });
  $('results').addEventListener('toggle', e => { const k = e.target.dataset?.key; if (k) { if (e.target.open) S.open = k; else if (S.open === k) S.open = null; } }, true);
  $('swap').onclick = () => { [S.from, S.to] = [S.to, S.from]; S.open = null; save(); draw(); };
  $('star').onclick = () => { const i = favIdx(); if (i >= 0) S.favs.splice(i, 1); else S.favs.push({ a: S.from, b: S.to }); save(); draw(); };
  $('q').oninput = drawPick;
  $('q').onkeydown = e => { if (e.key === 'Enter' && found[0]) { e.preventDefault(); choose(found[0]); } };
  $('gps').onclick = gps;
  $('close').onclick = () => $('pick').close();
  $('whenBtn').onclick = () => {
    $('day').innerHTML = [0, 1, 2, 3, 4, 5, 6].map(k => `<option value="${k}">${dayName(k)}</option>`).join('');
    const m = T0(); $('day').value = dayOf(m); $('time').value = hhmm(m).padStart(5, '0'); $('whenDlg').showModal();
  };
  $('whenNow').onclick = () => { S.at = null; $('whenDlg').close(); draw(); };
  $('whenOk').onclick = () => { const [h, m] = $('time').value.split(':'); if (m === undefined) return; S.at = +$('day').value * 1440 + h * 60 + +m; S.more = false; $('whenDlg').close(); draw(); };
  for (const id of ['pick', 'whenDlg']) $(id).addEventListener('click', e => { if (e.target === $(id)) $(id).close(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { draw(); refresh(); } });
}

(async () => {
  try {
    await loadLocal();
  } catch (e) {
    $('results').innerHTML = `<p class="note">Не получилось открыть расписание. ${'DecompressionStream' in window ? 'Проверь интернет и обнови страницу.' : 'Обнови браузер или телефон: этот слишком старый.'}</p>`;
    return;
  }
  if (!S.places) { S.places = [{ ...stopPlace('Balvu iela', 'Олимпийский'), sub: 'остановка Balvu iela' }]; if (!S.from) S.from = S.places[0]; save(); }
  for (const k of ['from', 'to', 'board']) if (S[k]?.n === 'Я здесь') S[k] = null; // старое место по GPS уже неверное
  wire(); $('app').classList.add('ready'); draw(); refresh();
  setInterval(draw, 10000);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
})();
