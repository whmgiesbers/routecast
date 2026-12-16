'use strict';
{
const $ = s => document.querySelector(s);
const RAD = Math.PI / 180, EARTH = 6371000, STEP = 100; // resample every 100 m
const MODELS = [
  ['knmi_seamless', 'KNMI'],
  ['icon_seamless', 'DWD ICON'],
  ['ecmwf_ifs025', 'ECMWF'],
  ['meteofrance_seamless', 'Météo-France'],
  ['gfs_seamless', 'NOAA GFS'],
];
const DEF = { mass: 85, models: ['knmi_seamless', 'icon_seamless', 'ecmwf_ifs025', 'meteofrance_seamless'], timeOfDay: '', windAdj: true, mode: 'wind' };

/* ---------- storage ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('rc.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('rc.' + k, JSON.stringify(v)); return true; } catch { return false; } },
};
let cfg = Object.assign({}, DEF, store.get('cfg', {}));
delete cfg.speed; delete cfg.boost; delete cfg.vmax; // keys from older versions
let routes = store.get('routes', []);
let state = { routeId: store.get('last', ''), result: null, cursor: 0, map: null, layers: null, fitFor: '' };

/* ---------- geo helpers ---------- */
function dist(a, b) {
  const dLat = (b[0] - a[0]) * RAD, dLon = (b[1] - a[1]) * RAD;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH * Math.asin(Math.min(1, Math.sqrt(s)));
}
function bearing(a, b) {
  const y = Math.sin((b[1] - a[1]) * RAD) * Math.cos(b[0] * RAD);
  const x = Math.cos(a[0] * RAD) * Math.sin(b[0] * RAD) - Math.sin(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.cos((b[1] - a[1]) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const compass = d => COMPASS[Math.round(((d % 360) + 360) % 360 / 22.5) % 16];

/* ---------- GPX ---------- */
function parseGPX(text, fname) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('That file is not valid GPX.');
  let nodes = [...doc.getElementsByTagNameNS('*', 'trkpt')];
  if (!nodes.length) nodes = [...doc.getElementsByTagNameNS('*', 'rtept')];
  if (nodes.length < 2) throw new Error('No track or route points found in that GPX file.');
  const pts = [];
  let last = null;
  for (const n of nodes) {
    const lat = +n.getAttribute('lat'), lon = +n.getAttribute('lon');
    if (!isFinite(lat) || !isFinite(lon)) continue;
    const e = n.getElementsByTagNameNS('*', 'ele')[0];
    const p = [+lat.toFixed(5), +lon.toFixed(5), e ? +(+e.textContent).toFixed(1) || 0 : 0];
    if (!last || dist(last, p) >= 15) { pts.push(p); last = p; }
  }
  const lastNode = nodes[nodes.length - 1];
  const lp = [+(+lastNode.getAttribute('lat')).toFixed(5), +(+lastNode.getAttribute('lon')).toFixed(5), pts[pts.length - 1][2]];
  if (dist(pts[pts.length - 1], lp) > 1) pts.push(lp);
  const nm = doc.querySelector('metadata > name, trk > name, rte > name');
  let name = (nm && nm.textContent.trim()) || fname.replace(/\.gpx$/i, '') || 'Route';
  return { id: 'r' + Date.now().toString(36), name: name.slice(0, 80), pts };
}

function resample(raw) {
  const cum = [0];
  for (let i = 1; i < raw.length; i++) cum.push(cum[i - 1] + dist(raw[i - 1], raw[i]));
  const total = cum[cum.length - 1], out = [];
  let j = 0;
  for (let d = 0; d < total; d += STEP) {
    while (cum[j + 1] < d) j++;
    const f = (d - cum[j]) / ((cum[j + 1] - cum[j]) || 1), a = raw[j], b = raw[j + 1];
    out.push({ d, lat: a[0] + (b[0] - a[0]) * f, lon: a[1] + (b[1] - a[1]) * f, ele: a[2] + (b[2] - a[2]) * f });
  }
  const z = raw[raw.length - 1];
  out.push({ d: total, lat: z[0], lon: z[1], ele: z[2] });
  // smooth elevation (±300 m) to tame GPS noise
  const sm = out.map((p, i) => {
    let s = 0, n = 0;
    for (let k = Math.max(0, i - 3); k <= Math.min(out.length - 1, i + 3); k++) { s += out[k].ele; n++; }
    return s / n;
  });
  out.forEach((p, i) => {
    p.ele = sm[i];
    const a = out[Math.max(0, i - 1)], b = out[Math.min(out.length - 1, i + 1)];
    p.brg = bearing([a.lat, a.lon], [b.lat, b.lon]);
  });
  for (let i = 0; i < out.length - 1; i++) {
    const dd = out[i + 1].d - out[i].d;
    out[i].grade = dd > 0 ? Math.max(-0.2, Math.min(0.2, (out[i + 1].ele - out[i].ele) / dd)) : 0;
  }
  out[out.length - 1].grade = 0;
  return out;
}

/* ---------- pace model: power-balance from your watts per km range ---------- */
const G = 9.81, CRR = 0.0055, CDA = 0.36, RHO = 1.22, DRIVE = 0.97, VMAX = 50 / 3.6, CLIMB_AT = 0.02;
const DEF_POWER = { flat: 130, climb: 150 };
const routeKm = r => { let d = 0; for (let i = 1; i < r.pts.length; i++) d += dist(r.pts[i - 1], r.pts[i]); return d / 1000; };
// make sure a route has at least one power range (covers the whole route by default)
function ensurePower(r) {
  if (!Array.isArray(r.power) || !r.power.length) { r.power = [{ from: 0, to: Math.ceil(routeKm(r)), ...DEF_POWER }]; store.set('routes', routes); }
  return r.power;
}
const wOk = w => isFinite(w) && w >= 30 && w <= 600;
const validRanges = list => (list || []).filter(x => isFinite(x.from) && isFinite(x.to) && x.to > x.from && wOk(x.flat) && wOk(x.climb)).sort((a, b) => a.from - b.from);
// range in force at a km: the one covering it, else the last one before it, else the first one
function rangeAt(rs, km) {
  let cover = null, before = null;
  for (const x of rs) { if (km >= x.from && km < x.to) cover = x; if (x.to <= km) before = x; }
  return cover || before || rs[0] || DEF_POWER;
}
function solveSpeed(watts, grade, head) {
  const m = cfg.mass, P = watts * DRIVE;
  const th = Math.atan(grade), Fg = m * G * (Math.sin(th) + CRR * Math.cos(th));
  const f = v => v * Fg + 0.5 * RHO * CDA * (v + head) * Math.abs(v + head) * v - P;
  let lo = 0.5, hi = VMAX;
  if (f(hi) < 0) return VMAX; // would go faster: capped at 50 km/h
  if (f(lo) > 0) return Math.max(1.5, lo);
  for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; if (f(mid) > 0) hi = mid; else lo = mid; }
  return Math.max(1.5, lo);
}
function paceModel(ranges) {
  const rs = validRanges(ranges);
  return (grade, head, d) => {
    const x = rangeAt(rs, d / 1000);
    // flat watts on flat and downhill, climbing watts from 2 %, blended in between
    const W = grade <= 0 ? x.flat : x.flat + (x.climb - x.flat) * Math.min(1, grade / CLIMB_AT);
    return solveSpeed(W, grade, head);
  };
}
// stops: [{date:'YYYY-MM-DD', from:'HH:MM', until:'HH:MM', daily:bool}] -> sorted absolute intervals
const localUnix = (date, hm, addDays = 0) => {
  const [Y, M, D] = date.split('-').map(Number), [h, m] = hm.split(':').map(Number);
  return new Date(Y, M - 1, D + addDays, h, m).getTime() / 1000;
};
function expandStops(list) {
  const out = [];
  list.forEach((st, idx) => {
    if (!st.date || !st.from || !st.until) return;
    for (let k = 0; k < (st.daily ? 30 : 1); k++) {
      const s = localUnix(st.date, st.from, k);
      let e = localUnix(st.date, st.until, k);
      if (e <= s) e = localUnix(st.date, st.until, k + 1); // runs past midnight
      out.push({ s, e, idx });
    }
  });
  out.sort((a, b) => a.s - b.s);
  const merged = [];
  for (const x of out) { const l = merged[merged.length - 1]; if (l && x.s <= l.e) l.e = Math.max(l.e, x.e); else merged.push({ ...x }); }
  return merged;
}
// returns arrival time per point, stops actually used, and pure riding time
function timeRoute(pts, start, headAt, stops, power) {
  const sp = paceModel(power), t = [], hits = [];
  let now = start, k = 0, moving = 0;
  const pause = i => {
    while (k < stops.length && stops[k].e <= now) k++;
    if (k < stops.length && stops[k].s <= now && i < pts.length - 1) { hits.push({ i, arr: now, dep: stops[k].e, idx: stops[k].idx }); now = stops[k].e; k++; }
  };
  t.push(now); pause(0);
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], dd = pts[i].d - a.d;
    const dt = dd / sp(a.grade, headAt ? headAt(i - 1) : 0, a.d);
    moving += dt; now += dt; t.push(now); pause(i);
  }
  if (hits.length && hits[0].i === 0) t[0] = hits[0].dep; // start time falls inside a stop: wait, then go
  return { t, hits, moving };
}

/* ---------- weather (Open-Meteo) ---------- */
const VARS = 'temperature_2m,apparent_temperature,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m';
const cache = new Map();
const ymd = s => new Date(s * 1000).toISOString().slice(0, 10);
async function fetchOne(model, locs, d0, d1) {
  const p = new URLSearchParams({
    latitude: locs.map(l => l[0]).join(','), longitude: locs.map(l => l[1]).join(','),
    hourly: model === 'best_match' ? VARS + ',precipitation_probability' : VARS,
    timeformat: 'unixtime', timezone: 'GMT', start_date: d0, end_date: d1, wind_speed_unit: 'kmh',
  });
  if (model !== 'best_match') p.set('models', model);
  const key = p.toString(), hit = cache.get(key);
  if (hit && Date.now() - hit.at < 20 * 60e3) return hit.data;
  const r = await fetch('https://api.open-meteo.com/v1/forecast?' + key);
  if (!r.ok) { let m = r.status; try { m = (await r.json()).reason || m; } catch {} throw new Error(model + ': ' + m); }
  let j = await r.json();
  if (!Array.isArray(j)) j = [j];
  cache.set(key, { at: Date.now(), data: j });
  return j;
}
async function getWeather(locs, t0, t1) {
  const maxEnd = Math.floor(Date.now() / 1000) + 15 * 86400;
  const d0 = ymd(t0 - 3600), d1 = ymd(Math.min(t1 + 3600, maxEnd));
  const want = ['best_match', ...cfg.models];
  const res = await Promise.allSettled(want.map(m => fetchOne(m, locs, d0, d1)));
  const ok = res.map((r, i) => r.status === 'fulfilled' ? { m: want[i], d: r.value } : null).filter(Boolean);
  if (!ok.length) throw res[0].reason || new Error('Forecast unavailable');
  const base = ok.find(o => o.m === 'best_match') || ok[0];
  const ens = ok.filter(o => o.m !== 'best_match');
  const use = ens.length ? ens : [base];
  const times = base.d[0].hourly.time;
  const out = locs.map((_, li) => {
    const H = times.length, L = { T: [], AT: [], P: [], PP: [], WS: [], U: [], V: [], G: [], GX: [], agree: [], n: [], Tlo: [], Thi: [] };
    for (let h = 0; h < H; h++) {
      let T = 0, AT = 0, P = 0, WS = 0, U = 0, V = 0, Gs = 0, GX = 0, ag = 0, n = 0, lo = 99, hi = -99;
      for (const o of use) acc(o);
      if (!n && !use.includes(base)) acc(base); // models without data this far ahead: use the default forecast
      function acc(o) {
        const y = o.d[li] && o.d[li].hourly; if (!y) return;
        const tt = y.temperature_2m[h], ws = y.wind_speed_10m[h], wd = y.wind_direction_10m[h];
        if (tt == null || ws == null || wd == null) return;
        n++; T += tt; AT += y.apparent_temperature[h] ?? tt; const pr = y.precipitation[h] ?? 0; P += pr; if (pr >= 0.1) ag++;
        WS += ws; U += -ws * Math.sin(wd * RAD); V += -ws * Math.cos(wd * RAD);
        const g = y.wind_gusts_10m[h] ?? ws; Gs += g; GX = Math.max(GX, g); lo = Math.min(lo, tt); hi = Math.max(hi, tt);
      }
      L.ok = L.ok || []; L.ok.push(n > 0);
      n = n || 1;
      L.T.push(T / n); L.AT.push(AT / n); L.P.push(P / n); L.WS.push(WS / n); L.U.push(U / n); L.V.push(V / n);
      L.G.push(Gs / n); L.GX.push(GX); L.agree.push(ag); L.n.push(n); L.Tlo.push(lo); L.Thi.push(hi);
      const bp = base.d[li] && base.d[li].hourly.precipitation_probability;
      L.PP.push(bp && bp[h] != null ? bp[h] : null);
    }
    return L;
  });
  let lastOk = times.length - 1;
  while (lastOk > 0 && !out.every(L => L.ok[lastOk])) lastOk--;
  return { times, horizon: times[lastOk] + 3600, locs: out, models: use.map(o => o.m), failed: want.filter(m => !ok.find(o => o.m === m)), at: Date.now() };
}
function wxAt(wx, li, t) {
  const L = wx.locs[li], T0 = wx.times[0], n = wx.times.length;
  let f = (t - T0) / 3600; f = Math.max(0, Math.min(n - 1.0001, f));
  const i = Math.floor(f), r = f - i, k = Math.min(n - 1, i + 1);
  const lerp = a => a[i] + (a[k] - a[i]) * r;
  const U = lerp(L.U), V = lerp(L.V);
  const pp = L.PP[i] == null ? null : (L.PP[k] == null ? L.PP[i] : lerp(L.PP));
  return { T: lerp(L.T), AT: lerp(L.AT), P: lerp(L.P), PP: pp, WS: lerp(L.WS), WD: (Math.atan2(-U, -V) / RAD + 360) % 360,
    G: lerp(L.G), GX: Math.max(L.GX[i], L.GX[k]), agree: r < .5 ? L.agree[i] : L.agree[k], n: L.n[i], Tlo: lerp(L.Tlo), Thi: lerp(L.Thi) };
}

/* ---------- main calculation ---------- */
function activeRoute() { return routes.find(r => r.id === state.routeId); }
function startUnix() {
  const d = $('#date').value, t = $('#time').value;
  if (!d || !t) return null;
  const [Y, M, D] = d.split('-').map(Number), [h, m] = t.split(':').map(Number);
  return new Date(Y, M - 1, D, h, m).getTime() / 1000;
}
let runId = 0;
async function run(force) {
  const r = activeRoute(), start = startUnix();
  render.empty(!r);
  if (!r || start == null) return;
  const my = ++runId;
  if (force) cache.clear();
  let pts = resample(r.pts);
  if ($('#reverse').checked) {
    const tot = pts[pts.length - 1].d;
    pts = pts.reverse().map(p => ({ ...p, d: tot - p.d }));
    pts.forEach((p, i) => { const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)]; p.brg = bearing([a.lat, a.lon], [b.lat, b.lon]); });
    for (let i = 0; i < pts.length - 1; i++) { const dd = pts[i + 1].d - pts[i].d; pts[i].grade = dd > 0 ? Math.max(-.2, Math.min(.2, (pts[i + 1].ele - pts[i].ele) / dd)) : 0; }
    pts[pts.length - 1].grade = 0;
  }
  const total = pts[pts.length - 1].d;
  // forecast sample points along the route (~every 2–8 km, max 70)
  const every = Math.max(2000, total / 69);
  const samp = []; const keyIdx = new Map(); const locs = [];
  for (let d = 0; ; d += every) {
    const i = Math.min(pts.length - 1, Math.round(Math.min(d, total) / STEP));
    const p = pts[i], key = p.lat.toFixed(2) + ',' + p.lon.toFixed(2);
    if (!keyIdx.has(key)) { keyIdx.set(key, locs.length); locs.push([+p.lat.toFixed(3), +p.lon.toFixed(3)]); }
    samp.push({ i, li: keyIdx.get(key) });
    if (d >= total) break;
  }
  const liOf = pts.map(p => { // nearest sample by distance along route
    let best = samp[0], bd = 1e12;
    for (const s of samp) { const dd = Math.abs(pts[s.i].d - p.d); if (dd < bd) { bd = dd; best = s; } }
    return best.li;
  });
  const stops = expandStops(r.stops || []), power = ensurePower(r);
  const p1 = timeRoute(pts, start, null, stops, power), t1 = p1.t;
  status(`Getting forecast for ${locs.length} points…`);
  let wx;
  try { wx = await getWeather(locs, start, t1[t1.length - 1] + 3 * 3600); }
  catch (e) { if (my === runId) status(navigator.onLine === false ? 'You are offline. Connect to get a forecast.' : 'Forecast failed: ' + e.message, true); return; }
  if (my !== runId) return;
  let pass = p1;
  if ($('#windAdj').checked) {
    const headAt = i => { const w = wxAt(wx, liOf[i], t1[i]); return 0.7 * w.WS / 3.6 * Math.cos((w.WD - pts[i].brg) * RAD); };
    pass = timeRoute(pts, start, headAt, stops, power);
  }
  const times = pass.t;
  const rows = pts.map((p, i) => {
    const w = wxAt(wx, liOf[i], times[i]);
    const rel = (((w.WD - p.brg) % 360) + 540) % 360 - 180; // 0 = straight into your face
    return { ...p, t: times[i], ...w, rel, head: w.WS * Math.cos(rel * RAD), cross: w.WS * Math.sin(rel * RAD), beyond: times[i] > wx.horizon };
  });
  // weather at each stop while you're there
  const hits = pass.hits.map(h => {
    const li = liOf[h.i]; let tmin = 99, amin = 99, mm = 0, gmax = 0, ppmax = 0, wmax = 0, wdir = 0;
    for (let t = h.arr; t < h.dep; t += 1800) {
      const w = wxAt(wx, li, t);
      tmin = Math.min(tmin, w.T); amin = Math.min(amin, w.AT); mm += w.P * Math.min(0.5, (h.dep - t) / 3600);
      gmax = Math.max(gmax, w.G); ppmax = Math.max(ppmax, w.PP ?? 0); if (w.WS > wmax) { wmax = w.WS; wdir = w.WD; }
    }
    return { ...h, d: pts[h.i].d, lat: pts[h.i].lat, lon: pts[h.i].lon, tmin, amin, mm, gmax, ppmax, wmax, wdir, beyond: h.dep > wx.horizon };
  });
  hits.forEach(h => { rows[h.i].dep = h.dep; rows[h.i].stop = h; });
  const end = times[times.length - 1];
  state.multi = new Date(start * 1000).toDateString() !== new Date(end * 1000).toDateString();
  state.result = { rows, samp, wx, start, hits, moving: pass.moving, moving0: p1.moving, total, routeId: r.id, rev: $('#reverse').checked };
  state.cursor = Math.min(state.cursor, rows.length - 1);
  const miss = wx.failed.filter(m => m !== 'best_match').map(m => (MODELS.find(x => x[0] === m) || [0, m])[1]);
  const far = rows.findIndex(x => x.beyond);
  status(`Forecast ${fmtT(wx.at / 1000)} · ${wx.models.length} model${wx.models.length > 1 ? 's' : ''} combined` + (miss.length ? ` · unavailable: ${miss.join(', ')}` : '') +
    (far >= 0 ? ` · No forecast yet after km ${Math.round(rows[far].d / 1000)} (${fmtW(rows[far].t)}). Forecasts reach about 16 days ahead.` : ''), far >= 0);
  render.all();
}

/* ---------- formatting & colour ---------- */
const fmtT = s => new Date(s * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const fmtW = s => (state.multi ? new Date(s * 1000).toLocaleDateString('en-GB', { weekday: 'short' }) + ' ' : '') + fmtT(s); // adds weekday on multi-day rides
const fmtDur = s => { const m = Math.round(s / 60); return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0'); };
const r0 = x => Math.round(x), r1 = x => (Math.round(x * 10) / 10).toFixed(1);
function ramp(stops, v) {
  if (v <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) if (v <= stops[i][0]) {
    const [a, ca] = stops[i - 1], [b, cb] = stops[i], f = (v - a) / (b - a);
    const h = c => [1, 3, 5].map(k => parseInt(c.slice(k, k + 2), 16));
    const A = h(ca), B = h(cb);
    return '#' + A.map((x, k) => Math.round(x + (B[k] - x) * f).toString(16).padStart(2, '0')).join('');
  }
  return stops[stops.length - 1][1];
}
const SC = {
  wind: { stops: [[-25, '#1a8f4e'], [-8, '#7cc68c'], [0, '#e9d98a'], [8, '#f39a5b'], [25, '#c9302c']], v: r => r.head, lab: ['Tailwind', 'Cross', 'Headwind'] },
  rain: { stops: [[0, '#9fb3ad'], [0.1, '#8cc4f0'], [0.5, '#3d8fe0'], [2, '#1f4fb8'], [5, '#5a1f9e']], v: r => r.P, lab: ['Dry', '0.5 mm/h', '5+ mm/h'] },
  temp: { stops: [[-5, '#5b3fb5'], [0, '#3b7bd9'], [8, '#36b0a8'], [15, '#9ccf4a'], [22, '#f2b33d'], [30, '#e0482f']], v: r => r.T, lab: ['−5 °C', '15 °C', '30 °C'] },
};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function windTag(r) {
  if (r.WS < 6) return ['Calm', '#8a9a95'];
  const a = Math.abs(r.rel);
  if (a <= 45) return ['Headwind', '#c9302c'];
  if (a >= 135) return ['Tailwind', '#1a8f4e'];
  return [a < 90 ? 'Cross-head' : 'Cross-tail', '#c98a1a'];
}
function status(msg, err) { const s = $('#status'); s.textContent = msg || ''; s.classList.toggle('err', !!err); }

/* ---------- rendering ---------- */
const render = {
  empty(isEmpty) { $('#empty').hidden = !isEmpty; $('#out').hidden = isEmpty; },
  all() { this.summary(); this.map(); this.chart(); this.table(); this.cursor(); stopInfo(); },

  summary() {
    const { rows, start, total, hits, moving, moving0 } = state.result, end = rows[rows.length - 1].t, dur = end - start;
    let climb = 0, rainMm = 0, wetKm = 0, maxPP = 0, maxG = 0, tmin = 99, tmax = -99, amin = 99, hd = 0, cr = 0, tl = 0, calm = 0;
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1], b = rows[i], dd = b.d - a.d;
      if (b.ele > a.ele) climb += b.ele - a.ele;
      rainMm += a.P * (b.t - (a.dep || a.t)) / 3600; if (a.P >= 0.1) wetKm += dd / 1000;
      const [tg] = windTag(a);
      if (tg === 'Calm') calm += dd; else if (tg === 'Headwind' || tg === 'Cross-head' && Math.abs(a.rel) < 70) hd += dd; else if (tg === 'Tailwind' || tg === 'Cross-tail' && Math.abs(a.rel) > 110) tl += dd; else cr += dd;
    }
    for (const r of rows) { maxPP = Math.max(maxPP, r.PP ?? 0); maxG = Math.max(maxG, r.G); tmin = Math.min(tmin, r.T); tmax = Math.max(tmax, r.T); amin = Math.min(amin, r.AT); }
    const tot = hd + cr + tl + calm || 1, pc = x => Math.round(x / tot * 100);
    const windEff = $('#windAdj').checked ? Math.round((moving - moving0) / 60) : null;
    const dry = rainMm < 0.2 && maxPP < 30;
    $('#sum').innerHTML = `
      <div class="kpi"><div class="lab">Ride</div><b>${fmtW(start)} → ${fmtW(end)}</b><small>${r1(total / 1000)} km · ${fmtDur(moving)} riding (⌀ ${r1(total / moving * 3.6)} km/h)${hits.length ? ` · ${hits.length} stop${hits.length > 1 ? 's' : ''} · ${fmtDur(dur)} total` : ''} · ${r0(climb)} m up</small></div>
      <div class="kpi"><div class="lab">Temperature while riding</div><b>${r0(tmin)}–${r0(tmax)} °C</b><small>Feels like down to ${r0(amin)} °C</small></div>
      <div class="kpi"><div class="lab">Rain</div><b>${dry ? 'Dry' : r1(rainMm) + ' mm'}</b><small>${dry ? 'Max chance ' + r0(maxPP) + '%' : r1(wetKm) + ' km in rain · max chance ' + r0(maxPP) + '%'}</small></div>
      <div class="kpi"><div class="lab">Wind for you</div>
        <div class="split" aria-hidden="true"><i style="width:${pc(hd)}%;background:#c9302c"></i><i style="width:${pc(cr)}%;background:#e2b24a"></i><i style="width:${pc(tl)}%;background:#1a8f4e"></i><i style="width:${pc(calm)}%;background:#9fb3ad"></i></div>
        <small>${pc(hd)}% head · ${pc(cr)}% cross · ${pc(tl)}% tail${calm ? ' · ' + pc(calm) + '% calm' : ''}</small>
        <small>Gusts to ${r0(maxG)} km/h${windEff != null ? ` · wind ${windEff >= 0 ? 'costs' : 'saves'} ${Math.abs(windEff)} min` : ''}</small></div>`;
  },

  map() {
    const { rows, samp } = state.result, mode = cfg.mode, sc = SC[mode];
    if (!state.map) {
      state.map = L.map('map', { zoomControl: true, attributionControl: true }).setView([rows[0].lat, rows[0].lon], 11);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(state.map);
      state.layers = L.layerGroup().addTo(state.map);
      state.marker = L.circleMarker([0, 0], { radius: 8, color: '#fff', weight: 3, fillColor: '#10201c', fillOpacity: 1 }).addTo(state.map);
    }
    const g = state.layers; g.clearLayers();
    // casing then coloured chunks
    L.polyline(rows.map(r => [r.lat, r.lon]), { color: '#10201c', weight: 10, opacity: .45 }).addTo(g);
    let chunk = [[rows[0].lat, rows[0].lon]], col = ramp(sc.stops, sc.v(rows[0]));
    for (let i = 1; i < rows.length; i++) {
      chunk.push([rows[i].lat, rows[i].lon]);
      const c = ramp(sc.stops, sc.v(rows[i]));
      if (c !== col || i === rows.length - 1) { L.polyline(chunk, { color: col, weight: 6, opacity: 1, lineCap: 'round' }).addTo(g); chunk = [[rows[i].lat, rows[i].lon]]; col = c; }
    }
    // invisible wide line on top so a tap anywhere on the route shows details
    const hit = L.polyline(rows.map(r => [r.lat, r.lon]), { color: '#000', weight: 22, opacity: 0 }).addTo(g);
    hit.on('click', e => {
      let bi = 0, bd = 1e12;
      rows.forEach((r, i) => { const d = (r.lat - e.latlng.lat) ** 2 + ((r.lon - e.latlng.lng) * Math.cos(r.lat * RAD)) ** 2; if (d < bd) { bd = d; bi = i; } });
      state.cursor = bi; render.cursor();
      const r = rows[bi], [tg] = windTag(r);
      L.popup({ autoPan: false }).setLatLng([r.lat, r.lon]).setContent(`<b>km ${r1(r.d / 1000)} · ${fmtW(r.t)}</b><br>You ride ${compass(r.brg)}, wind from ${compass(r.WD)} ${r0(r.WS)} km/h<br><b>${tg}</b> · ${r0(r.T)} °C · ${r.P >= 0.05 ? r1(r.P) + ' mm/h' : 'dry'}`).openOn(state.map);
    });
    // direction-of-travel chevrons, so you can see which way the route runs
    const nCh = 16, every = rows.length / nCh;
    for (let k = 0; k < nCh; k++) {
      const r = rows[Math.min(rows.length - 1, Math.round((k + 0.5) * every))];
      L.marker([r.lat, r.lon], { icon: L.divIcon({ html: `<svg viewBox="0 0 16 16" class="chev" style="transform:rotate(${r.brg}deg)"><path d="M3 11l5-5 5 5" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 11l5-5 5 5" fill="none" stroke="#10201c" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`, className: '', iconSize: [20, 20], iconAnchor: [10, 10] }), interactive: false, keyboard: false }).addTo(g);
    }
    // wind arrows at forecast points (up to 12), pointing the way the wind blows
    const stepA = Math.max(1, Math.ceil(samp.length / 12));
    for (let k = 0; k < samp.length; k += stepA) {
      const r = rows[samp[k].i];
      const html = `<div class="warr"><svg viewBox="0 0 24 24" style="transform:rotate(${r.WD + 180}deg)"><path d="M12 21V5M6 10.5 12 4l6 6.5" fill="none" stroke="#10201c" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 21V5M6 10.5 12 4l6 6.5" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg><span>${r0(r.WS)}</span></div>`;
      L.marker([r.lat, r.lon], { icon: L.divIcon({ html, className: '', iconSize: [30, 44], iconAnchor: [15, 22] }), interactive: false, keyboard: false }).addTo(g);
    }
    state.result.hits.forEach((h, n) => {
      L.marker([h.lat, h.lon], { icon: L.divIcon({ html: `<div class="stopPin">${n + 1}</div>`, className: '', iconSize: [26, 26], iconAnchor: [13, 13] }) })
        .bindPopup(`<b>Stop ${n + 1} · km ${r1(h.d / 1000)}</b><br>${fmtW(h.arr)} → ${fmtW(h.dep)}<br>Low ${r0(h.tmin)} °C (feels ${r0(h.amin)}) · rain ${r1(h.mm)} mm · gusts ${r0(h.gmax)} km/h`).addTo(g);
    });
    L.circleMarker([rows[0].lat, rows[0].lon], { radius: 7, color: '#fff', weight: 2, fillColor: '#1a8f4e', fillOpacity: 1 }).bindTooltip('Start').addTo(g);
    const z = rows[rows.length - 1];
    L.circleMarker([z.lat, z.lon], { radius: 7, color: '#fff', weight: 2, fillColor: '#c9302c', fillOpacity: 1 }).bindTooltip('Finish').addTo(g);
    const fitKey = state.result.routeId + state.result.rev;
    if (state.fitFor !== fitKey) { state.map.fitBounds(L.latLngBounds(rows.map(r => [r.lat, r.lon])), { padding: [24, 24] }); state.fitFor = fitKey; }
    setTimeout(() => state.map.invalidateSize(), 50);
    const grad = `linear-gradient(90deg,${sc.stops.map((s, i) => `${s[1]} ${i / (sc.stops.length - 1) * 100}%`).join(',')})`;
    const unit = mode === 'wind' ? 'Arrows: where the wind blows to (km/h). Chevrons: your direction. Tap the route for details.' : mode === 'rain' ? 'mm per hour' : 'Air temperature';
    $('#legend').innerHTML = `<span>${sc.lab[0]}</span><span class="bar" style="background:${grad}"></span><span>${sc.lab[2]}</span><span style="margin-left:8px">${unit}</span>`;
  },

  chart() {
    const svg = $('#chart'), W = svg.clientWidth || 360, { rows, total } = state.result;
    const L0 = 38, R0 = 10, X = d => L0 + d / total * (W - L0 - R0);
    const bands = [['Temp °C (dashed: feels like)', 34, 72], ['Rain mm/h', 128, 46], ['Wind for you km/h  ▲ head  ▼ tail', 198, 68], ['Elevation m', 288, 32]];
    let s = '';
    // time ticks on top
    const t0 = rows[0].t, tEnd = rows[rows.length - 1].t;
    const mv = state.result.moving, tickEvery = mv > 30 * 3600 ? 6 * 3600 : mv > 12 * 3600 ? 3 * 3600 : mv > 5 * 3600 ? 7200 : 3600;
    let hr = Math.ceil(t0 / tickEvery) * tickEvery, ri = 0, lastX = -99, lastDay = '';
    for (; hr <= tEnd; hr += tickEvery) {
      while (ri < rows.length - 1 && rows[ri].t < hr) ri++;
      if (rows[ri].t - hr > tickEvery) continue; // you're stopped at this hour
      const x = X(rows[ri].d); if (x - lastX < 44) continue; lastX = x;
      const day = new Date(hr * 1000).toLocaleDateString('en-GB', { weekday: 'short' });
      const lab = state.multi && day !== lastDay ? day + ' ' + fmtT(hr) : fmtT(hr); lastDay = day;
      s += `<line x1="${x}" x2="${x}" y1="14" y2="322" stroke="var(--line)"/><text x="${x}" y="11" text-anchor="middle">${lab}</text>`;
    }
    state.result.hits.forEach((h, n) => { const x = X(h.d); s += `<line x1="${x}" x2="${x}" y1="16" y2="322" stroke="var(--accent)" stroke-width="2" stroke-dasharray="5 3"/><circle cx="${x}" cy="22" r="8" fill="var(--accent)"/><text x="${x}" y="25.5" text-anchor="middle" style="fill:#fff;font-weight:700">${n + 1}</text>`; });
    for (const [name, y] of bands) s += `<text class="ttl" x="${L0 + 4}" y="${y - 5}">${name}</text>`;
    // temp
    const [, ty, th] = bands[0];
    let lo = Math.floor(Math.min(...rows.map(r => Math.min(r.AT, r.T))) - 1), hi = Math.ceil(Math.max(...rows.map(r => r.T)) + 1);
    if (hi - lo < 6) { const c = (hi + lo) / 2; lo = Math.floor(c - 3); hi = Math.ceil(c + 3); }
    const TY = v => ty + th - (v - lo) / (hi - lo) * th;
    const thin = Math.max(1, Math.floor(rows.length / 400));
    const path = f => rows.filter((_, i) => i % thin === 0 || i === rows.length - 1).map((r, i) => (i ? 'L' : 'M') + X(r.d).toFixed(1) + ' ' + f(r).toFixed(1)).join('');
    s += `<text x="${L0 - 4}" y="${ty + 8}" text-anchor="end">${hi}</text><text x="${L0 - 4}" y="${ty + th}" text-anchor="end">${lo}</text>`;
    if (lo < 0 && hi > 0) s += `<line x1="${L0}" x2="${W - R0}" y1="${TY(0)}" y2="${TY(0)}" stroke="#3b7bd9" stroke-dasharray="3 3"/>`;
    s += `<path d="${path(r => TY(r.AT))}" fill="none" stroke="var(--temp)" stroke-width="1.5" stroke-dasharray="4 3" opacity=".8"/>`;
    s += `<path d="${path(r => TY(r.T))}" fill="none" stroke="var(--temp)" stroke-width="2.5"/>`;
    // rain bars + probability
    const [, ry, rh] = bands[1], pmax = Math.max(2, ...rows.map(r => r.P));
    const bw = Math.max(1, (W - L0 - R0) / rows.length * thin);
    s += `<text x="${L0 - 4}" y="${ry + 8}" text-anchor="end">${r1(pmax)}</text><text x="${L0 - 4}" y="${ry + rh}" text-anchor="end">0</text><line x1="${L0}" x2="${W - R0}" y1="${ry + rh}" y2="${ry + rh}" stroke="var(--line)"/>`;
    rows.forEach((r, i) => { if (i % thin || r.P < 0.05) return; const h = r.P / pmax * rh; s += `<rect x="${X(r.d).toFixed(1)}" y="${(ry + rh - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="var(--rain)"/>`; });
    if (rows.some(r => r.PP != null)) s += `<path d="${path(r => ry + rh - (r.PP ?? 0) / 100 * rh)}" fill="none" stroke="var(--rain)" stroke-width="1.2" opacity=".55"/><text x="${W - R0}" y="${ry - 5}" text-anchor="end">line: chance %</text>`;
    // wind: headwind component (up = head, down = tail)
    const [, wy, wh] = bands[2], wm = Math.max(10, ...rows.map(r => Math.abs(r.head))), mid = wy + wh / 2;
    s += `<text x="${L0 - 4}" y="${wy + 8}" text-anchor="end">${r0(wm)}</text><text x="${L0 - 4}" y="${mid + 4}" text-anchor="end">0</text><text x="${L0 - 4}" y="${wy + wh}" text-anchor="end">${r0(wm)}</text>`;
        rows.forEach((r, i) => { if (i % thin) return; const h = r.head / wm * wh / 2; s += `<rect x="${X(r.d).toFixed(1)}" y="${(h > 0 ? mid - h : mid).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.abs(h).toFixed(1)}" fill="${h > 0 ? '#c9302c' : '#1a8f4e'}"/>`; });
    s += `<line x1="${L0}" x2="${W - R0}" y1="${mid}" y2="${mid}" stroke="var(--mute)" stroke-width=".7"/>`;
    // elevation
    const [, ey, eh] = bands[3], emin = Math.min(...rows.map(r => r.ele)), emax = Math.max(emin + 20, ...rows.map(r => r.ele));
    const EY = v => ey + eh - (v - emin) / (emax - emin) * eh;
    s += `<path d="${path(r => EY(r.ele))}L${X(total)} ${ey + eh}L${L0} ${ey + eh}Z" fill="var(--mute)" opacity=".3"/>`;
    s += `<text x="${L0 - 4}" y="${ey + 8}" text-anchor="end">${r0(emax)}</text><text x="${L0 - 4}" y="${ey + eh}" text-anchor="end">${r0(emin)}</text>`;
    // km axis
    const kmStep = [5, 10, 20, 25, 50, 100, 200].find(k => total / 1000 / k <= (W - L0) / 42) || 500;
    for (let k = kmStep; k * 1000 < total; k += kmStep) s += `<text x="${X(k * 1000)}" y="${ey + eh + 12}" text-anchor="middle">${k}</text>`;
    s += `<text x="${L0}" y="${ey + eh + 12}">km</text>`;
    s += `<line id="cur" x1="0" x2="0" y1="14" y2="322" stroke="var(--ink)" stroke-width="1.5"/>`;
    svg.setAttribute('viewBox', `0 0 ${W} 336`);
    svg.style.height = '336px';
    svg.innerHTML = s;
    state.X = X;
  },

  table() {
    const { rows, total } = state.result;
    const stepKm = total > 400e3 ? 25 : total > 150e3 ? 10 : 5, out = [];
    for (let k = 0; ; k += stepKm) {
      const i = Math.min(rows.length - 1, Math.round(Math.min(k * 1000, total) / STEP));
      out.push(i);
      if (k * 1000 >= total) break;
    }
    state.result.hits.forEach(h => { if (!out.includes(h.i)) out.push(h.i); });
    out.sort((a, b) => a - b);
    $('#rows').innerHTML = out.map(i => {
      const st = rows[i].stop, n = st ? state.result.hits.indexOf(st) + 1 : 0;
      const stopRow = st ? `<tr class="stoprow" data-i="${i}"><td colspan="5"><b>Stop ${n}</b> · ${fmtW(st.arr)} → ${fmtW(st.dep)} · low ${r0(st.tmin)}° (feels ${r0(st.amin)}°) · ${st.mm >= 0.1 ? r1(st.mm) + ' mm rain' : 'dry'} · wind ${compass(st.wdir)} up to ${r0(st.wmax)}, gusts ${r0(st.gmax)}${st.beyond ? ' · beyond forecast' : ''}</td></tr>` : '';
      return rowHtml(i) + stopRow;
    }).join('');
    function rowHtml(i) {
      const r = rows[i], [tg, tc] = windTag(r);
      const rain = r.P >= 0.1 ? `${r1(r.P)} mm` : 'dry';
      const pp = r.PP != null && (r.P >= 0.1 || r.PP >= 10) ? ` <small style="color:var(--mute)">${r0(r.PP)}%</small>` : '';
      return `<tr data-i="${i}"${r.beyond ? ' class="beyond"' : ''}><td>${r1(r.d / 1000)}</td><td>${fmtW(r.t)}</td><td>${r0(r.T)}° <small style="color:var(--mute)">${r0(r.AT)}°</small></td><td>${rain}${pp}</td><td><span class="dir" style="transform:rotate(${r.WD + 180}deg)">↑</span> ${compass(r.WD)} ${r0(r.WS)} <span class="tag" style="background:${tc}">${tg.replace('wind', '').replace('Cross-h', 'X-h').replace('Cross-t', 'X-t')}</span></td></tr>`;
    }
  },

  cursor() {
    if (!state.result) return;
    const r = state.result.rows[state.cursor], c = $('#cur');
    if (c && state.X) { const x = state.X(r.d); c.setAttribute('x1', x); c.setAttribute('x2', x); }
    if (state.marker) state.marker.setLatLng([r.lat, r.lon]);
    const [tg, tc] = windTag(r);
    const agree = r.n > 1 ? ` · ${r.agree}/${r.n} models wet` : '';
    $('#readout').innerHTML = `<span><b>km ${r1(r.d / 1000)}</b> at <b>${fmtW(r.t)}</b>${r.stop ? ` · <b>stop until ${fmtW(r.dep)}</b>` : ''}${r.beyond ? ' · <b>beyond forecast</b>' : ''}</span>
      <span><b>${r1(r.T)} °C</b> feels ${r0(r.AT)} °C${r.n > 1 ? ` <small style="color:var(--mute)">(models ${r0(r.Tlo)}–${r0(r.Thi)})</small>` : ''}</span>
      <span>Rain <b>${r.P >= 0.05 ? r1(r.P) + ' mm/h' : 'none'}</b>${r.PP != null ? ' · ' + r0(r.PP) + '% chance' : ''}${agree}</span>
      <span>You ride <b>${compass(r.brg)}</b> · wind from <b>${compass(r.WD)} ${r0(r.WS)} km/h</b>, gusts ${r0(r.G)} · <span class="tag" style="background:${tc}">${tg}</span> ${r.WS >= 6 ? (r.head >= 0 ? r0(r.head) + ' km/h against you' : r0(-r.head) + ' km/h behind you') : ''}</span>`;
    document.querySelectorAll('#rows tr').forEach(tr => tr.classList.toggle('on', +tr.dataset.i === state.cursor));
  },
};

/* ---------- stops editor (saved with each route) ---------- */
function renderStops() {
  const r = activeRoute(), box = $('#stops');
  if (!r) { box.innerHTML = ''; return; }
  const list = r.stops || [];
  box.innerHTML = list.length ? list.map((st, k) => `
    <div class="stop" data-k="${k}">
      <div class="sgrid">
        <div class="num">${k + 1}</div>
        <label class="sd">${st.daily ? 'From date' : 'Date'}<input type="date" data-f="date" value="${esc(st.date)}"></label>
        <label class="sf">Stop at<input type="time" data-f="from" step="300" value="${esc(st.from)}"></label>
        <label class="su">Ride on at<input type="time" data-f="until" step="300" value="${esc(st.until)}"></label>
        <button class="x" type="button" data-del="${k}" aria-label="Remove stop ${k + 1}">✕</button>
      </div>
      <div class="sopt"><label><input type="checkbox" data-f="daily" ${st.daily ? 'checked' : ''}> Repeat every day</label><span class="sinfo" id="si${k}"></span></div>
    </div>`).join('') : '<p class="noStops">No stops. Add one to pause the ride, for example overnight from 21:00 to 05:00. Stops run past midnight on their own.</p>';
  stopInfo();
}
function stopInfo() {
  const r = activeRoute(); if (!r || !state.result || state.result.routeId !== r.id) return;
  (r.stops || []).forEach((st, k) => {
    const el = $('#si' + k); if (!el) return;
    const hs = state.result.hits.filter(h => h.idx === k);
    el.innerHTML = hs.length ? hs.map(h => `<b>km ${Math.round(h.d / 1000)}</b> · ${fmtW(h.arr)} → ${fmtW(h.dep)}`).join(' · ') : 'Not reached on this ride';
  });
}
function saveStops() { store.set('routes', routes); }
function bindStops() {
  $('#addStop').addEventListener('click', () => {
    const r = activeRoute(); if (!r) return;
    r.stops = r.stops || [];
    const prev = r.stops[r.stops.length - 1];
    let date = $('#date').value;
    if (prev) { const [Y, M, D] = prev.date.split('-').map(Number), d = new Date(Y, M - 1, D + 1); date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
    r.stops.push({ date, from: prev ? prev.from : '21:00', until: prev ? prev.until : '05:00', daily: false });
    saveStops(); renderStops(); run();
  });
  $('#stops').addEventListener('change', e => {
    const f = e.target.dataset.f, row = e.target.closest('.stop'), r = activeRoute();
    if (!f || !row || !r) return;
    const st = r.stops[+row.dataset.k];
    st[f] = f === 'daily' ? e.target.checked : e.target.value;
    saveStops();
    if (f === 'daily') { const lab = row.querySelector('.sd'); lab.firstChild.textContent = st.daily ? 'From date' : 'Date'; }
    soon();
  });
  $('#stops').addEventListener('click', e => {
    const b = e.target.closest('[data-del]'), r = activeRoute(); if (!b || !r) return;
    r.stops.splice(+b.dataset.del, 1); saveStops(); renderStops(); run();
  });
}

/* ---------- power ranges editor (saved with each route) ---------- */
const flatKmh = w => r1(solveSpeed(w, 0, 0) * 3.6);
function renderPower() {
  const r = activeRoute(), box = $('#power');
  if (!r) { box.innerHTML = ''; return; }
  const list = ensurePower(r);
  box.innerHTML = list.map((x, k) => `
    <div class="prange" data-k="${k}">
      <div class="pgrid">
        <label>From km<input type="number" data-f="from" min="0" step="any" inputmode="decimal" value="${esc(x.from)}"></label>
        <label>To km<input type="number" data-f="to" min="0" step="any" inputmode="decimal" value="${esc(x.to)}"></label>
        <label>Flat W<input type="number" data-f="flat" min="30" max="600" step="5" inputmode="numeric" value="${esc(x.flat)}"></label>
        <label>Climb W<input type="number" data-f="climb" min="30" max="600" step="5" inputmode="numeric" value="${esc(x.climb)}"></label>
        <button class="x" type="button" data-del="${k}" aria-label="Remove range ${k + 1}"${list.length < 2 ? ' disabled' : ''}>✕</button>
      </div>
      <div class="pinfo" id="pi${k}"></div>
    </div>`).join('');
  powerInfo();
}
function powerInfo() {
  const r = activeRoute(); if (!r || !r.power) return;
  r.power.forEach((x, k) => {
    const el = $('#pi' + k); if (!el) return;
    const bad = !(isFinite(x.from) && isFinite(x.to) && x.to > x.from);
    el.classList.toggle('bad', bad);
    el.innerHTML = bad ? 'Ignored: “To km” must be more than “From km”' : `≈ <b>${flatKmh(x.flat)} km/h</b> on the flat`;
  });
  const first = validRanges(r.power)[0];
  $('#flatEst').textContent = first ? `≈ ${flatKmh(first.flat)} km/h on the flat` : '';
}
function bindPower() {
  $('#addRange').addEventListener('click', () => {
    const r = activeRoute(); if (!r) return;
    const list = ensurePower(r), prev = list[list.length - 1], tot = Math.ceil(routeKm(r));
    if (prev.to < tot) list.push({ from: prev.to, to: tot, flat: prev.flat, climb: prev.climb });
    else { const mid = Math.round((prev.from + prev.to) / 2); list.push({ from: mid, to: prev.to, flat: prev.flat, climb: prev.climb }); prev.to = mid; }
    store.set('routes', routes); renderPower(); run();
  });
  $('#power').addEventListener('input', e => {
    const f = e.target.dataset.f, row = e.target.closest('.prange'), r = activeRoute();
    if (!f || !row || !r) return;
    const v = parseFloat(e.target.value);
    if (!isFinite(v) || v < 0 || ((f === 'flat' || f === 'climb') && !wOk(v))) return; // keep last good value while typing
    r.power[+row.dataset.k][f] = v;
    store.set('routes', routes); powerInfo(); soon();
  });
  $('#power').addEventListener('click', e => {
    const b = e.target.closest('[data-del]'), r = activeRoute(); if (!b || !r || r.power.length < 2) return;
    r.power.splice(+b.dataset.del, 1); store.set('routes', routes); renderPower(); run();
  });
}

/* ---------- route list & inputs ---------- */
function fillRoutes() {
  const sel = $('#route');
  sel.innerHTML = routes.length ? routes.map(r => `<option value="${esc(r.id)}">${esc(r.name)} · ${Math.round(routeKm(r))} km</option>`
  ).join('') : '<option value="">No routes yet</option>';
  if (!routes.find(r => r.id === state.routeId)) state.routeId = routes[0] ? routes[0].id : '';
  sel.value = state.routeId;
  renderStops(); renderPower();
  $('#del').disabled = !routes.length;
}
async function importFile(file) {
  try {
    const route = parseGPX(await file.text(), file.name || 'Route');
    routes.unshift(route);
    if (!store.set('routes', routes)) { routes.shift(); throw new Error('Storage is full. Delete a route and try again.'); }
    state.routeId = route.id; store.set('last', route.id); state.cursor = 0;
    fillRoutes(); run();
  } catch (e) { status(e.message, true); }
}
function saveCfg() { store.set('cfg', cfg); }
function initInputs() {
  $('#mass').value = cfg.mass;
  $('#windAdj').checked = cfg.windAdj;
  const now = new Date();
  let tod = cfg.timeOfDay;
  if (!tod) { const n = new Date(now.getTime() + 3600e3); tod = String(n.getHours()).padStart(2, '0') + ':00'; }
  const [h, m] = tod.split(':').map(Number), d = new Date(now); d.setHours(h, m, 0, 0);
  if (d < now - 30 * 60e3) d.setDate(d.getDate() + 1); // usual start time already passed → tomorrow
  $('#date').value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  $('#time').value = tod;
  $('#models').innerHTML = MODELS.map(([id, nm]) => `<label><input type="checkbox" value="${id}" ${cfg.models.includes(id) ? 'checked' : ''}> ${nm}</label>`).join('');
  document.querySelectorAll('#mode button').forEach(b => b.setAttribute('aria-pressed', b.dataset.m === cfg.mode));
}
let deb;
const soon = () => { clearTimeout(deb); deb = setTimeout(() => run(), 350); };

function bind() {
  const pick = () => $('#file').click();
  $('#importBtn').addEventListener('click', pick);
  $('#importBtn2').addEventListener('click', pick);
  $('#file').addEventListener('change', e => { const f = e.target.files[0]; if (f) importFile(f); e.target.value = ''; });
  $('#route').addEventListener('change', e => { state.routeId = e.target.value; store.set('last', state.routeId); state.cursor = 0; renderStops(); renderPower(); run(); });
  $('#date').addEventListener('change', soon);
  $('#time').addEventListener('change', e => { cfg.timeOfDay = e.target.value; saveCfg(); soon(); });
  $('#mass').addEventListener('input', e => { const v = +e.target.value; if (v >= 40 && v <= 160) { cfg.mass = v; saveCfg(); powerInfo(); soon(); } });
  $('#reverse').addEventListener('change', () => { state.cursor = 0; run(); });
  $('#windAdj').addEventListener('change', e => { cfg.windAdj = e.target.checked; saveCfg(); run(); });
  $('#models').addEventListener('change', () => { cfg.models = [...document.querySelectorAll('#models input:checked')].map(i => i.value); saveCfg(); run(); });
  const shift = h => { const s = startUnix(); if (s == null) return; const d = new Date((s + h * 3600) * 1000);
    $('#date').value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    $('#time').value = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; run(); };
  $('#minus').addEventListener('click', () => shift(-1));
  $('#plus').addEventListener('click', () => shift(1));
  $('#refresh').addEventListener('click', () => run(true));
  $('#mode').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; cfg.mode = b.dataset.m; saveCfg();
    document.querySelectorAll('#mode button').forEach(x => x.setAttribute('aria-pressed', x === b)); if (state.result) render.map(); });
  $('#del').addEventListener('click', () => {
    const r = activeRoute(); if (!r) return;
    const b = $('#del');
    if (b.dataset.armed) { routes = routes.filter(x => x.id !== r.id); store.set('routes', routes); delete b.dataset.armed; b.textContent = 'Delete this route'; state.result = null; fillRoutes(); run(); status('Route deleted.'); }
    else { b.dataset.armed = 1; b.textContent = `Tap again to delete “${r.name}”`; setTimeout(() => { delete b.dataset.armed; b.textContent = 'Delete this route'; }, 4000); }
  });
  // chart scrubbing
  const box = $('#chart');
  const scrub = e => {
    if (!state.result || !state.X) return;
    const rect = box.getBoundingClientRect(), W = rect.width, x = e.clientX - rect.left;
    const f = Math.max(0, Math.min(1, (x - 38) / (W - 48)));
    state.cursor = Math.round(f * (state.result.rows.length - 1)); render.cursor();
  };
  box.addEventListener('pointerdown', e => { scrub(e); box.setPointerCapture(e.pointerId); });
  box.addEventListener('pointermove', e => { if (e.buttons || e.pointerType === 'mouse') scrub(e); });
  $('#rows').addEventListener('click', e => { const tr = e.target.closest('tr'); if (!tr) return; state.cursor = +tr.dataset.i; render.cursor(); });
  let rw; addEventListener('resize', () => { clearTimeout(rw); rw = setTimeout(() => { if (state.result) { render.chart(); render.cursor(); } }, 150); });
  // drag & drop on desktop
  addEventListener('dragover', e => e.preventDefault());
  addEventListener('drop', e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) importFile(f); });
  addEventListener('online', () => run());
}

/* ---------- GPX shared from other apps (Android share sheet) ---------- */
async function takeShared() {
  if (!new URLSearchParams(location.search).has('shared') || !('caches' in window)) return false;
  history.replaceState(null, '', location.pathname);
  try {
    const c = await caches.open('rc-share'), res = await c.match('shared-gpx');
    if (!res) { status('No shared file received.', true); return false; }
    const name = decodeURIComponent(res.headers.get('x-name') || 'Shared%20route.gpx'), blob = await res.blob();
    await c.delete('shared-gpx');
    await importFile(new File([blob], name));
    return true;
  } catch (e) { status('Could not read shared file: ' + e.message, true); return false; }
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
initInputs(); bind(); bindStops(); bindPower(); fillRoutes();
takeShared().then(done => { if (!done) run(); });
}
