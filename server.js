'use strict';
const express = require('express');
const https = require('https');
const http = require('http');
const { HttpsProxyAgent } = require('https-proxy-agent');

const app = express();
app.use(express.json({ limit: '256kb' }));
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
const BASE_HOST = 'anything.rip';
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';
const WORKER_URL = (process.env.WORKER_URL || '').trim().replace(/\/+$/, '');
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

let clearanceCookie = (process.env.ANYTHINGRIP_CLEARANCE || '').trim();
let activeProxyUrl = (process.env.PROXY_URL || '').trim();
let activeUA = (process.env.ANYTHINGRIP_UA || DEFAULT_UA).trim();
let clearanceUpdatedAt = clearanceCookie ? new Date().toISOString() : null;
let directDead = false;

const jobCache = new Map();
const inflight = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of jobCache) if (v.expiresAt <= now) jobCache.delete(k);
}, 60000).unref();

function getAgent() {
  return activeProxyUrl ? new HttpsProxyAgent(activeProxyUrl) : undefined;
}

function clientHints() {
  const m = activeUA.match(/Chrome\/(\d+)/);
  const v = m ? m[1] : '158';
  const platform = /Windows/i.test(activeUA) ? '"Windows"' : /Mac/i.test(activeUA) ? '"macOS"' : '"Linux"';
  return {
    'Sec-CH-UA': `"Chromium";v="${v}", "Not.A/Brand";v="24"`,
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': platform,
    'Accept-Language': 'en-US,en;q=0.9',
  };
}

function getBaseHeaders(extra = {}) {
  return {
    'User-Agent': activeUA,
    Referer: `${BASE_URL}/`,
    Cookie: `clearance=${clearanceCookie}`,
    'Accept-Encoding': 'identity',
    ...clientHints(),
    ...extra,
  };
}

function requestJson(url, method = 'GET', extraHeaders = {}, useProxy = directDead) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    let settled = false;
    let req;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      done(new Error('Request timed out'));
    }, 20000);

    req = https.request({
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method,
      headers: getBaseHeaders(extraHeaders),
      agent: useProxy ? getAgent() : undefined,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('error', (e) => done(e));
      res.on('end', () => {
        if ((res.statusCode === 401 || res.statusCode === 403) && !useProxy && activeProxyUrl) {
          settled = true;
          clearTimeout(timer);
          directDead = true;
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
    });
    req.on('error', (e) => done(e));
    req.end();
  });
}

function openRipSSE(youtubeUrl, useProxy = directDead) {
  return new Promise((resolve, reject) => {
    const sseUrl = new URL(`${BASE_URL}/rip?url=${encodeURIComponent(youtubeUrl)}`);
    let settled = false;
    let req;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      if (err) reject(err); else resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('SSE /rip timed out')), 60000);

    req = https.request({
      hostname: sseUrl.hostname,
      port: 443,
      path: sseUrl.pathname + sseUrl.search,
      method: 'GET',
      headers: getBaseHeaders({ Accept: 'text/event-stream', 'Cache-Control': 'no-cache' }),
      agent: useProxy ? getAgent() : undefined,
    }, (res) => {
      if ((res.statusCode === 401 || res.statusCode === 403) && !useProxy && activeProxyUrl) {
        res.resume();
        settled = true;
        clearTimeout(timer);
        directDead = true;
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
      res.on('error', (e) => finish(e));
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
              jobId = (parsed && typeof parsed === 'object') ? (parsed.id || parsed.jobId) : parsed;
            } else if (currentEvent === 'ready') {
              if (!jobId && parsed && typeof parsed === 'object') jobId = parsed.id || (parsed.ready && parsed.ready.id);
            } else if (currentEvent === 'formats') {
              return finish(null, { jobId, formats: parsed });
            } else if (currentEvent === 'fail' || currentEvent === 'error') {
              return finish(new Error(`Rip failed: ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed).slice(0, 200)}`));
            }
          }
        }
      });
      res.on('end', () => finish(new Error('SSE ended before formats event')));
    });
    req.on('error', (e) => finish(e));
    req.end();
  });
}

// ---- FORMAT PICKING (schema-agnostic + server-verified) ----
function normalizeFormats(formats) {
  if (!formats) return [];
  if (Array.isArray(formats)) return formats.map((item, idx) => ({ idx, item }));
  if (Array.isArray(formats.formats)) return formats.formats.map((item, idx) => ({ idx, item }));
  if (typeof formats === 'object') {
    return Object.keys(formats).map((k) => ({ idx: /^\d+$/.test(k) ? Number(k) : k, item: formats[k] }));
  }
  return [];
}

function scoreAudio(entry) {
  const it = entry.item;
  if (it == null) return null;

  if (typeof it === 'string') {
    if (!/\baudio\b|m4a|opus|mp3|aac/i.test(it)) return null;
    const br = it.match(/\((\d+)\s*k\)/i);
    return (/(m4a|aac|mp4a)/i.test(it) ? 1e9 : 0) + (br ? Number(br[1]) * 1000 : 0);
  }
  if (typeof it !== 'object') return null;

  const strings = Object.values(it).filter((v) => typeof v === 'string').join(' ').toLowerCase();
  const media = String(it.media || it.type || it.kind || '').toLowerCase();
  const mime = String(it.mimeType || it.mime || it.contentType || '').toLowerCase();
  const isAudio =
    media === 'audio' ||
    mime.startsWith('audio') ||
    /\baudio\b/.test(strings) ||
    (it.vcodec === 'none' && it.acodec && it.acodec !== 'none');
  if (!isAudio) return null;

  let bitrate = Number(it.bitrate || it.abr || it.tbr || it.bandwidth || 0) || 0;
  if (!bitrate) {
    const br = strings.match(/\((\d+)\s*k\)/i);
    if (br) bitrate = Number(br[1]);
  }
  const preferM4a = /(m4a|mp4a|aac|mp4)/i.test(strings) || mime.includes('mp4');
  return (preferM4a ? 1e9 : 0) + bitrate * 1000;
}

async function selectAudioFormat(jobId, formats) {
  const entries = normalizeFormats(formats);
  if (!entries.length) throw new Error('Empty formats payload');

  const candidates = entries
    .map((e) => ({ idx: e.idx, score: scoreAudio(e) }))
    .filter((e) => e.score !== null)
    .sort((a, b) => b.score - a.score);

  const tried = new Set();
  const attempt = async (idx) => {
    tried.add(String(idx));
    try {
      const r = await requestJson(`${BASE_URL}/format/${jobId}/${idx}`, 'POST', { Origin: BASE_URL });
      if (r && r.media === 'audio') return { idx, info: r };
    } catch (e) {
      console.log(`[format ${idx}] ${e.message}`);
    }
    return null;
  };

  for (const c of candidates) {
    const hit = await attempt(c.idx);
    if (hit) return hit;
  }

  // Self-correcting fallback: ask the server about every index (audio is usually last).
  console.log('[format] no schema match — probing indices directly');
  const order = entries.map((e) => e.idx).reverse().slice(0, 30);
  for (const idx of order) {
    if (tried.has(String(idx))) continue;
    const hit = await attempt(idx);
    if (hit) return hit;
  }
  throw new Error('No audio-only format available');
}

async function resolveAudio(youtubeUrl) {
  if (!clearanceCookie) {
    const err = new Error('No clearance cookie set. Push one to POST /admin/clearance.');
    err.code = 'CLEARANCE_MISSING';
    throw err;
  }
  const cached = jobCache.get(youtubeUrl);
  if (cached && Date.now() < cached.expiresAt) return cached;
  if (inflight.has(youtubeUrl)) return inflight.get(youtubeUrl);

  const task = (async () => {
    const { jobId, formats } = await openRipSSE(youtubeUrl);
    if (!jobId) throw new Error('Failed to extract jobId from SSE');
    console.log('[formats]', JSON.stringify(formats).slice(0, 600));
    const picked = await selectAudioFormat(jobId, formats);
    console.log(`[picked] index=${picked.idx} ${picked.info.filename}`);
    const entry = {
      jobId,
      formatIndex: picked.idx,
      filename: picked.info.filename || `${jobId}.m4a`,
      size: picked.info.total || null,
      downloadUrl: `${BASE_URL}/dl/${jobId}`,
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
    jobCache.set(youtubeUrl, entry);
    return entry;
  })();

  inflight.set(youtubeUrl, task);
  try { return await task; } finally { inflight.delete(youtubeUrl); }
}

function pipeAudioStream(targetUrl, clientReq, clientRes, redirectsLeft = 3, useProxy = directDead) {
  const parsed = new URL(targetUrl);
  const lib = parsed.protocol === 'https:' ? https : http;
  const sameSite = parsed.hostname === BASE_HOST;
  const headers = sameSite ? getBaseHeaders() : { 'User-Agent': activeUA, 'Accept-Encoding': 'identity' };
  if (clientReq.headers.range) headers.Range = clientReq.headers.range;

  const upstreamReq = lib.request({
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.pathname + parsed.search,
    method: 'GET',
    headers,
    agent: useProxy && parsed.protocol === 'https:' ? getAgent() : undefined,
    timeout: 30000,
  }, (upstreamRes) => {
    if ([301, 302, 307, 308].includes(upstreamRes.statusCode) && upstreamRes.headers.location && redirectsLeft > 0) {
      upstreamRes.resume();
      const nextUrl = new URL(upstreamRes.headers.location, targetUrl).toString();
      return pipeAudioStream(nextUrl, clientReq, clientRes, redirectsLeft - 1, useProxy);
    }
    if ((upstreamRes.statusCode === 401 || upstreamRes.statusCode === 403) && !useProxy && activeProxyUrl) {
      upstreamRes.resume();
      directDead = true;
      return pipeAudioStream(targetUrl, clientReq, clientRes, redirectsLeft, true);
    }
    upstreamRes.on('error', () => {
      if (!clientRes.headersSent) clientRes.status(502).json({ ok: false, error: 'upstream stream error' });
      else clientRes.end();
    });
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
      if (upstreamRes.headers[key]) clientRes.setHeader(key, upstreamRes.headers[key]);
    }
    clientRes.status(upstreamRes.statusCode || 200);
    upstreamRes.pipe(clientRes);
  });

  upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Upstream stream timed out')));
  upstreamReq.on('error', (err) => {
    if (!clientRes.headersSent) clientRes.status(502).json({ ok: false, error: err.message });
    else clientRes.end();
  });
  clientRes.on('close', () => upstreamReq.destroy());
  upstreamReq.end();
}

// ---- ROUTES ----
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    hasClearance: Boolean(clearanceCookie),
    clearanceUpdatedAt,
    usingProxy: Boolean(activeProxyUrl),
    directDead,
    workerRouting: Boolean(WORKER_URL),
    ua: activeUA,
    cachedJobs: jobCache.size,
  });
});

function adminGuard(req, res) {
  if (!ADMIN_SECRET || req.headers['x-admin-secret'] !== ADMIN_SECRET) {
    res.status(401).json({ ok: false, error: 'Unauthorized' });
    return false;
  }
  return true;
}

app.post('/admin/clearance', (req, res) => {
  if (!adminGuard(req, res)) return;
  const { clearance, proxyUrl, userAgent } = req.body || {};
  if (!clearance || typeof clearance !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing clearance string' });
  }
  clearanceCookie = clearance.trim();
  if (proxyUrl && typeof proxyUrl === 'string') activeProxyUrl = proxyUrl.trim();
  if (userAgent && typeof userAgent === 'string') activeUA = userAgent.trim();
  clearanceUpdatedAt = new Date().toISOString();
  directDead = false;
  jobCache.clear();
  console.log(`[admin] updated at ${clearanceUpdatedAt}`);
  res.json({ ok: true, clearanceUpdatedAt, usingProxy: Boolean(activeProxyUrl) });
});

app.get('/admin/clearance', (req, res) => {
  if (!adminGuard(req, res)) return;
  res.json({ ok: true, clearance: clearanceCookie, proxyUrl: activeProxyUrl, userAgent: activeUA, clearanceUpdatedAt });
});

app.get('/resolve', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ ok: false, error: 'Missing ?url= parameter' });
  try {
    const result = await resolveAudio(String(url));
    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    const renderStream = `${proto}://${req.get('host')}/stream/${result.jobId}`;
    res.json({
      ok: true,
      jobId: result.jobId,
      filename: result.filename,
      size: result.size,
      streamUrl: WORKER_URL ? `${WORKER_URL}/dl/${result.jobId}` : renderStream,
      fallbackStreamUrl: renderStream,
    });
  } catch (err) {
    const expired = err.code === 'CLEARANCE_EXPIRED' || err.code === 'CLEARANCE_MISSING';
    res.status(expired ? 401 : 500).json({
      ok: false,
      code: expired ? 'CLEARANCE_EXPIRED' : 'RESOLVE_FAILED',
      error: err.message,
    });
  }
});

app.get('/stream/:jobId', (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9]+$/i.test(jobId)) return res.status(400).json({ ok: false, error: 'Invalid jobId' });
  pipeAudioStream(`${BASE_URL}/dl/${jobId}`, req, res);
});

app.get('/stream', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ ok: false, error: 'Missing ?url= parameter' });
  try {
    const result = await resolveAudio(String(url));
    if (WORKER_URL) return res.redirect(302, `${WORKER_URL}/dl/${result.jobId}`);
    pipeAudioStream(result.downloadUrl, req, res);
  } catch (err) {
    const expired = err.code === 'CLEARANCE_EXPIRED' || err.code === 'CLEARANCE_MISSING';
    res.status(expired ? 401 : 500).json({
      ok: false,
      code: expired ? 'CLEARANCE_EXPIRED' : 'STREAM_FAILED',
      error: err.message,
    });
  }
});

app.listen(PORT, '0.0.0.0', () => console.log(`⚡ listening on ${PORT}`));