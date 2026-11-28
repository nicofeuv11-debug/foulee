import * as store from './store.js';
import { date, duration, km, pace, time } from './format.js';
import { ascent, haversine, kmSplits, pathLength } from './geo.js';
import { movingTime, parseGpx, toGpx } from './gpx.js';
import { defaultPrefs, generateAtoB, generateLoops, orsPost, profileFor, reachableZone } from './ors.js';

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v != null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k);
  return e;
};
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const ALT = ['--accent', '--plan', '--trail'];

// ---------------------------------------------------------------- Dialogue
function ask(title, text, buttons) {
  const dlg = $('dlg');
  $('dlg-title').textContent = title;
  $('dlg-text').textContent = text || '';
  const box = $('dlg-btns');
  box.replaceChildren(
    ...buttons.map((b) =>
      el('button', { class: 'btn ' + (b.cls || ''), value: b.value }, b.label),
    ),
  );
  return new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue || null);
    dlg.returnValue = '';
    dlg.showModal();
  });
}
const info = (title, text) => ask(title, text, [{ label: 'OK', value: 'ok', cls: 'primary' }]);

// ---------------------------------------------------------------- Cartes
// Fond de carte OpenStreetMap (gratuit, sans clé). En mode sombre, il est assombri en CSS.
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const maps = [];
function makeMap(id) {
  const m = L.map(id, { zoomControl: false, attributionControl: true }).setView([48.8566, 2.3522], 13);
  m.attributionControl.setPrefix(false);
  const layer = L.tileLayer(TILE_URL, {
    maxZoom: 19,
    attribution: '© OpenStreetMap',
  }).addTo(m);
  maps.push({ m, layer });
  return m;
}
const ll = (pts) => pts.map((p) => [p.lat, p.lon]);
const pinIcon = (cls) => L.divIcon({ className: '', html: `<div class="${cls}"></div>`, iconSize: [22, 22], iconAnchor: [11, 11] });

// ---------------------------------------------------------------- Navigation
const TITLES = { parcours: 'Parcours', courir: 'Courir', historique: 'Historique', reglages: 'Réglages', sortie: 'Sortie' };
let currentActivityId = null;

function route() {
  let v = (location.hash || '#parcours').slice(1);
  if (v.startsWith('sortie-')) {
    currentActivityId = Number(v.slice(7));
    v = 'sortie';
  }
  if (!TITLES[v]) v = 'parcours';
  for (const s of document.querySelectorAll('.view')) s.hidden = s.id !== 'view-' + v;
  for (const a of document.querySelectorAll('.tabbar a'))
    a.classList.toggle('on', a.dataset.tab === v || (v === 'sortie' && a.dataset.tab === 'historique'));
  $('title').textContent = TITLES[v];
  $('back').hidden = v !== 'sortie';
  window.scrollTo(0, 0);
  if (v === 'historique') renderHistory();
  if (v === 'sortie') renderDetail(currentActivityId);
  if (v === 'parcours') renderSaved();
  // Leaflet doit recalculer sa taille quand sa vue réapparaît
  setTimeout(() => {
    maps.forEach(({ m }) => m.invalidateSize());
    if (v === 'courir') renderPlanned();
  }, 50);
}
addEventListener('hashchange', route);
$('back').onclick = () => (location.hash = '#historique');

// ---------------------------------------------------------------- Parcours partagé (prévu)
let planned = null; // { name, points, distance, ascent }
function setPlanned(p) {
  planned = p;
  renderPlanned();
}

// ================================================================= PARCOURS
const planMap = makeMap('plan-map');
let start = null;
let end = null;
let startMarker = null;
let endMarker = null;
let tapTarget = 'start'; // ce que place un toucher sur la carte : 'start' ou 'end'
let candidates = [];
let candKind = 'loop'; // 'loop' ou 'atob' : type des itinéraires affichés
let selected = 0;
let candLayers = [];
let prefs = { ...defaultPrefs };

function marker(existing, p, cls, onMove) {
  if (existing) return existing.setLatLng([p.lat, p.lon]);
  const m = L.marker([p.lat, p.lon], { icon: pinIcon(cls), draggable: true }).addTo(planMap);
  m.on('dragend', () => {
    const c = m.getLatLng();
    onMove({ lat: c.lat, lon: c.lng });
  });
  return m;
}

function setStart(p, recenter, label = 'Point sur la carte') {
  start = p;
  startMarker = marker(startMarker, p, 'start-pin', (q) => setStart(q, false));
  $('from-q').value = label;
  $('from-results').hidden = true;
  if (recenter) planMap.setView([p.lat, p.lon], 14);
  // Une fois le départ posé, le toucher suivant place l'arrivée
  if (!prefs.loop && !end) setTapTarget('end');
  scheduleZone();
}

function setEnd(p, recenter, label = 'Point sur la carte') {
  end = p;
  endMarker = marker(endMarker, p, 'end-pin', (q) => setEnd(q, false));
  if (prefs.loop) endMarker.remove();
  $('to-q').value = label;
  $('to-clear').hidden = false;
  $('to-results').hidden = true;
  renderZoneLegend(!zoneRings);
  if (recenter) {
    const bounds = L.latLngBounds([[p.lat, p.lon]]);
    if (start) bounds.extend([start.lat, start.lon]);
    if (zoneLayer) bounds.extend(zoneLayer.getBounds());
    planMap.fitBounds(bounds, { padding: [24, 24], maxZoom: 15 });
  }
}

function clearEnd() {
  end = null;
  endMarker?.remove();
  endMarker = null;
  $('to-q').value = '';
  $('to-clear').hidden = true;
  setTapTarget('end');
  renderZoneLegend(!zoneRings);
}
$('to-clear').onclick = clearEnd;

function setTapTarget(t) {
  tapTarget = prefs.loop ? 'start' : t;
  const opts = prefs.loop ? [['start', 'Départ']] : [['start', 'Départ'], ['end', 'Arrivée']];
  $('tap-chips').replaceChildren(
    ...opts.map(([v, label]) =>
      el('button', { type: 'button', class: 'chip', 'aria-pressed': String(tapTarget === v), onclick: () => setTapTarget(v) }, label),
    ),
  );
}

planMap.on('click', (e) => {
  const p = { lat: e.latlng.lat, lon: e.latlng.lng };
  if (tapTarget === 'end' && !prefs.loop) setEnd(p, false);
  else setStart(p, false);
});

function applyLoopMode() {
  $('loop-toggle').checked = prefs.loop;
  $('to-block').hidden = prefs.loop;
  if (endMarker) prefs.loop ? endMarker.remove() : endMarker.addTo(planMap);
  setTapTarget(prefs.loop || end || !start ? 'start' : 'end');
}
$('loop-toggle').addEventListener('change', (e) => {
  prefs.loop = e.target.checked;
  savePrefs();
  applyLoopMode();
});

function locate(recenter = true) {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const p = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        setStart(p, recenter, 'Ma position');
        resolve(p);
      },
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  });
}
$('locate').onclick = () => locate(true);
$('from-me').onclick = () => locate(true);

// --- Zone atteignable : jusqu'où on peut aller avec la distance choisie (par les rues et chemins)
let zoneLayer = null;
let zoneRings = null; // contours [[lat, lon]] de la zone, null si approximative
let zoneSig = '';
let zoneTimer = null;
const zoneMeters = () => (prefs.distanceKm * 1000) / (prefs.loop ? 2 : 1);
const fmtKm = (n) => String(n).replace('.', ',');

function scheduleZone() {
  clearTimeout(zoneTimer);
  zoneTimer = setTimeout(updateZone, 500);
}

function insideRings(p, rings) {
  // Test « point dans polygone » (lancer de rayon) sur chaque contour
  return rings.some((ring) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [yi, xi] = ring[i];
      const [yj, xj] = ring[j];
      if (yi > p.lat !== yj > p.lat && p.lon < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  });
}

function renderZoneLegend(approx) {
  const box = $('zone-legend');
  if (!zoneLayer) {
    box.hidden = true;
    return;
  }
  const d = fmtKm(prefs.distanceKm);
  const text = prefs.loop
    ? `Zone verte : jusqu'où aller avant de faire demi-tour, pour une boucle de ${d} km.`
    : `Zone verte : jusqu'où tu peux aller en ${d} km de course.`;
  const parts = [text + (approx ? ' (estimation)' : '')];
  if (!prefs.loop && end) {
    const out = zoneRings ? !insideRings(end, zoneRings) : haversine(start, end) > zoneMeters() / 1.3;
    if (out) parts.push(' ', el('span', { class: 'warn' }, `Ton arrivée est hors de la zone : l'itinéraire fera plus de ${d} km.`));
  }
  box.replaceChildren(el('span', {}, ...parts));
  box.hidden = false;
}

async function updateZone() {
  if (!start) return;
  const meters = zoneMeters();
  const sig = [start.lat.toFixed(4), start.lon.toFixed(4), meters, profileFor(prefs)].join('|');
  if (sig === zoneSig) return renderZoneLegend(!zoneRings);
  zoneSig = sig;
  const key = await store.getSetting('orsKey', '');
  let rings = null;
  if (key) {
    try {
      rings = await reachableZone(key, start, meters, prefs);
    } catch (e) {
      console.warn('Zone atteignable', e);
    }
  }
  if (sig !== zoneSig) return; // le départ ou la distance ont changé entre-temps
  zoneLayer?.remove();
  const style = { color: css('--trail'), weight: 2, dashArray: '6 6', fillColor: css('--trail'), fillOpacity: 0.1, interactive: false };
  if (rings?.length) {
    zoneRings = rings;
    zoneLayer = L.polygon(rings, style).addTo(planMap);
  } else {
    // Sans clé ou sans réponse : cercle estimé (les chemins font en moyenne 30 % de plus qu'à vol d'oiseau)
    zoneRings = null;
    zoneSig = ''; // on retentera au prochain changement
    zoneLayer = L.circle([start.lat, start.lon], { ...style, radius: meters / 1.3 }).addTo(planMap);
  }
  zoneLayer.bringToBack();
  // Recadrage sur la zone (et l'arrivée) pour en voir les limites, sauf si un itinéraire est affiché
  if (!candLayers.length) {
    const bounds = zoneLayer.getBounds();
    if (end && !prefs.loop) bounds.extend([end.lat, end.lon]);
    planMap.fitBounds(bounds, { padding: [12, 12] });
  }
  renderZoneLegend(!rings?.length);
}

// --- Recherche d'adresse (Nominatim / OpenStreetMap, sans clé). Lancée sur « Rechercher », pas à chaque lettre.
async function searchPlace(q) {
  const b = planMap.getBounds();
  const params = new URLSearchParams({
    format: 'jsonv2',
    q,
    limit: '5',
    'accept-language': 'fr',
    viewbox: [b.getWest(), b.getNorth(), b.getEast(), b.getSouth()].join(','),
  });
  const res = await fetch(`https://nominatim.openstreetmap.org/search?${params}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function bindSearch(inputId, listId, onPick) {
  const input = $(inputId);
  const list = $(listId);
  input.addEventListener('focus', () => input.select());
  input.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // sinon le formulaire lancerait la création d'itinéraire
    const q = input.value.trim();
    if (q.length < 3) return;
    list.hidden = false;
    list.replaceChildren(el('li', { class: 'empty' }, 'Recherche…'));
    try {
      const results = await searchPlace(q);
      list.replaceChildren(
        ...(results.length
          ? results.map((r) => {
              const [main, ...rest] = r.display_name.split(', ');
              return el('li', {}, el('button', {
                type: 'button',
                onclick: () => {
                  list.hidden = true;
                  input.blur();
                  onPick({ lat: parseFloat(r.lat), lon: parseFloat(r.lon) }, main);
                },
              }, main, el('small', {}, rest.slice(0, 3).join(', '))));
            })
          : [el('li', { class: 'empty' }, 'Aucun résultat. Essaie avec la ville, ou touche la carte.')]),
      );
    } catch {
      list.replaceChildren(el('li', { class: 'empty' }, 'Recherche impossible pour le moment. Touche la carte à la place.'));
    }
  });
}
bindSearch('from-q', 'from-results', (p, label) => setStart(p, true, label));
bindSearch('to-q', 'to-results', (p, label) => setEnd(p, true, label));

// --- Formulaire de préférences
function chips(container, options, getValue, onPick) {
  const box = $(container);
  const draw = () =>
    box.replaceChildren(
      ...options.map(([value, label]) =>
        el('button', {
          type: 'button',
          class: 'chip',
          'aria-pressed': String(getValue() === value),
          onclick: () => {
            onPick(value);
            draw();
            savePrefs();
          },
        }, label),
      ),
    );
  draw();
  return draw;
}
function steps(container, key) {
  const box = $(container);
  const draw = () =>
    box.replaceChildren(
      ...[0, 0.25, 0.5, 0.75, 1].map((v) =>
        el('button', {
          type: 'button',
          class: v <= prefs[key] ? 'on' : '',
          'aria-label': `${Math.round(v * 100)} %`,
          onclick: () => {
            prefs[key] = v;
            draw();
            savePrefs();
          },
        }),
      ),
    );
  draw();
  return draw;
}
const savePrefs = () => {
  store.setSetting('prefs', prefs).catch(() => {});
  scheduleZone();
};
const redraws = [];
function buildPrefs() {
  redraws.length = 0;
  redraws.push(
    chips('dist-chips', [3, 5, 8, 10, 12, 15, 21].map((d) => [d, `${d} km`]), () => prefs.distanceKm, (v) => {
      prefs.distanceKm = v;
      $('dist-custom').value = '';
    }),
    chips('surface-chips', [['ville', 'Bitume'], ['mixte', 'Mixte'], ['chemins', 'Chemins']], () => prefs.surface, (v) => (prefs.surface = v)),
    chips('hills-chips', [['plat', 'Plat'], ['peu importe', 'Peu importe'], ['vallonne', 'Vallonné']], () => prefs.hills, (v) => (prefs.hills = v)),
    chips('steps-chips', [[false, 'Autorisés'], [true, 'À éviter']], () => prefs.avoidSteps, (v) => (prefs.avoidSteps = v)),
    steps('green-steps', 'green'),
    steps('quiet-steps', 'quiet'),
  );
  if (![3, 5, 8, 10, 12, 15, 21].includes(prefs.distanceKm)) $('dist-custom').value = prefs.distanceKm;
}
$('dist-custom').addEventListener('input', (e) => {
  const n = parseFloat(String(e.target.value).replace(',', '.'));
  if (n >= 1 && n <= 60) {
    prefs.distanceKm = n;
    redraws[0]();
    savePrefs();
  }
});

// --- Génération
$('prefs').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('gen-error');
  err.hidden = true;
  const key = await store.getSetting('orsKey', '');
  if (!key) {
    const r = await ask('Clé manquante', "Ajoute ta clé OpenRouteService (gratuite) dans Réglages pour créer des itinéraires.", [
      { label: 'Aller aux réglages', value: 'go', cls: 'primary' },
      { label: 'Plus tard', value: 'no' },
    ]);
    if (r === 'go') location.hash = '#reglages';
    return;
  }
  if (!start && !(await locate(true))) {
    err.textContent = 'Position introuvable : cherche une adresse de départ ou touche la carte.';
    err.hidden = false;
    return;
  }
  if (!prefs.loop && !end) {
    err.textContent = 'Choisis une arrivée : cherche une adresse, ou touche la carte avec « Arrivée » sélectionné. Pour revenir au départ, active « Boucle ».';
    err.hidden = false;
    setTapTarget('end');
    return;
  }
  const btn = $('generate');
  btn.disabled = true;
  btn.textContent = 'Calcul des itinéraires…';
  try {
    let note = null;
    if (prefs.loop) {
      candidates = await generateLoops(key, start, prefs, 3);
      candKind = 'loop';
    } else {
      const r = await generateAtoB(key, start, end, prefs, 3);
      candidates = r.routes;
      candKind = 'atob';
      if (r.tooLong)
        note = `Le trajet le plus court entre ces deux points fait déjà ${km(r.direct.distance, 1)} km, plus que les ${String(prefs.distanceKm).replace('.', ',')} km voulus.`;
    }
    $('result-note').textContent = note ?? '';
    $('result-note').hidden = !note;
    selected = 0;
    drawCandidates(true);
  } catch (ex) {
    err.textContent = ex?.message || String(ex);
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = candidates.length ? 'Proposer d’autres itinéraires' : 'Créer l’itinéraire';
  }
});

function drawCandidates(fit) {
  candLayers.forEach((l) => l.remove());
  candLayers = [];
  const order = candidates.map((_, i) => i).filter((i) => i !== selected).concat(selected);
  for (const i of order) {
    const on = i === selected;
    const line = L.polyline(ll(candidates[i].points), {
      color: css(ALT[i % 3]),
      weight: on ? 6 : 4,
      opacity: on ? 1 : 0.4,
    }).addTo(planMap);
    line.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      selected = i;
      drawCandidates(false);
    });
    candLayers.push(line);
  }
  if (fit && candidates.length) planMap.fitBounds(L.latLngBounds(candidates.flatMap((c) => ll(c.points))), { padding: [24, 24] });

  const c = candidates[selected];
  $('result').hidden = !c;
  if (!c) return;
  $('alts').replaceChildren(
    ...(candidates.length > 1
      ? candidates.map((x, i) =>
          el('button', {
            type: 'button',
            class: 'chip alt',
            'aria-pressed': String(i === selected),
            onclick: () => {
              selected = i;
              drawCandidates(false);
            },
          }, el('i', { style: `background:${css(ALT[i % 3])}` }), `${km(x.distance, 1)} km · ${Math.round(x.ascent)} m D+`),
        )
      : []),
  );
  $('result-info').replaceChildren(
    el('b', {}, `${km(c.distance, 2)} km`), ` · ${Math.round(c.ascent)} m de dénivelé positif`,
  );
}

const loopName = (c) => `${candKind === 'loop' ? 'Boucle' : 'Itinéraire'} ${km(c.distance, 1)} km`;
$('run-this').onclick = () => {
  const c = candidates[selected];
  setPlanned({ name: loopName(c), points: c.points, distance: c.distance, ascent: c.ascent });
  location.hash = '#courir';
};
$('keep-this').onclick = async () => {
  const c = candidates[selected];
  const name = `${loopName(c)} · ${new Date().toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })}`;
  await store.put('routes', { name, created_at: Date.now(), distance: c.distance, ascent: c.ascent, points: c.points });
  $('keep-this').textContent = 'Gardé ✓';
  setTimeout(() => ($('keep-this').textContent = 'Garder'), 1800);
  renderSaved();
};
$('gpx-this').onclick = () => shareGpx(loopName(candidates[selected]), candidates[selected].points);

async function renderSaved() {
  const routes = (await store.all('routes').catch(() => [])).sort((a, b) => b.created_at - a.created_at);
  $('saved-card').hidden = routes.length === 0;
  $('saved').replaceChildren(
    ...routes.map((r) =>
      el('li', {},
        el('button', {
          class: 'main',
          onclick: () => {
            candidates = [{ points: r.points, distance: r.distance, ascent: r.ascent }];
            candKind = r.name.startsWith('Boucle') ? 'loop' : 'atob';
            $('result-note').hidden = true;
            selected = 0;
            drawCandidates(true);
            window.scrollTo({ top: 0, behavior: 'smooth' });
          },
        }, el('b', {}, r.name), el('span', { class: 'sub' }, `${km(r.distance, 1)} km · ${Math.round(r.ascent)} m D+`)),
        el('button', {
          class: 'go',
          onclick: () => {
            setPlanned({ name: r.name, points: r.points, distance: r.distance, ascent: r.ascent });
            location.hash = '#courir';
          },
        }, 'Courir'),
        el('button', {
          class: 'x',
          'aria-label': 'Supprimer',
          onclick: async () => {
            if ((await ask('Supprimer ce parcours ?', r.name, [
              { label: 'Supprimer', value: 'del', cls: 'stop' }, { label: 'Annuler', value: 'no' },
            ])) === 'del') {
              await store.del('routes', r.id);
              renderSaved();
            }
          },
        }, '✕'),
      ),
    ),
  );
}

// ================================================================= COURIR
const runMap = makeMap('run-map');
const MAX_ACCURACY = 25; // m : points GPS moins précis ignorés
const MAX_SPEED = 10; // m/s : sauts irréalistes ignorés

const run = {
  status: 'idle', // idle | running | paused
  points: [],
  last: null,
  dist: 0,
  startTime: 0,
  elapsedBefore: 0,
  resumedAt: 0,
};
let watchId = null;
let wakeLock = null;
let trackLine = L.polyline([], { color: css('--accent'), weight: 6 }).addTo(runMap);
let plannedLine = null;
let meMarker = null;
let lastFixAt = 0;
let lastAccuracy = null;

const elapsed = () => run.elapsedBefore + (run.status === 'running' ? (Date.now() - run.resumedAt) / 1000 : 0);

function renderPlanned() {
  plannedLine?.remove();
  plannedLine = null;
  const box = $('planned-info');
  if (!planned) {
    box.hidden = true;
    return;
  }
  plannedLine = L.polyline(ll(planned.points), { color: css('--plan'), weight: 6, opacity: 0.55 }).addTo(runMap);
  trackLine.bringToFront();
  if (run.status === 'idle') runMap.fitBounds(plannedLine.getBounds(), { padding: [20, 20] });
  box.hidden = false;
  if (run.status === 'idle') {
    box.replaceChildren(
      `${planned.name} · ${km(planned.distance, 1)} km `,
      el('button', { onclick: () => setPlanned(null) }, 'retirer'),
    );
  } else {
    box.textContent = `Reste environ ${km(Math.max(0, planned.distance - run.dist), 1)} km sur ${km(planned.distance, 1)} km`;
  }
}

function currentPace() {
  const pts = run.points;
  const now = pts[pts.length - 1]?.t;
  if (!now || Date.now() - now > 15000) return '–:––';
  let d = 0;
  let i = pts.length - 1;
  while (i > 0 && now - pts[i - 1].t <= 30000) {
    d += haversine(pts[i - 1], pts[i]);
    i--;
  }
  return pace((now - pts[i].t) / 1000, d);
}

function renderRun() {
  const t = elapsed();
  $('r-dist').textContent = km(run.dist);
  $('r-time').textContent = duration(t);
  $('r-avg').textContent = pace(t, run.dist);
  $('r-cur').textContent = run.status === 'running' ? currentPace() : '–:––';
  const g = $('gps-status');
  if (watchId == null) {
    g.textContent = 'GPS inactif';
    g.className = 'gps';
  } else if (!lastFixAt || Date.now() - lastFixAt > 10000) {
    g.textContent = 'Recherche du signal GPS…';
    g.className = 'gps bad';
  } else {
    const a = Math.round(lastAccuracy ?? 0);
    g.textContent = `GPS ${a <= MAX_ACCURACY ? 'OK' : 'imprécis'} · ±${a} m`;
    g.className = 'gps ' + (a <= MAX_ACCURACY ? 'good' : 'bad');
  }
  if (planned && run.status !== 'idle') {
    $('planned-info').textContent = `Reste environ ${km(Math.max(0, planned.distance - run.dist), 1)} km sur ${km(planned.distance, 1)} km`;
  }
}
setInterval(() => {
  if (!$('view-courir').hidden) renderRun();
}, 1000);

function renderRunActions() {
  const box = $('run-actions');
  const b = (label, cls, fn) => el('button', { class: 'btn grow ' + cls, onclick: fn }, label);
  if (run.status === 'idle') box.replaceChildren(b('Démarrer', 'primary big-go', startRun));
  else if (run.status === 'running') box.replaceChildren(b('Pause', '', pauseRun), b('Terminer', 'stop', finishRun));
  else box.replaceChildren(b('Reprendre', 'primary', resumeRun), b('Terminer', 'stop', finishRun));
  $('run-hint').hidden = run.status === 'idle' && !!planned;
}

function onPosition(pos) {
  const p = { lat: pos.coords.latitude, lon: pos.coords.longitude, ele: pos.coords.altitude ?? undefined, t: pos.timestamp };
  lastFixAt = Date.now();
  lastAccuracy = pos.coords.accuracy;
  if (!meMarker) meMarker = L.marker([p.lat, p.lon], { icon: pinIcon('me-dot'), interactive: false }).addTo(runMap);
  else meMarker.setLatLng([p.lat, p.lon]);
  if (run.status !== 'running') return;
  if ((pos.coords.accuracy ?? 999) > MAX_ACCURACY) return;
  const prev = run.last;
  if (prev) {
    const d = haversine(prev, p);
    const dt = (p.t - prev.t) / 1000;
    if (dt <= 0 || d / dt > MAX_SPEED) return;
    if (d < 2) return;
    run.dist += d;
  }
  run.last = p;
  run.points.push(p);
  trackLine.addLatLng([p.lat, p.lon]);
  runMap.panTo([p.lat, p.lon], { animate: true });
}

function startGps() {
  if (watchId != null || !navigator.geolocation) return;
  watchId = navigator.geolocation.watchPosition(onPosition, (e) => {
    if (e.code === 1) info('Localisation refusée', "Autorise la localisation pour Foulée : Réglages de l'iPhone > Confidentialité > Service de localisation > Safari.");
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}
function stopGps() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}

async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  // Le verrouillage d'écran est perdu quand l'appli passe en arrière-plan : on le redemande.
  if (document.visibilityState === 'visible' && run.status !== 'idle') keepAwake(true);
  if (document.visibilityState === 'hidden') saveCurrent();
});

// Sauvegarde régulière de la sortie en cours : si Safari ferme la page, rien n'est perdu.
async function saveCurrent() {
  if (run.status === 'idle') return;
  await store.setSetting('currentRun', {
    points: run.points,
    dist: run.dist,
    startTime: run.startTime,
    elapsed: elapsed(),
    planned,
  }).catch(() => {});
}
setInterval(saveCurrent, 10000);

function resetRun() {
  Object.assign(run, { status: 'idle', points: [], last: null, dist: 0, startTime: 0, elapsedBefore: 0, resumedAt: 0 });
  trackLine.setLatLngs([]);
}

function startRun() {
  resetRun();
  run.startTime = Date.now();
  run.resumedAt = Date.now();
  run.status = 'running';
  startGps();
  keepAwake(true);
  renderRunActions();
  renderPlanned();
  renderRun();
}
function pauseRun() {
  run.elapsedBefore = elapsed();
  run.status = 'paused';
  renderRunActions();
  renderRun();
  saveCurrent();
}
function resumeRun() {
  run.resumedAt = Date.now();
  run.last = null; // pas de distance comptée pendant la pause
  run.status = 'running';
  startGps();
  keepAwake(true);
  renderRunActions();
}

function runName(ms) {
  const h = new Date(ms).getHours();
  return 'Course ' + (h < 11 ? 'du matin' : h < 14 ? 'du midi' : h < 18 ? "de l'après-midi" : 'du soir');
}

async function finishRun() {
  const wasRunning = run.status === 'running';
  if (wasRunning) pauseRun();
  const r = await ask('Terminer la sortie ?', `${km(run.dist)} km en ${duration(run.elapsedBefore)}`, [
    { label: 'Enregistrer', value: 'save', cls: 'primary' },
    { label: 'Continuer', value: 'cont' },
    { label: 'Effacer la sortie', value: 'drop', cls: 'danger-text' },
  ]);
  if (r === 'save') return saveRun();
  if (r === 'drop') {
    if ((await ask('Effacer définitivement ?', 'La sortie ne sera pas enregistrée.', [
      { label: 'Effacer', value: 'del', cls: 'stop' }, { label: 'Annuler', value: 'no' },
    ])) === 'del') return endRun();
  }
  if (wasRunning) resumeRun();
}

async function endRun() {
  stopGps();
  keepAwake(false);
  resetRun();
  await store.delSetting('currentRun').catch(() => {});
  renderRunActions();
  renderPlanned();
  renderRun();
}

async function saveRun() {
  if (run.points.length < 2 || run.dist < 50) {
    await info('Sortie trop courte', "Moins de 50 m enregistrés, rien n'a été sauvegardé.");
    return endRun();
  }
  const id = await store.put('activities', {
    name: runName(run.startTime),
    start_time: run.startTime,
    duration: run.elapsedBefore,
    distance: run.dist,
    ascent: ascent(run.points, 5),
    points: run.points,
    source: 'gps',
  });
  planned = null;
  await endRun();
  location.hash = '#sortie-' + id;
}

// Récupération d'une sortie interrompue
async function checkRecovered() {
  const cur = await store.getSetting('currentRun', null);
  if (!cur) return;
  $('recovered').hidden = false;
  const load = () => {
    resetRun();
    run.points = cur.points || [];
    run.dist = cur.dist || 0;
    run.startTime = cur.startTime;
    run.elapsedBefore = cur.elapsed || 0;
    run.status = 'paused';
    trackLine.setLatLngs(ll(run.points));
    if (cur.planned) planned = cur.planned;
    $('recovered').hidden = true;
  };
  $('rec-resume').onclick = () => {
    load();
    resumeRun();
    renderPlanned();
  };
  $('rec-save').onclick = () => {
    load();
    saveRun();
  };
  $('rec-drop').onclick = async () => {
    $('recovered').hidden = true;
    await store.delSetting('currentRun');
  };
}

// ================================================================= HISTORIQUE
function weekStart(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function computeStats(acts) {
  const now = Date.now();
  const thisWeek = weekStart(now);
  const weeks = Array.from({ length: 8 }, (_, i) => {
    const d = new Date(thisWeek);
    d.setDate(d.getDate() - (7 - i) * 7);
    return { start: d.getTime(), dist: 0 };
  });
  const n = new Date();
  const monthStart = new Date(n.getFullYear(), n.getMonth(), 1).getTime();
  const week = { dist: 0, time: 0, count: 0 };
  let month = 0, total = 0, longest, fastest, climb;
  for (const a of acts) {
    total += a.distance;
    if (a.start_time >= thisWeek) {
      week.dist += a.distance;
      week.time += a.duration;
      week.count++;
    }
    if (a.start_time >= monthStart) month += a.distance;
    for (let i = weeks.length - 1; i >= 0; i--) {
      if (a.start_time >= weeks[i].start) {
        weeks[i].dist += a.distance;
        break;
      }
    }
    if (!longest || a.distance > longest.distance) longest = a;
    if (!climb || a.ascent > climb.ascent) climb = a;
    if (a.distance >= 5000 && a.duration > 0 && (!fastest || a.duration / a.distance < fastest.duration / fastest.distance)) fastest = a;
  }
  return { week, month, total, weeks, longest, fastest, climb };
}

async function renderHistory() {
  const acts = (await store.all('activities').catch(() => [])).sort((a, b) => b.start_time - a.start_time);
  const s = computeStats(acts);
  $('w-km').textContent = km(s.week.dist, 1);
  $('w-count').textContent = s.week.count;
  $('w-time').textContent = duration(s.week.time);
  $('m-km').textContent = km(s.month, 0);
  $('t-km').textContent = km(s.total, 0);
  $('t-count').textContent = acts.length;

  const max = Math.max(5000, ...s.weeks.map((w) => w.dist));
  $('weeks').replaceChildren(
    ...s.weeks.map((w, i) =>
      el('div', { class: 'week' + (i === 7 ? ' now' : '') },
        el('span', { class: 'v' }, w.dist > 0 ? km(w.dist, 0) : ''),
        el('div', { class: 'bar' + (w.dist > 0 ? '' : ' zero'), style: `height:${Math.max(2, (w.dist / max) * 90)}px` }),
        el('span', { class: 'd' }, new Date(w.start).toLocaleDateString('fr-FR', { day: 'numeric', month: 'numeric' })),
      ),
    ),
  );

  const rec = [];
  if (s.longest) rec.push(el('li', {}, 'Plus longue sortie : ', el('b', {}, `${km(s.longest.distance)} km`), ` (${date(s.longest.start_time)})`));
  if (s.fastest) rec.push(el('li', {}, 'Meilleure allure sur 5 km ou plus : ', el('b', {}, `${pace(s.fastest.duration, s.fastest.distance)} /km`)));
  if (s.climb && s.climb.ascent > 0) rec.push(el('li', {}, 'Plus gros dénivelé : ', el('b', {}, `${Math.round(s.climb.ascent)} m D+`)));
  $('records').replaceChildren(...rec);

  $('activities').replaceChildren(
    ...(acts.length
      ? acts.map((a) =>
          el('li', {},
            el('button', { class: 'main', onclick: () => (location.hash = '#sortie-' + a.id) },
              el('b', {}, a.name),
              el('span', { class: 'sub' }, `${date(a.start_time)} · ${km(a.distance)} km · ${duration(a.duration)} · ${pace(a.duration, a.distance)} /km`),
            ),
          ),
        )
      : [el('li', { class: 'empty' }, "Aucune sortie pour l'instant. Lance-toi depuis l'onglet Courir, ou importe tes anciennes traces GPX.")]),
  );
}

$('gpx-input').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  let n = 0;
  for (const f of files) {
    try {
      const { name, points } = parseGpx(await f.text());
      if (points.length < 2) continue;
      await store.put('activities', {
        name: name || f.name.replace(/\.gpx$/i, ''),
        start_time: points.find((p) => p.t != null)?.t ?? Date.now(),
        duration: movingTime(points),
        distance: pathLength(points),
        ascent: ascent(points),
        points,
        source: 'gpx',
      });
      n++;
    } catch (ex) {
      console.warn('Import GPX', f.name, ex);
    }
  }
  e.target.value = '';
  await info('Import', n ? `${n} sortie${n > 1 ? 's' : ''} importée${n > 1 ? 's' : ''}.` : 'Aucune trace GPX valide trouvée.');
  renderHistory();
});

// ================================================================= DÉTAIL
const detailMap = makeMap('detail-map');
let detailLayers = [];

async function renderDetail(id) {
  const a = await store.get('activities', id).catch(() => null);
  detailLayers.forEach((l) => l.remove());
  detailLayers = [];
  if (!a) {
    $('d-when').textContent = 'Sortie introuvable.';
    return;
  }
  $('title').textContent = a.name;
  $('d-when').textContent = `${date(a.start_time)} à ${time(a.start_time)} · ${a.source === 'gpx' ? 'importée (GPX)' : 'enregistrée avec Foulée'}`;
  $('d-km').textContent = km(a.distance);
  $('d-time').textContent = duration(a.duration);
  $('d-pace').textContent = pace(a.duration, a.distance);
  $('d-asc').textContent = Math.round(a.ascent);

  const line = L.polyline(ll(a.points), { color: css('--accent'), weight: 5 }).addTo(detailMap);
  const first = a.points[0];
  detailLayers.push(line, L.marker([first.lat, first.lon], { icon: pinIcon('start-pin'), interactive: false }).addTo(detailMap));
  setTimeout(() => {
    detailMap.invalidateSize();
    detailMap.fitBounds(line.getBounds(), { padding: [20, 20] });
  }, 60);

  const splits = kmSplits(a.points);
  $('splits-card').hidden = splits.length === 0;
  if (splits.length) {
    const fast = Math.min(...splits);
    const slow = Math.max(...splits);
    $('splits').replaceChildren(
      ...splits.map((s, i) => {
        const w = slow > fast ? 0.35 + (0.65 * (slow - s)) / (slow - fast) : 1;
        return el('li', { class: s === fast ? 'best' : '' },
          el('span', { class: 'k' }, `km ${i + 1}`),
          el('div', { class: 'track' }, el('div', { class: 'fill', style: `width:${w * 100}%` })),
          el('span', { class: 't' }, duration(s)),
        );
      }),
    );
  }

  $('d-redo').onclick = () => {
    setPlanned({ name: a.name, points: a.points, distance: a.distance, ascent: a.ascent });
    location.hash = '#courir';
  };
  $('d-gpx').onclick = () => shareGpx(a.name, a.points);
  $('d-del').onclick = async () => {
    if ((await ask('Supprimer cette sortie ?', 'Action définitive.', [
      { label: 'Supprimer', value: 'del', cls: 'stop' }, { label: 'Annuler', value: 'no' },
    ])) === 'del') {
      await store.del('activities', a.id);
      location.hash = '#historique';
    }
  };
}

// ================================================================= PARTAGE DE FICHIERS
async function shareFile(filename, content, type) {
  const file = new File([content], filename, { type });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      return;
    } catch (e) {
      if (e?.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
const safeName = (s) => s.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60) || 'parcours';
const shareGpx = (name, pts) => shareFile(`${safeName(name)}.gpx`, toGpx(name, pts), 'application/gpx+xml');

// ================================================================= RÉGLAGES
$('save-key').onclick = async () => {
  const k = $('ors-key').value.trim();
  await store.setSetting('orsKey', k);
  zoneSig = '';
  scheduleZone();
  const st = $('key-status');
  if (!k) {
    st.textContent = 'Clé effacée.';
    return;
  }
  st.textContent = 'Vérification…';
  try {
    const res = await orsPost(k, 'foot-walking', { coordinates: [[2.3522, 48.8566], [2.3532, 48.857]] });
    if (res.ok) st.textContent = 'Clé valide ✓ Tu peux générer des boucles.';
    else {
      const j = await res.json().catch(() => null);
      const msg = j?.error?.message ?? j?.error ?? '';
      st.textContent = `Clé refusée par le service (code ${res.status}${msg ? ' : ' + (typeof msg === 'string' ? msg : JSON.stringify(msg)) : ''}).`;
    }
  } catch (e) {
    st.textContent = `Clé enregistrée, mais le service ne répond pas (${e?.cause?.message || e?.message || 'erreur inconnue'}). Vérifie ta connexion, puis réessaie.`;
  }
};

$('backup').onclick = async () => {
  const data = {
    app: 'foulee',
    version: 1,
    exported_at: new Date().toISOString(),
    routes: await store.all('routes'),
    activities: await store.all('activities'),
    prefs,
  };
  await shareFile(`foulee-sauvegarde-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data), 'application/json');
  $('data-status').textContent = `${data.activities.length} sorties et ${data.routes.length} parcours sauvegardés.`;
};
$('restore').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'foulee') throw new Error('format');
    const r = await ask('Restaurer la sauvegarde ?', `${data.activities.length} sorties et ${data.routes.length} parcours. Les éléments déjà présents avec le même identifiant seront remplacés.`, [
      { label: 'Restaurer', value: 'ok', cls: 'primary' }, { label: 'Annuler', value: 'no' },
    ]);
    if (r !== 'ok') return;
    for (const x of data.routes) await store.put('routes', x);
    for (const x of data.activities) await store.put('activities', x);
    $('data-status').textContent = 'Sauvegarde restaurée ✓';
  } catch {
    $('data-status').textContent = "Ce fichier n'est pas une sauvegarde Foulée.";
  }
});

// ================================================================= DÉMARRAGE
(async function init() {
  prefs = { ...defaultPrefs, ...(await store.getSetting('prefs', {})) };
  buildPrefs();
  applyLoopMode();
  $('ors-key').value = await store.getSetting('orsKey', '');
  store.persist();
  renderRunActions();
  renderRun();
  route();
  checkRecovered();
  locate(true);
  // Le GPS de l'écran Courir s'allume quand on l'ouvre, pour que le signal soit prêt au départ.
  addEventListener('hashchange', () => {
    if (location.hash === '#courir') startGps();
    else if (run.status === 'idle') stopGps();
  });
  if (location.hash === '#courir') startGps();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
