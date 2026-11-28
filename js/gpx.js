const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export function toGpx(name, pts) {
    const trkpts = pts
        .map((p) => {
        const ele = p.ele != null ? `<ele>${p.ele.toFixed(1)}</ele>` : '';
        const t = p.t != null ? `<time>${new Date(p.t).toISOString()}</time>` : '';
        return `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">${ele}${t}</trkpt>`;
    })
        .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Foulée" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>${esc(name)}</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>
`;
}
/** Lecture simple d'un GPX (traces de montre, exports Strava/Garmin/Komoot). */
export function parseGpx(xml) {
    const name = /<name>([^<]*)<\/name>/.exec(xml)?.[1]?.trim();
    const points = [];
    const re = /<(trkpt|rtept)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g;
    let m;
    while ((m = re.exec(xml))) {
        const attrs = m[2];
        const inner = m[4] ?? '';
        const lat = parseFloat(/lat\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1] ?? '');
        const lon = parseFloat(/lon\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1] ?? '');
        if (!Number.isFinite(lat) || !Number.isFinite(lon))
            continue;
        const eleStr = /<ele>([^<]+)<\/ele>/.exec(inner)?.[1];
        const timeStr = /<time>([^<]+)<\/time>/.exec(inner)?.[1];
        const ele = eleStr != null ? parseFloat(eleStr) : undefined;
        const t = timeStr != null ? Date.parse(timeStr) : undefined;
        points.push({
            lat,
            lon,
            ele: Number.isFinite(ele) ? ele : undefined,
            t: Number.isFinite(t) ? t : undefined,
        });
    }
    return { name, points };
}
/** Moving time : on ignore les écarts de plus de 30 s entre deux points (pauses). */
export function movingTime(pts) {
    let s = 0;
    for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1].t;
        const b = pts[i].t;
        if (a == null || b == null)
            continue;
        const dt = (b - a) / 1000;
        if (dt > 0 && dt < 30)
            s += dt;
    }
    return s;
}
