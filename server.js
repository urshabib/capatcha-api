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
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const PORT = process.env.PORT || 8000;
const BASE_URL = 'https://anything.rip';
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';
const WORKER_URL = (process.env.WORKER_URL || '').trim().replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

let clearanceCookie = (process.env.ANYTHINGRIP_CLEARANCE || '').trim();
let activeProxyUrl = (process.env.PROXY_URL || '').trim();
let activeUA = UA;
let clearanceUpdatedAt = clearanceCookie ? new Date().toISOString() : null;

const jobCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;


function buildWorkerUrl(jobId) {
  if (!WORKER_URL) return null;
  const token = Buffer.from(JSON.stringify({ c: clearanceCookie, u: activeUA })).toString('base64url');
  return `${WORKER_URL}/dl/${jobId}?t=${token}`;
}


function getAgent() {
  return activeProxyUrl ? new HttpsProxyAgent(activeProxyUrl) : undefined;
}

function getBaseHeaders(extra = {}) {
  return {
    'User-Agent': activeUA,
    'Referer': `${BASE_URL}/`,
    'Origin': BASE_URL,
    'Cookie': `clearance=${clearanceCookie}`,
    'Accept-Encoding': 'identity',
    ...extra,
  };
}

// Direct-first; on 401/403 retry once via the minting proxy.
function requestJson(url, method = 'GET', extraHeaders = {}, useProxy = false) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    let settled = false;
    let req;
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

    req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method,
        headers: getBaseHeaders(extraHeaders),
        agent: useProxy ? getAgent() : undefined,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          if ((res.statusCode === 401 || res.statusCode === 403) && !useProxy && activeProxyUrl) {
            settled = true;
            clearTimeout(timer);
            return requestJson(url, method, extraHeaders, true).then(resolve, reject);
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const e = new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`);
            if (res.statusCode === 401 || res.statusCode === 403) e.code = 'CLEARANCE_EXPIRED';
            return done(e);
          }
          try { done(null, JSON.parse(body)); }
          catch { done(new Error(`Invalid JSON: ${body.slice(0, 200)}`)); }
        });
      }
    );
    req.on('error', (err) => done(err));
    req.end();
  });
}

function openRipSSE(youtubeUrl, useProxy = false) {
  return new Promise((resolve, reject) => {
    const sseUrl = new URL(`${BASE_URL}/rip?url=${encodeURIComponent(youtubeUrl)}`);
    let settled = false;
    let req;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      if (err) reject(err);
      else resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('SSE /rip timed out')), 20000);

    req = https.request(
      {
        hostname: sseUrl.hostname,
        port: 443,
        path: sseUrl.pathname + sseUrl.search,
        method: 'GET',
        headers: getBaseHeaders({ Accept: 'text/event-stream' }),
        agent: useProxy ? getAgent() : undefined,
      },
      (res) => {
        if ((res.statusCode === 401 || res.statusCode === 403) && !useProxy && activeProxyUrl) {
          res.resume();
          settled = true;
          clearTimeout(timer);
          try { req.destroy(); } catch {}
          return openRipSSE(youtubeUrl, true).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          const e = new Error(`SSE /rip returned HTTP ${res.statusCode}`);
          if (res.statusCode === 401 || res.statusCode === 403) e.code = 'CLEARANCE_EXPIRED';
          return finish(e);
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
                return finish(new Error(`Rip failed: ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed).slice(0, 200)}`));
              }
            }
          }
        });
        res.on('end', () => finish(new Error('SSE ended before formats event')));
        res.on('error', (e) => finish(e));
      }
    );
    req.on('error', (e) => finish(e));
    req.end();
  });
}

function pickBestAudioFormat(formats) {
  // Unwrap nested formats arrays if anything.rip sends { formats: [...] } or { list: [...] }
  let raw = formats;
  if (raw && !Array.isArray(raw) && typeof raw === 'object') {
    if (Array.isArray(raw.formats)) raw = raw.formats;
    else if (Array.isArray(raw.list)) raw = raw.list;
    else if (Array.isArray(raw.items)) raw = raw.items;
  }

  const list = Array.isArray(raw)
    ? raw.map((item, idx) => ({ item, idx }))
    : Object.entries(raw || {}).map(([key, item]) => ({ item, idx: key }));

  const candidates = list
    .map(({ item, idx }) => {
      if (item == null) return null;

      const isObj = typeof item === 'object';
      const label = isObj
        ? String(item.label || item.name || item.title || item.text || item.desc || '').toLowerCase()
        : String(item).toLowerCase();
      const mime = isObj ? String(item.mimeType || item.mime || item.type || '').toLowerCase() : '';
      const ext = isObj ? String(item.ext || item.container || item.format || '').toLowerCase() : '';
      const vcodec = isObj ? String(item.vcodec || '').toLowerCase() : '';
      const combined = `${label} ${mime} ${ext}`;

      const isVideo = /\b(144|240|360|480|720|1080|1440|2160)p\b/i.test(combined) ||
        (isObj && item.media === 'video');

      const isAudio =
        !isVideo && (
          mime.startsWith('audio') ||
          (isObj && (item.media === 'audio' || item.kind === 'audio' || item.audioOnly === true)) ||
          vcodec === 'none' ||
          /\baudio\b|\bm4a\b|\bopus\b|\bmp3\b|\baac\b|\bogg\b/i.test(combined)
        );

      if (!isAudio) return null;

      const formatId = isObj
        ? (item.index ?? item.formatId ?? item.id ?? item.itag ?? idx)
        : idx;

      let bitrate = isObj ? Number(item.bitrate || item.abr || item.averageBitrate || 0) : 0;
      if (!bitrate) {
        const m = combined.match(/(\d+(?:\.\d+)?)\s*k(?:bps)?\b/i);
        if (m) bitrate = parseFloat(m[1]);
      }

      const isM4a = mime.includes('mp4') || ext === 'm4a' || /\bm4a\b/i.test(combined);
      // Prefer m4a for widest browser/iOS compatibility, then highest bitrate
      const score = (isM4a ? 100000 : 0) + bitrate * 10;
      return { formatId, score, item };
    })
    .filter(Boolean);

  if (!candidates.length) {
    console.error('[pickBestAudioFormat] No audio match in payload:', JSON.stringify(formats).slice(0, 500));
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
  if (cached && Date.now() < cached.expiresAt) return cached;

  const { jobId, formats } = await openRipSSE(youtubeUrl);
  if (!jobId) throw new Error('Failed to extract jobId from SSE start event');
  const bestAudio = pickBestAudioFormat(formats);
  const fmtData = await requestJson(`${BASE_URL}/format/${jobId}/${bestAudio.formatId}`, 'POST');
  if (fmtData.media && fmtData.media !== 'audio') {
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

// Direct-first stream (0 proxy bandwidth); proxy fallback only on 401/403.
function pipeAudioStream(targetUrl, clientReq, clientRes, redirectsLeft = 3, useProxy = false) {
  const parsed = new URL(targetUrl);
  const lib = parsed.protocol === 'https:' ? https : http;
  const headers = getBaseHeaders();
  if (clientReq.headers.range) headers.Range = clientReq.headers.range;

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
        console.log('[Stream] Direct got', upstreamRes.statusCode, '— retrying via proxy');
        return pipeAudioStream(targetUrl, clientReq, clientRes, redirectsLeft, true);
      }
      for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
        if (upstreamRes.headers[key]) clientRes.setHeader(key, upstreamRes.headers[key]);
      }
      clientRes.status(upstreamRes.statusCode || 200);
      upstreamRes.pipe(clientRes);
    }
  );
  upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Upstream stream timed out')));
  upstreamReq.on('error', (err) => {
    if (!clientRes.headersSent) clientRes.status(502).json({ ok: false, error: err.message });
    else clientRes.end();
  });
  clientReq.on('close', () => upstreamReq.destroy());
  upstreamReq.end();
}

// ---- ROUTES ----
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    hasClearance: Boolean(clearanceCookie),
    clearanceUpdatedAt,
    usingProxy: Boolean(activeProxyUrl),
    workerRouting: Boolean(WORKER_URL),
    cachedJobs: jobCache.size,
  });
});

app.post('/admin/clearance', (req, res) => {
  if (ADMIN_SECRET && req.headers['x-admin-secret'] !== ADMIN_SECRET) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  const { clearance, proxyUrl, userAgent } = req.body || {};
  if (!clearance || typeof clearance !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing clearance string' });
  }
  clearanceCookie = clearance.trim();
  if (proxyUrl && typeof proxyUrl === 'string') activeProxyUrl = proxyUrl.trim();
  if (userAgent && typeof userAgent === 'string') activeUA = userAgent.trim();
  clearanceUpdatedAt = new Date().toISOString();
  jobCache.clear();
  console.log(`[Admin] Updated clearance + proxy + UA at ${clearanceUpdatedAt}`);
  res.json({ ok: true, clearanceUpdatedAt, usingProxy: Boolean(activeProxyUrl) });
});

app.get('/admin/clearance', (req, res) => {
  if (ADMIN_SECRET && req.headers['x-admin-secret'] !== ADMIN_SECRET) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  res.json({
    ok: true,
    clearance: clearanceCookie,
    proxyUrl: activeProxyUrl,
    userAgent: activeUA,
    clearanceUpdatedAt,
  });
});

app.get('/resolve', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ ok: false, error: 'Missing ?url= parameter' });
  try {
    const result = await resolveAudio(String(url));
    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    const renderStream = `${proto}://${host}/stream/${result.jobId}`;
    res.json({
      ok: true,
      jobId: result.jobId,
      filename: result.filename,
      size: result.size,
      streamUrl: buildWorkerUrl(result.jobId) || renderStream,
      fallbackStreamUrl: renderStream,
    });
  } catch (err) {
    const expired = err.code === 'CLEARANCE_EXPIRED' || err.code === 'CLEARANCE_MISSING' || err.message.includes('Human check');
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
    const workerStream = buildWorkerUrl(result.jobId);
    if (workerStream) return res.redirect(302, workerStream);
    pipeAudioStream(result.downloadUrl, req, res);
  } catch (err) {
    const expired = err.code === 'CLEARANCE_EXPIRED' || err.code === 'CLEARANCE_MISSING' || err.message.includes('Human check');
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