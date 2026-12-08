const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

// Fastest multimodal models for instant UI response (minimal thinking first)
const GEMINI_MODELS = [
    { id: 'gemini-3.6-flash', thinkingLevel: 'minimal' },
    { id: 'gemini-3.5-flash-lite', thinkingLevel: null },
    { id: 'gemini-3.8-flash', thinkingLevel: 'low' }
];

const EXTRACTION_SCHEMA = {
    type: 'object',
    properties: {
        detected_month: {
            type: ['integer', 'null'],
            description: 'Month number 1-12 ONLY if explicitly written as text/header on the screenshot, otherwise null.'
        },
        detected_year: {
            type: ['integer', 'null'],
            description: '4-digit year ONLY if explicitly written on the screenshot, otherwise null.'
        },
        shifts: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    day: {
                        type: 'integer',
                        description: 'Day of month (1-31) shown on the left timeline for this shift.'
                    },
                    weekday: {
                        type: 'string',
                        description: 'Czech 2-letter weekday abbreviation shown under/next to day number if visible (Po, Út, St, Čt, Pá, So, Ne), otherwise empty string.'
                    },
                    start: {
                        type: 'string',
                        description: 'Shift start time in 24h HH:MM format (e.g. "15:00", "09:00").'
                    },
                    end: {
                        type: 'string',
                        description: 'Shift end time in 24h HH:MM format (e.g. "00:00", "20:30").'
                    },
                    note: {
                        type: 'string',
                        description: 'Optional position/location/label ONLY if explicitly written inside the shift bar besides time, otherwise empty string.'
                    }
                },
                required: ['day', 'weekday', 'start', 'end', 'note'],
                additionalProperties: false
            }
        }
    },
    required: ['detected_month', 'detected_year', 'shifts'],
    additionalProperties: false
};

function extractTextFromInteraction(payload) {
    if (Array.isArray(payload?.steps)) {
        for (let i = payload.steps.length - 1; i >= 0; i--) {
            const step = payload.steps[i];
            if (step?.type === 'model_output' && Array.isArray(step.content)) {
                const textPart = step.content.find((c) => c?.type === 'text' && typeof c.text === 'string');
                if (textPart) return textPart.text;
            }
        }
    }
    if (Array.isArray(payload?.outputs)) {
        for (let i = payload.outputs.length - 1; i >= 0; i--) {
            const out = payload.outputs[i];
            if (typeof out?.text === 'string') return out.text;
        }
    }
    return '';
}

module.exports = async function handler(req, res) {
    if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.status(204).end();
        return;
    }

    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Method Not Allowed' });
        return;
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        res.status(503).json({
            error: 'MISSING_API_KEY',
            message: 'Na Vercelu není nastavený GEMINI_API_KEY v Environment Variables.'
        });
        return;
    }

    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
        const images = Array.isArray(body.images) ? body.images : [];
        const hintYear = Number(body.hintYear) || new Date().getFullYear();
        const hintMonth = Number(body.hintMonth) || (new Date().getMonth() + 1);

        if (images.length === 0 || images.length > 8) {
            res.status(400).json({
                error: 'INVALID_IMAGES',
                message: 'Nahraj prosím 1 až 8 screenshotů.'
            });
            return;
        }

        const prompt = [
            'Analyze these mobile schedule screenshots (e.g., McDonald\'s next.mymcd.eu "Plán směn" or similar Czech shift calendar).',
            'Rules:',
            '1. Extract ONLY active rows/bars that contain an actual shift time range (like "15:00 – 00:00", "12:00 - 20:30", "09:00 – 15:00").',
            '2. STRIKETHROUGH / MULTIPLE BARS RULE (CRITICAL): If a day row has BOTH a yellow/orange bar with crossed-out / strikethrough text (e.g. ~~11:30 – 20:00~~) AND a green bar (e.g. 12:30 – 20:00), COMPLETELY IGNORE the crossed-out yellow/orange bar and extract ONLY the green active bar! Also ignore any crossed-out time anywhere.',
            '3. Completely IGNORE empty white rows, pale empty rows without times, phone status bar clocks (e.g. "17:25" at the very top), and browser UI.',
            '4. Completely IGNORE Czech public holiday names printed in red (such as "Den boje za svobodu a demokracii", "Štědrý den", etc.) — leave "note" as empty string "" unless there is an explicit work position/comment inside the bar itself.',
            '5. Both bars with a green checkmark circle and bars without a checkmark (as long as not crossed out) are valid shifts — include both.',
            '6. Match each active time range accurately to the day number (1-31) and Czech weekday abbreviation (Po, Út, St, Čt, Pá, So, Ne) on the same horizontal row.',
            '7. Normalize times to 24-hour HH:MM format (always use "00:00" for midnight end time if written as 00:00 or 24:00).',
            '8. If the same shift appears across two overlapping screenshots, deduplicate it only if identical, otherwise include all distinct days.',
            `Context hint (user currently views): month=${hintMonth}, year=${hintYear}. Only fill detected_month/detected_year if explicitly written on the image itself.`
        ].join('\n');

        const inputParts = [{ type: 'text', text: prompt }];
        for (const img of images) {
            if (!img || typeof img.data !== 'string' || !img.data.length) continue;
            const mimeType = typeof img.mimeType === 'string' && img.mimeType.startsWith('image/')
                ? img.mimeType
                : 'image/jpeg';
            inputParts.push({
                type: 'image',
                data: img.data,
                mime_type: mimeType
            });
        }

        if (inputParts.length < 2) {
            res.status(400).json({ error: 'INVALID_IMAGES', message: 'Nebyl předán žádný platný obrázek.' });
            return;
        }

        let geminiRes = null;
        let rawRespText = '';
        let lastStatus = 500;
        let lastDetail = '';

        for (const candidate of GEMINI_MODELS) {
            const reqPayload = {
                model: candidate.id,
                input: inputParts,
                response_format: {
                    type: 'text',
                    mime_type: 'application/json',
                    schema: EXTRACTION_SCHEMA
                }
            };
            if (candidate.thinkingLevel) {
                reqPayload.generation_config = { thinking_level: candidate.thinkingLevel };
            }

            geminiRes = await fetch(GEMINI_INTERACTIONS_URL, {
                method: 'POST',
                headers: {
                    'x-goog-api-key': apiKey,
                    'Content-Type': 'application/json',
                    'Api-Revision': '2026-05-20'
                },
                body: JSON.stringify(reqPayload)
            });

            rawRespText = await geminiRes.text();
            if (geminiRes.ok) break;

            lastStatus = geminiRes.status;
            try {
                const errObj = JSON.parse(rawRespText);
                lastDetail = errObj?.error?.message || '';
            } catch (_) {
                lastDetail = rawRespText.slice(0, 160);
            }
            console.error(`Gemini model ${candidate.id} failed (${lastStatus}):`, lastDetail);

            if ([404, 429, 500, 502, 503, 504].includes(lastStatus)) {
                continue;
            }
            break;
        }

        if (!geminiRes || !geminiRes.ok) {
            const friendlyHint = lastStatus === 503
                ? 'Servery Gemini jsou teď dočasně přetížené (503). Zkus to prosím za chvilku znovu.'
                : `Gemini API vrátilo chybu (${lastStatus})${lastDetail ? `: ${lastDetail}` : '.'}`;
            res.status(502).json({
                error: 'GEMINI_ERROR',
                message: friendlyHint
            });
            return;
        }

        const interactionPayload = JSON.parse(rawRespText);
        const jsonText = extractTextFromInteraction(interactionPayload);
        if (!jsonText) {
            res.status(502).json({
                error: 'EMPTY_RESPONSE',
                message: 'AI nevrátilo žádná rozpoznaná data.'
            });
            return;
        }

        const parsed = JSON.parse(jsonText);
        const cleanShifts = [];
        const seen = new Set();

        for (const item of (Array.isArray(parsed.shifts) ? parsed.shifts : [])) {
            const day = parseInt(item.day, 10);
            if (!day || day < 1 || day > 31) continue;
            const startMatch = String(item.start || '').trim().match(/^(\d{1,2}):(\d{2})$/);
            const endMatch = String(item.end || '').trim().match(/^(\d{1,2}):(\d{2})$/);
            if (!startMatch || !endMatch) continue;

            const sh = String(Math.min(23, parseInt(startMatch[1], 10))).padStart(2, '0');
            const sm = String(Math.min(59, parseInt(startMatch[2], 10))).padStart(2, '0');
            const eh = String(Math.min(23, parseInt(endMatch[1], 10))).padStart(2, '0');
            const em = String(Math.min(59, parseInt(endMatch[2], 10))).padStart(2, '0');
            const start = `${sh}:${sm}`;
            const end = `${eh}:${em}`;
            const key = `${day}|${start}|${end}`;
            if (seen.has(key)) continue;
            seen.add(key);

            cleanShifts.push({
                day,
                weekday: String(item.weekday || '').trim(),
                start,
                end,
                note: String(item.note || '').trim().slice(0, 120)
            });
        }

        cleanShifts.sort((a, b) => a.day - b.day || a.start.localeCompare(b.start));

        res.status(200).json({
            detectedMonth: parsed.detected_month || null,
            detectedYear: parsed.detected_year || null,
            shifts: cleanShifts
        });
    } catch (err) {
        console.error('parse-shifts error:', err);
        res.status(500).json({
            error: 'INTERNAL_ERROR',
            message: 'Nepodařilo se zpracovat screenshot.'
        });
    }
};
