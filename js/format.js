export function km(m, digits = 2) {
    return (m / 1000).toFixed(digits).replace('.', ',');
}
export function duration(s) {
    const t = Math.max(0, Math.round(s));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const sec = t % 60;
    const mm = String(m).padStart(h ? 2 : 1, '0');
    const ss = String(sec).padStart(2, '0');
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
/** Allure en min/km à partir d'un temps (s) et d'une distance (m). */
export function pace(seconds, meters) {
    if (meters < 10 || seconds <= 0)
        return '–:––';
    const spk = seconds / (meters / 1000);
    if (spk > 30 * 60)
        return '–:––';
    const m = Math.floor(spk / 60);
    const s = Math.round(spk % 60);
    return s === 60 ? `${m + 1}:00` : `${m}:${String(s).padStart(2, '0')}`;
}
export function date(ms) {
    return new Date(ms).toLocaleDateString('fr-FR', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
    });
}
export function time(ms) {
    return new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}
