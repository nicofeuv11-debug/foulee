import { ascent as computeAscent, pathLength } from './geo.js';
export const defaultPrefs = {
    distanceKm: 8,
    surface: 'mixte',
    green: 0.7,
    quiet: 0.7,
    hills: 'peu importe',
    avoidSteps: false,
};
// Le service a migré vers api.heigit.org ; l'ancienne adresse reste en secours.
const BASES = [
    'https://api.heigit.org/openrouteservice/v2/directions',
    'https://api.openrouteservice.org/v2/directions',
];
let workingBase = null;
/** POST vers le service de directions, en essayant chaque adresse jusqu'à obtenir une réponse. */
export async function orsPost(apiKey, profile, body) {
    const bases = workingBase ? [workingBase, ...BASES.filter((b) => b !== workingBase)] : BASES;
    let lastErr;
    for (const base of bases) {
        try {
            const res = await fetch(`${base}/${profile}/geojson`, {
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
    const err = new Error('Le service de boucles ne répond pas (connexion bloquée ou indisponible).');
    err.cause = lastErr;
    throw err;
}
async function roundTrip(apiKey, start, lengthM, seed, prefs) {
    // « foot-hiking » privilégie sentiers et chemins ; « foot-walking » les rues et trottoirs.
    const profile = prefs.surface === 'chemins' ? 'foot-hiking' : 'foot-walking';
    const weightings = {
        green: prefs.surface === 'ville' ? Math.min(prefs.green, 0.4) : prefs.green,
        quiet: prefs.quiet,
    };
    if (profile === 'foot-hiking') {
        weightings.steepness_difficulty = prefs.hills === 'vallonne' ? 3 : prefs.hills === 'plat' ? 0 : 1;
    }
    const body = {
        coordinates: [[start.lon, start.lat]],
        elevation: true,
        instructions: false,
        options: {
            round_trip: { length: Math.round(lengthM), points: 5, seed },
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
        throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }
    const f = json?.features?.[0];
    const coords = f?.geometry?.coordinates ?? [];
    const points = coords.map(([lon, lat, ele]) => ({ lat, lon, ele }));
    return {
        points,
        distance: f?.properties?.summary?.distance ?? pathLength(points),
        ascent: f?.properties?.ascent ?? computeAscent(points),
        seed,
    };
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
    const settled = await Promise.allSettled(Array.from({ length: count }, (_, i) => one(baseSeed + i * 7)));
    const ok = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
    if (ok.length === 0) {
        const first = settled.find((s) => s.status === 'rejected');
        throw first.reason instanceof Error ? first.reason : new Error(String(first.reason));
    }
    const score = (c) => {
        const distErr = Math.abs(c.distance - target) / target; // 0.1 = 10 % d'écart
        const dPlusPerKm = c.ascent / (c.distance / 1000);
        const hill = prefs.hills === 'plat' ? dPlusPerKm / 10 : prefs.hills === 'vallonne' ? -dPlusPerKm / 10 : 0;
        return distErr * 5 + hill;
    };
    return ok.sort((a, b) => score(a) - score(b));
}
