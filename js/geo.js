const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
/** Distance en mètres entre deux points (formule de haversine). */
export function haversine(a, b) {
    const dLat = rad(b.lat - a.lat);
    const dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 +
        Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}
export function pathLength(pts) {
    let d = 0;
    for (let i = 1; i < pts.length; i++)
        d += haversine(pts[i - 1], pts[i]);
    return d;
}
/**
 * Dénivelé positif, avec un seuil d'hystérésis pour ignorer le bruit
 * de l'altitude GPS (qui varie de quelques mètres en permanence).
 */
export function ascent(pts, threshold = 4) {
    let gain = 0;
    let ref;
    for (const p of pts) {
        if (p.ele == null)
            continue;
        if (ref == null) {
            ref = p.ele;
            continue;
        }
        const diff = p.ele - ref;
        if (diff >= threshold) {
            gain += diff;
            ref = p.ele;
        }
        else if (diff <= -threshold) {
            ref = p.ele;
        }
    }
    return gain;
}
/** Temps (s) pour chaque kilomètre complet, à partir de points horodatés. */
export function kmSplits(pts) {
    const splits = [];
    let acc = 0;
    let next = 1000;
    let lastT = pts[0]?.t;
    for (let i = 1; i < pts.length; i++) {
        const seg = haversine(pts[i - 1], pts[i]);
        const t0 = pts[i - 1].t;
        const t1 = pts[i].t;
        while (acc + seg >= next - 0.5 && t0 != null && t1 != null && lastT != null) {
            // Interpolation linéaire du moment où l'on franchit le kilomètre
            const f = seg > 0 ? (next - acc) / seg : 0;
            const tCross = t0 + f * (t1 - t0);
            splits.push((tCross - lastT) / 1000);
            lastT = tCross;
            next += 1000;
        }
        acc += seg;
    }
    return splits;
}
export function regionFor(pts) {
    if (pts.length === 0)
        return undefined;
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (const p of pts) {
        minLat = Math.min(minLat, p.lat);
        maxLat = Math.max(maxLat, p.lat);
        minLon = Math.min(minLon, p.lon);
        maxLon = Math.max(maxLon, p.lon);
    }
    return {
        latitude: (minLat + maxLat) / 2,
        longitude: (minLon + maxLon) / 2,
        latitudeDelta: Math.max(0.005, (maxLat - minLat) * 1.4),
        longitudeDelta: Math.max(0.005, (maxLon - minLon) * 1.4),
    };
}
export const toLatLng = (pts) => pts.map((p) => ({ latitude: p.lat, longitude: p.lon }));
