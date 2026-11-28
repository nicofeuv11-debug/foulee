import { ascent as computeAscent, haversine, pathLength } from './geo.js';
export const defaultPrefs = {
    distanceKm: 8,
    surface: 'mixte',
    green: 0.7,
    quiet: 0.7,
    hills: 'peu importe',
    avoidSteps: false,
    loop: false,
};
// Le service a migré vers api.heigit.org ; l'ancienne adresse reste en secours.
const BASES = [
    'https://api.heigit.org/openrouteservice/v2',
    'https://api.openrouteservice.org/v2',
];
let workingBase = null;
/** POST vers le service de directions, en essayant chaque adresse jusqu'à obtenir une réponse. */
export async function orsPost(apiKey, profile, body, service = 'directions') {
    const bases = workingBase ? [workingBase, ...BASES.filter((b) => b !== workingBase)] : BASES;
    let lastErr;
    for (const base of bases) {
        try {
            const path = service === 'directions' ? `directions/${profile}/geojson` : `${service}/${profile}`;
            const res = await fetch(`${base}/${path}`, {
                method: 'POST',
                headers: {
                    Authorization: apiKey,
                    'Content-Type': 'application/json',
                    Accept: 'application/geo+json, application/json',
                },
                body: JSON.stringify(body),
            });
            // Une adresse qui ne connaît pas la route (404) ou refuse la clé de l'autre plateforme : on tente la suivante
            if ((res.status === 404 || res.status === 401 || res.status === 403) && base !== bases[bases.length - 1]) {
                lastErr = new Error(`HTTP ${res.status}`);
                continue;
            }
            workingBase = base;
            return res;
        }
        catch (e) {
            lastErr = e;
        }
    }
    const err = new Error('Le service d’itinéraires ne répond pas (connexion bloquée ou indisponible).');
    err.cause = lastErr;
    throw err;
}
export const profileFor = (prefs) => (prefs.surface === 'chemins' ? 'foot-hiking' : 'foot-walking');

/**
 * Zone atteignable à pied depuis `start` en `meters` mètres par les rues et chemins (isochrone).
 * Renvoie la liste des contours [[lat, lon], ...].
 */
export async function reachableZone(apiKey, start, meters, prefs) {
    const res = await orsPost(apiKey, profileFor(prefs), {
        locations: [[start.lon, start.lat]],
        range: [Math.round(meters)],
        range_type: 'distance',
        smoothing: 25,
    }, 'isochrones');
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(json?.error?.message ?? `HTTP ${res.status}`);
    const g = json?.features?.[0]?.geometry;
    const rings = g?.type === 'MultiPolygon' ? g.coordinates.map((poly) => poly[0]) : g?.coordinates ? [g.coordinates[0]] : [];
    return rings.map((ring) => ring.map(([lon, lat]) => [lat, lon]));
}

/** Appel au service : un itinéraire passant par `points` (et options supplémentaires, ex. round_trip). */
async function route(apiKey, points, prefs, extraOptions = {}) {
    // « foot-hiking » privilégie sentiers et chemins ; « foot-walking » les rues et trottoirs.
    const profile = profileFor(prefs);
    const weightings = {
        green: prefs.surface === 'ville' ? Math.min(prefs.green, 0.4) : prefs.green,
        quiet: prefs.quiet,
    };
    if (profile === 'foot-hiking') {
        weightings.steepness_difficulty = prefs.hills === 'vallonne' ? 3 : prefs.hills === 'plat' ? 0 : 1;
    }
    const body = {
        coordinates: points.map((p) => [p.lon, p.lat]),
        elevation: true,
        instructions: false,
        // Un point de passage calculé peut tomber au milieu d'un champ : on l'accroche au chemin le plus proche (jusqu'à 1 km).
        radiuses: points.map(() => 1000),
        options: {
            ...extraOptions,
            ...(prefs.avoidSteps ? { avoid_features: ['steps'] } : {}),
            profile_params: { weightings },
        },
    };
    const res = await orsPost(apiKey, profile, body);
    const json = await res.json().catch(() => null);
    if (!res.ok) {
        const msg = json?.error?.message ?? json?.error ?? `HTTP ${res.status}`;
        if (res.status === 401 || res.status === 403)
            throw new Error('Clé OpenRouteService invalide.');
        if (res.status === 429)
            throw new Error('Quota OpenRouteService atteint, réessaie dans une minute.');
        if (json?.error?.code === 2010 || json?.error?.code === 2009)
            throw new Error('Aucun chemin praticable à pied trouvé près de ce point. Déplace le départ ou l’arrivée.');
        throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }
    const f = json?.features?.[0];
    const coords = f?.geometry?.coordinates ?? [];
    const pts = coords.map(([lon, lat, ele]) => ({ lat, lon, ele }));
    return {
        points: pts,
        distance: f?.properties?.summary?.distance ?? pathLength(pts),
        ascent: f?.properties?.ascent ?? computeAscent(pts),
    };
}

const roundTrip = async (apiKey, start, lengthM, seed, prefs) => ({
    ...(await route(apiKey, [start], prefs, { round_trip: { length: Math.round(lengthM), points: 5, seed } })),
    seed,
});

function rank(list, target, prefs) {
    const score = (c) => {
        const distErr = Math.abs(c.distance - target) / target; // 0.1 = 10 % d'écart
        const dPlusPerKm = c.ascent / Math.max(0.1, c.distance / 1000);
        const hill = prefs.hills === 'plat' ? dPlusPerKm / 10 : prefs.hills === 'vallonne' ? -dPlusPerKm / 10 : 0;
        return distErr * 5 + hill;
    };
    return list.sort((a, b) => score(a) - score(b));
}

function settle(settled) {
    const ok = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
    if (ok.length === 0) {
        const first = settled.find((s) => s.status === 'rejected');
        throw first.reason instanceof Error ? first.reason : new Error(String(first.reason));
    }
    return ok;
}

/**
 * Génère plusieurs boucles différentes, recale chaque boucle sur la distance
 * visée (l'API dévie souvent de ±20 %), puis les trie selon les préférences.
 */
export async function generateLoops(apiKey, start, prefs, count = 3) {
    const target = prefs.distanceKm * 1000;
    const baseSeed = Math.floor(Math.random() * 1000);
    const one = async (seed) => {
        let c = await roundTrip(apiKey, start, target, seed, prefs);
        for (let i = 0; i < 2 && Math.abs(c.distance - target) / target > 0.07; i++) {
            // Correction proportionnelle de la longueur demandée
            const asked = target * (target / c.distance);
            const retry = await roundTrip(apiKey, start, asked, seed, prefs);
            if (Math.abs(retry.distance - target) < Math.abs(c.distance - target))
                c = retry;
        }
        return c;
    };
    const ok = settle(await Promise.allSettled(Array.from({ length: count }, (_, i) => one(baseSeed + i * 7))));
    return rank(ok, target, prefs);
}

// --- Itinéraire d'un point A à un point B, rallongé si besoin pour atteindre la distance voulue

const M_PER_DEG = 111195;
/** Point décalé de `along` mètres le long de A→B puis de `side` mètres sur le côté (gauche > 0). */
function offsetPoint(a, b, along, side) {
    const k = Math.cos((a.lat * Math.PI) / 180);
    const dx = (b.lon - a.lon) * k * M_PER_DEG;
    const dy = (b.lat - a.lat) * M_PER_DEG;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len; // direction A→B
    const x = ux * along - uy * side;
    const y = uy * along + ux * side;
    return { lat: a.lat + y / M_PER_DEG, lon: a.lon + x / (k * M_PER_DEG) };
}

/**
 * Propose jusqu'à `count` itinéraires de `start` à `end`.
 * - Si le trajet le plus direct atteint déjà la distance voulue, il est proposé tel quel
 *   (accompagné de `tooLong` s'il la dépasse nettement).
 * - Sinon, on ajoute un point de passage sur le côté (à gauche, à droite, puis en zigzag)
 *   et on ajuste l'écart jusqu'à tomber près de la distance voulue.
 */
export async function generateAtoB(apiKey, start, end, prefs, count = 3) {
    const target = prefs.distanceKm * 1000;
    const direct = await route(apiKey, [start, end], prefs);
    const crow = Math.max(1, haversine(start, end));
    if (direct.distance >= target * 0.93) {
        return { routes: [{ ...direct, seed: 0 }], direct, tooLong: direct.distance > target * 1.07 };
    }
    // Rapport entre distance par les chemins et distance à vol d'oiseau, pour estimer le détour
    const detour = Math.min(1.8, Math.max(1.1, direct.distance / crow));
    const half = crow / 2;
    // Écart latéral h tel que 2·√(half² + h²)·detour ≈ target
    const baseSide = Math.sqrt(Math.max(0, (target / (2 * detour)) ** 2 - half ** 2));

    // Petite variation aléatoire pour que deux demandes successives proposent des tracés différents
    const j = () => 0.85 + Math.random() * 0.3;
    const [j1, j2, j3, j4] = [j(), j(), j(), j()];
    const variants = [
        { name: 'gauche', scale: 1, via: (h) => [offsetPoint(start, end, half * j1, h)] },
        { name: 'droite', scale: 1, via: (h) => [offsetPoint(start, end, half * j2, -h)] },
        // Zigzag : deux points de passage de part et d'autre (écart réduit car le tracé fait deux détours)
        { name: 'zigzag', scale: 0.55, via: (h) => [offsetPoint(start, end, (crow / 3) * j3, h * 0.8), offsetPoint(start, end, ((2 * crow) / 3) * j4, -h * 0.8)] },
    ].slice(0, count);

    const one = async (v, i) => {
        // Recherche de l'écart latéral : un premier essai, puis interpolation entre les deux derniers essais.
        let h = baseSide * v.scale;
        let prev = null;
        let best = null;
        for (let step = 0; step < 4; step++) {
            const r = await route(apiKey, [start, ...v.via(h), end], prefs);
            if (!best || Math.abs(r.distance - target) < Math.abs(best.distance - target)) best = r;
            if (Math.abs(r.distance - target) / target <= 0.05) break;
            let next;
            if (prev && Math.abs(r.distance - prev.d) > 1) next = h + ((target - r.distance) * (h - prev.h)) / (r.distance - prev.d);
            else next = h * Math.sqrt(target / r.distance);
            prev = { h, d: r.distance };
            h = Math.min(Math.max(next, h * 0.3, 30), h * 3);
        }
        return { ...best, seed: i + 1 };
    };
    const ok = settle(await Promise.allSettled(variants.map(one)));
    return { routes: rank(ok, target, prefs), direct, tooLong: false };
}
