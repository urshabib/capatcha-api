const express = require('express');
const https = require('https');
const http = require('http');
const { HttpsProxyAgent } = require('https-proxy-agent');

const app = express();
app.use(express.json());

app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, x-admin-secret');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

const PORT = process.env.PORT || 8000;
const BASE_URL = 'https://anything.rip';
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

let clearanceCookie = (process.env.ANYTHINGRIP_CLEARANCE || '').trim();
let activeProxyUrl = (process.env.PROXY_URL || '').trim();
let clearanceUpdatedAt = clearanceCookie ? new Date().toISOString() : null;

const jobCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

function getAgent() {
    return activeProxyUrl ? new HttpsProxyAgent(activeProxyUrl) : undefined;
}

function getBaseHeaders(extra = {}) {
    return {
        'User-Agent': UA,
        'Referer': `${BASE_URL}/`,
        'Origin': BASE_URL,
        'Cookie': `clearance=${clearanceCookie}`,
        'Accept-Encoding': 'identity',
        ...extra,
    };
}

function requestJson(url, method = 'GET', extraHeaders = {}) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        let settled = false;
        const done = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) reject(err);
            else resolve(val);
        };

        const timer = setTimeout(() => {
            try { req.destroy(); } catch {}
            done(new Error('Request timed out'));
        }, 15000);

        const req = https.request(
            {
                hostname: parsed.hostname,
                port: parsed.port || 443,
                path: parsed.pathname + parsed.search,
                method,
                headers: getBaseHeaders(extraHeaders),
                agent: getAgent(),
            },
            (res) => {
                let body = '';
                res.on('data', (chunk) => (body += chunk));
                res.on('end', () => {
                    if (res.statusCode < 200 || res.statusCode >= 300) {
                        return done(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
                    }
                    try {
                        done(null, JSON.parse(body));
                    } catch {
                        done(new Error(`Invalid JSON: ${body.slice(0, 200)}`));
                    }
                });
            }
        );
        req.on('error', (err) => done(err));
        req.end();
    });
}

function openRipSSE(youtubeUrl) {
    return new Promise((resolve, reject) => {
        const sseUrl = new URL(`${BASE_URL}/rip?url=${encodeURIComponent(youtubeUrl)}`);
        let settled = false;
        const finish = (err, data) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { req.destroy(); } catch {}
            if (err) reject(err);
            else resolve(data);
        };

        const timer = setTimeout(() => finish(new Error('SSE /rip timed out')), 20000);

        const req = https.request(
            {
                hostname: sseUrl.hostname,
                port: 443,
                path: sseUrl.pathname + sseUrl.search,
                method: 'GET',
                headers: getBaseHeaders({ Accept: 'text/event-stream' }),
                agent: getAgent(),
            },
            (res) => {
                if (res.statusCode !== 200) {
                    return finish(new Error(`SSE /rip returned HTTP ${res.statusCode}`));
                }

                let buffer = '';
                let currentEvent = 'message';
                let jobId = null;

                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    buffer += chunk;
                    const lines = buffer.split(/\r?\n/);
                    buffer = lines.pop() || '';

                    for (const line of lines) {
                        if (line.startsWith('event:')) {
                            currentEvent = line.slice(6).trim();
                        } else if (line.startsWith('data:')) {
                            const raw = line.slice(5).trim();
                            let parsed = raw;
                            try { parsed = JSON.parse(raw); } catch {}

                            if (currentEvent === 'start') {
                                jobId = parsed.id || parsed.jobId || parsed;
                            } else if (currentEvent === 'formats') {
                                return finish(null, { jobId, formats: parsed });
                            } else if (currentEvent === 'fail' || currentEvent === 'error') {
                                const msg = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
                                return finish(new Error(`SSE ${currentEvent}: ${msg}`));
                            }
                        }
                    }
                });

                res.on('end', () => finish(new Error('SSE stream ended before formats arrived')));
                res.on('error', (err) => finish(err));
            }
        );

        req.on('error', (err) => finish(err));
        req.end();
    });
}

function pickBestAudioFormat(formatsPayload) {
    const list = Array.isArray(formatsPayload)
        ? formatsPayload
        : Object.values(formatsPayload || {}).find(Array.isArray) || [];

    const candidates = list
        .map((item, idx) => {
            const text = (typeof item === 'string' ? item : JSON.stringify(item)).toLowerCase();
            const isAudio = text.includes('audio') || text.includes('m4a') || text.includes('opus') || text.includes('mp3');
            const isVideo = text.includes('video') || /\b(2160|1440|1080|720|480|360|240|144)p\b/.test(text) || text.includes('.mp4');
            if (!isAudio || isVideo) return null;

            const kbpsMatch = text.match(/(\d+)\s*k/);
            const kbps = kbpsMatch ? parseInt(kbpsMatch[1], 10) : 0;

            let score = kbps;
            if (text.includes('m4a')) score += 10000;
            else if (text.includes('mp3') || text.includes('aac')) score += 5000;
            else if (text.includes('opus') || text.includes('webm')) score += 1000;

            const formatId =
                typeof item === 'object' && item !== null && typeof (item.index ?? item.i ?? item.id) === 'number'
                    ? (item.index ?? item.i ?? item.id)
                    : idx;

            return { formatId, score, item };
        })
        .filter(Boolean);

    if (!candidates.length) {
        throw new Error('No audio-only format available');
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates[0];
}

async function resolveAudio(youtubeUrl) {
    if (!clearanceCookie) {
        const err = new Error('No clearance cookie set. Push one to POST /admin/clearance.');
        err.code = 'CLEARANCE_MISSING';
        throw err;
    }

    const cached = jobCache.get(youtubeUrl);
    if (cached && Date.now() < cached.expiresAt) {
        return cached;
    }

    const { jobId, formats } = await openRipSSE(youtubeUrl);
    if (!jobId) throw new Error('Failed to extract jobId from SSE start event');

    const bestAudio = pickBestAudioFormat(formats);
    const fmtData = await requestJson(`${BASE_URL}/format/${jobId}/${bestAudio.formatId}`, 'POST');

    if (fmtData.media !== 'audio') {
        throw new Error(`Expected audio media, got: ${fmtData.media}`);
    }

    const entry = {
        jobId,
        filename: fmtData.filename || `${jobId}.m4a`,
        size: fmtData.total || null,
        downloadUrl: `${BASE_URL}/dl/${jobId}`,
        expiresAt: Date.now() + CACHE_TTL_MS,
    };

    jobCache.set(youtubeUrl, entry);
    return entry;
}

// Streams DIRECTLY from Render first (fast + 0 proxy bandwidth); falls back to proxy only on 401/403
function pipeAudioStream(targetUrl, clientReq, clientRes, redirectsLeft = 3, useProxy = false) {
    const parsed = new URL(targetUrl);
    const lib = parsed.protocol === 'https:' ? https : http;

    const headers = getBaseHeaders();
    if (clientReq.headers.range) {
        headers.Range = clientReq.headers.range;
    }

    const upstreamReq = lib.request(
        {
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'GET',
            headers,
            agent: useProxy && parsed.protocol === 'https:' ? getAgent() : undefined,
            timeout: 25000,
        },
        (upstreamRes) => {
            if ([301, 302, 307, 308].includes(upstreamRes.statusCode) && upstreamRes.headers.location && redirectsLeft > 0) {
                upstreamRes.resume();
                const nextUrl = new URL(upstreamRes.headers.location, targetUrl).toString();
                return pipeAudioStream(nextUrl, clientReq, clientRes, redirectsLeft - 1, useProxy);
            }

            if ((upstreamRes.statusCode === 401 || upstreamRes.statusCode === 403) && !useProxy && activeProxyUrl) {
                upstreamRes.resume();
                console.log('[Stream] Direct stream got', upstreamRes.statusCode, '— retrying via proxy');
                return pipeAudioStream(targetUrl, clientReq, clientRes, redirectsLeft, true);
            }

            const passthrough = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition'];
            for (const key of passthrough) {
                if (upstreamRes.headers[key]) {
                    clientRes.setHeader(key, upstreamRes.headers[key]);
                }
            }

            clientRes.status(upstreamRes.statusCode || 200);
            upstreamRes.pipe(clientRes);
        }
    );

    upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Upstream stream timed out')));
    upstreamReq.on('error', (err) => {
        if (!clientRes.headersSent) {
            clientRes.status(502).json({ ok: false, error: err.message });
        } else {
            clientRes.end();
        }
    });

    clientReq.on('close', () => upstreamReq.destroy());
    upstreamReq.end();
}

// --- ROUTES ---

app.get('/health', (_req, res) => {
    res.json({
        ok: true,
        hasClearance: Boolean(clearanceCookie),
        clearanceUpdatedAt,
        usingProxy: Boolean(activeProxyUrl),
        cachedJobs: jobCache.size,
    });
});

app.post('/admin/clearance', (req, res) => {
    if (ADMIN_SECRET && req.headers['x-admin-secret'] !== ADMIN_SECRET) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    const { clearance, proxyUrl } = req.body || {};
    if (!clearance || typeof clearance !== 'string') {
        return res.status(400).json({ ok: false, error: 'Missing clearance string' });
    }
    clearanceCookie = clearance.trim();
    if (proxyUrl && typeof proxyUrl === 'string') {
        activeProxyUrl = proxyUrl.trim();
    }
    clearanceUpdatedAt = new Date().toISOString();
    jobCache.clear();
    console.log(`[Admin] Updated clearance + proxy at ${clearanceUpdatedAt}`);
    res.json({ ok: true, clearanceUpdatedAt, usingProxy: Boolean(activeProxyUrl) });
});

app.get('/resolve', async (req, res) => {
    const url = req.query.url;
    if (!url) return res.status(400).json({ ok: false, error: 'Missing ?url= parameter' });

    try {
        const result = await resolveAudio(String(url));
        const proto = req.headers['x-forwarded-proto'] || req.protocol;
        const host = req.get('host');
        res.json({
            ok: true,
            jobId: result.jobId,
            filename: result.filename,
            size: result.size,
            streamUrl: `${proto}://${host}/stream/${result.jobId}`,
        });
    } catch (err) {
        const expired = err.message.includes('Human check') || err.code === 'CLEARANCE_MISSING';
        res.status(expired ? 401 : 500).json({
            ok: false,
            code: expired ? 'CLEARANCE_EXPIRED' : 'RESOLVE_FAILED',
            error: err.message,
        });
    }
});

app.get('/stream/:jobId', (req, res) => {
    const { jobId } = req.params;
    if (!/^[a-f0-9]+$/i.test(jobId)) {
        return res.status(400).json({ ok: false, error: 'Invalid jobId' });
    }
    pipeAudioStream(`${BASE_URL}/dl/${jobId}`, req, res);
});

app.get('/stream', async (req, res) => {
    const url = req.query.url;
    if (!url) return res.status(400).json({ ok: false, error: 'Missing ?url= parameter' });

    try {
        const result = await resolveAudio(String(url));
        pipeAudioStream(result.downloadUrl, req, res);
    } catch (err) {
        const expired = err.message.includes('Human check') || err.code === 'CLEARANCE_MISSING';
        res.status(expired ? 401 : 500).json({
            ok: false,
            code: expired ? 'CLEARANCE_EXPIRED' : 'STREAM_FAILED',
            error: err.message,
        });
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`⚡ anything.rip Audio API listening on http://0.0.0.0:${PORT}`);
});