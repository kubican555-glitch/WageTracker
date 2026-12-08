const PROJECT_ID = 'wagetracker-cd4c4';
const FIREBASE_API_KEY = 'AIzaSyDI-epsVMbb2zD-akr72t5SLDoI6M7ieqY';
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

// Obtain a short-lived anonymous Firebase ID token for Firestore REST rules
async function getAnonymousIdToken() {
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FIREBASE_API_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
    });
    if (!res.ok) throw new Error(`Firebase anonymous auth failed: ${res.status}`);
    const data = await res.json();
    if (!data.idToken) throw new Error('Missing idToken from Firebase anonymous auth');
    return data.idToken;
}

// Parse Firestore REST API typed value into plain JS value
function parseFirestoreValue(val) {
    if (!val || typeof val !== 'object') return undefined;
    if ('stringValue' in val) return val.stringValue;
    if ('integerValue' in val) return Number(val.integerValue);
    if ('doubleValue' in val) return Number(val.doubleValue);
    if ('booleanValue' in val) return Boolean(val.booleanValue);
    if ('nullValue' in val) return null;
    if ('mapValue' in val) {
        const out = {};
        const fields = val.mapValue.fields || {};
        for (const [k, v] of Object.entries(fields)) {
            out[k] = parseFirestoreValue(v);
        }
        return out;
    }
    if ('arrayValue' in val) {
        return (val.arrayValue.values || []).map(parseFirestoreValue);
    }
    return undefined;
}

function parseFirestoreDoc(doc) {
    if (!doc || !doc.fields) return null;
    const out = {};
    for (const [k, v] of Object.entries(doc.fields)) {
        out[k] = parseFirestoreValue(v);
    }
    return out;
}

async function fetchFirestoreDoc(path, idToken) {
    const res = await fetch(`${FIRESTORE_BASE}/${path}`, {
        headers: { Authorization: `Bearer ${idToken}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Firestore GET ${path} failed: ${res.status}`);
    const data = await res.json();
    return parseFirestoreDoc(data);
}

async function fetchAllShifts(pin, idToken) {
    const shifts = [];
    let pageToken = '';
    do {
        const url = `${FIRESTORE_BASE}/shifts_${encodeURIComponent(pin)}?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const res = await fetch(url, {
            headers: { Authorization: `Bearer ${idToken}` },
        });
        if (res.status === 404) break;
        if (!res.ok) throw new Error(`Firestore list shifts failed: ${res.status}`);
        const data = await res.json();
        if (Array.isArray(data.documents)) {
            for (const doc of data.documents) {
                const dateStr = doc.name.split('/').pop();
                const parsed = parseFirestoreDoc(doc);
                if (parsed && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
                    shifts.push({ date: dateStr, ...parsed });
                }
            }
        }
        pageToken = data.nextPageToken || '';
    } while (pageToken);

    shifts.sort((a, b) => a.date.localeCompare(b.date));
    return shifts;
}

function escapeIcsText(str) {
    return String(str || '')
        .replace(/\\/g, '\\\\')
        .replace(/\r\n|\r|\n/g, '\\n')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,');
}

// Fold lines at 75 octets per RFC 5545
function foldLine(line) {
    if (line.length <= 74) return line;
    const parts = [];
    let remaining = line;
    parts.push(remaining.slice(0, 74));
    remaining = remaining.slice(74);
    while (remaining.length > 0) {
        parts.push(' ' + remaining.slice(0, 73));
        remaining = remaining.slice(73);
    }
    return parts.join('\r\n');
}

function addDays(dateStr, days) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    const yy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
}

function formatDateCompact(dateStr) {
    return dateStr.replace(/-/g, '');
}

function formatHours(netMinutes) {
    const total = Math.round(Number(netMinutes) || 0);
    const h = Math.floor(total / 60);
    const m = total % 60;
    return `${h}h ${String(m).padStart(2, '0')}m`;
}

function formatCzk(amount) {
    return Math.round(Number(amount) || 0)
        .toString()
        .replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' Kč';
}

function buildIcs(shifts, settings, showEarnings) {
    const now = new Date();
    const dtstamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//WageTracker//Shifts Calendar//CS',
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH',
        'X-WR-CALNAME:WageTracker – Směny',
        'X-WR-TIMEZONE:Europe/Prague',
        'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
        'X-PUBLISHED-TTL:PT15M',
        // Standard RFC 5545 VTIMEZONE for Europe/Prague (CET/CEST)
        'BEGIN:VTIMEZONE',
        'TZID:Europe/Prague',
        'X-LIC-LOCATION:Europe/Prague',
        'BEGIN:DAYLIGHT',
        'TZOFFSETFROM:+0100',
        'TZOFFSETTO:+0200',
        'TZNAME:CEST',
        'DTSTART:19700329T020000',
        'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
        'END:DAYLIGHT',
        'BEGIN:STANDARD',
        'TZOFFSETFROM:+0200',
        'TZOFFSETTO:+0100',
        'TZNAME:CET',
        'DTSTART:19701025T030000',
        'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
        'END:STANDARD',
        'END:VTIMEZONE',
    ];

    for (const s of shifts) {
        const type = s.type || 'work';
        const mKey = s.date.slice(0, 7);

        let summary = 'Směna';
        if (type === 'vacation') summary = 'Dovolená';
        else if (type === 'sick') summary = 'Nemocenská';

        const descParts = [];
        if (s.note) descParts.push(`Poznámka: ${s.note}`);

        if (type === 'work') {
            const brk = Number(s.breakMinutes || 0);
            descParts.push(`Odpracováno: ${formatHours(s.netMinutes)}${brk > 0 ? ` (pauza ${brk} min)` : ' (bez pauzy)'}`);
            if (s.contractType) descParts.push(`Smlouva: ${s.contractType}`);
        } else {
            descParts.push(`Rozsah: ${formatHours(s.netMinutes)}`);
        }

        if (showEarnings) {
            const isUniformDisabled = settings?.disabledUniformMonths?.[mKey] === true;
            const isUniformActive = settings?.uniformEnabled !== false && !isUniformDisabled;
            const activeUniformRate =
                settings?.customUniformRates?.[mKey] !== undefined
                    ? Number(settings.customUniformRates[mKey])
                    : Number(settings?.uniformRate ?? 5);
            const uniformPay = type === 'work' && isUniformActive ? ((Number(s.netMinutes) || 0) / 60) * activeUniformRate : 0;
            const totalGross = (Number(s.gross) || 0) + uniformPay;
            descParts.push(`Odhad hrubého výdělku: ${formatCzk(totalGross)}`);
        }

        lines.push('BEGIN:VEVENT');
        lines.push(`UID:wagetracker-${s.date}@wagetracker.app`);
        lines.push(`DTSTAMP:${dtstamp}`);
        lines.push(`SUMMARY:${escapeIcsText(summary)}`);

        let timedEvent = false;
        if (type === 'work' && typeof s.raw === 'string' && s.raw.includes('-')) {
            const parts = s.raw.replace(/\s/g, '').split('-');
            if (parts.length === 2) {
                const [sh, sm] = parts[0].split(':').map(Number);
                const [eh, em] = parts[1].split(':').map(Number);
                if (!Number.isNaN(sh) && !Number.isNaN(sm) && !Number.isNaN(eh) && !Number.isNaN(em)) {
                    const startMins = sh * 60 + sm;
                    const endMins = eh * 60 + em;
                    const endDateStr = endMins <= startMins ? addDays(s.date, 1) : s.date;
                    const startStamp = `${formatDateCompact(s.date)}T${String(sh).padStart(2, '0')}${String(sm).padStart(2, '0')}00`;
                    const endStamp = `${formatDateCompact(endDateStr)}T${String(eh).padStart(2, '0')}${String(em).padStart(2, '0')}00`;
                    lines.push(`DTSTART;TZID=Europe/Prague:${startStamp}`);
                    lines.push(`DTEND;TZID=Europe/Prague:${endStamp}`);
                    timedEvent = true;
                }
            }
        }

        if (!timedEvent) {
            lines.push(`DTSTART;VALUE=DATE:${formatDateCompact(s.date)}`);
            lines.push(`DTEND;VALUE=DATE:${formatDateCompact(addDays(s.date, 1))}`);
        }

        if (descParts.length > 0) {
            lines.push(`DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`);
        }

        lines.push('STATUS:CONFIRMED');
        lines.push('END:VEVENT');
    }

    lines.push('END:VCALENDAR');
    return lines.map(foldLine).join('\r\n') + '\r\n';
}

module.exports = async function handler(req, res) {
    try {
        if (req.method === 'OPTIONS') {
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
            res.status(204).end();
            return;
        }

        const token = typeof req.query?.token === 'string' ? req.query.token.trim() : '';
        if (!token || !/^[a-zA-Z0-9_-]{12,64}$/.test(token)) {
            res.status(400).send('Neplatný nebo chybějící token kalendáře.');
            return;
        }

        const idToken = await getAnonymousIdToken();
        const tokenDoc = await fetchFirestoreDoc(`calendar_tokens/${encodeURIComponent(token)}`, idToken);
        if (!tokenDoc || !tokenDoc.pin) {
            res.status(404).send('Kalendářový odkaz nebyl nalezen nebo byl zneplatněn.');
            return;
        }

        const pin = String(tokenDoc.pin);
        const [shifts, settings] = await Promise.all([
            fetchAllShifts(pin, idToken),
            fetchFirestoreDoc(`settings/${encodeURIComponent(pin)}`, idToken),
        ]);

        const showEarnings = tokenDoc.showEarnings !== false && settings?.calendarShowEarnings !== false;
        const icsContent = buildIcs(shifts, settings || {}, showEarnings);

        res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
        res.setHeader('Content-Disposition', 'inline; filename="wagetracker-smeny.ics"');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
        res.setHeader('Access-Control-Allow-Origin', '*');

        if (req.method === 'HEAD') {
            res.status(200).end();
            return;
        }

        res.status(200).send(icsContent);
    } catch (err) {
        console.error('Calendar feed error:', err);
        res.status(500).send('Chyba při generování kalendáře.');
    }
};
