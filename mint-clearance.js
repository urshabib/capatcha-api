const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

const RENDER_URL = process.env.RENDER_URL;
const WORKER_URL = (process.env.WORKER_URL || '').trim().replace(/\/+$/, '');
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const WEBSHARE_API_KEY = process.env.WEBSHARE_API_KEY || '';
const WEBSHARE_PROXY_URL = (process.env.WEBSHARE_PROXY_URL || '').trim();
const MAX_PROXIES = parseInt(process.env.MAX_PROXIES || '8', 10);
const FREE_CHUNK = parseInt(process.env.FREE_CHUNK || '200', 10);
const FREE_ROUNDS = parseInt(process.env.FREE_ROUNDS || '3', 10);

const TARGET = 'https://anything.rip/';
const TEST_YT = 'https://youtu.be/pCa9_1ARPgs';
const RUN_BUDGET_MS = 22 * 60 * 1000;
const DEADLINE = Date.now() + RUN_BUDGET_MS;

process.on('unhandledRejection', (e) => console.error('Unhandled:', e?.message || e));
const safeLog = (p) => p.replace(/:\/\/[^@]+@/, '://***@');
const timeLeft = () => Date.now() < DEADLINE;

async function fetchWebshareProxies() {
  const out = [];
  let url = 'https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=1&page_size=100';
  while (url && out.length < 250) {
    const res = await fetch(url, {
      headers: { Authorization: `Token ${WEBSHARE_API_KEY}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Webshare API HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    for (const p of data.results || []) {
      if (p.valid === false) continue;
      out.push(`http://${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@${p.proxy_address}:${p.port}`);
    }
    url = data.next;
  }
  return out;
}

const FREE_PROXY_FEEDS = [
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
];

// returns the FULL shuffled list (no slicing here — chunking happens in the fallback loop)
async function fetchFreeProxies() {
  const set = new Set();
  for (const url of FREE_PROXY_FEEDS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const text = await res.text();
      for (let line of text.split(/\r?\n/)) {
        line = line.trim();
        if (!line) continue;
        if (!line.startsWith('http://') && !line.startsWith('https://')) line = `http://${line}`;
        try { new URL(line); set.add(line); } catch {}
      }
    } catch {}
  }
  const arr = [...set];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function testHttpProxy(proxyUrl, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const agent = new HttpsProxyAgent(proxyUrl);
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      try { agent.destroy(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    let req;
    try {
      req = https.request({
        hostname: 'anything.rip', port: 443, path: '/', method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0' }, agent,
      }, (res) => {
        res.resume();
        done(res.statusCode >= 200 && res.statusCode < 400 ? { proxyUrl, ms: Date.now() - start } : null);
      });
      req.on('error', () => done(null));
      req.end();
    } catch { done(null); }
  });
}

async function findWorkingHttpProxies(proxiesToTest) {
  console.log(`🔎 Testing ${proxiesToTest.length} free proxies for HTTP connectivity...`);
  const working = [];
  for (let i = 0; i < proxiesToTest.length; i += 50) {
    const batch = proxiesToTest.slice(i, i + 50);
    const results = await Promise.all(batch.map((p) => testHttpProxy(p, 6000)));
    for (const r of results) if (r) working.push(r);
  }
  working.sort((a, b) => a.ms - b.ms);
  console.log(`   → ${working.length} alive`);
  return working.map((w) => w.proxyUrl);
}

/* ===== UNTOUCHED MINTING LOGIC ===== */
function parseProxyForChrome(proxyUrl) {
  const u = new URL(proxyUrl);
  const cfg = { server: `${u.hostname}:${u.port}` };
  if (u.username) cfg.username = decodeURIComponent(u.username);
  if (u.password) cfg.password = decodeURIComponent(u.password);
  return cfg;
}

async function clickTurnstile(page) {
  for (const frame of page.frames()) {
    if (!frame.url().includes('challenges.cloudflare.com')) continue;
    try {
      const el = await frame.frameElement();
      const box = await el.boundingBox();
      if (!box || box.width === 0) continue;
      await page.mouse.click(box.x + 30, box.y + box.height / 2);
      return true;
    } catch {}
  }
  return false;
}

async function mintWithProxy(proxyUrl) {
  console.log(`\n🔐 Minting via ${safeLog(proxyUrl)}`);
  const browser = await chromium.launch({
    headless: false,
    channel: 'chrome',
    proxy: parseProxyForChrome(proxyUrl),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });

  await context.route('**/*', (route) => {
    const t = route.request().resourceType();
    if (['image', 'media', 'font'].includes(t)) return route.abort();
    return route.continue();
  });

  const page = await context.newPage();
  try {
    await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const html = await page.content();
    if (/access denied|you have been blocked|cf-error-details/i.test(html)) {
      console.log('⛔ Cloudflare hard-blocked this IP — skipping.');
      return null;
    }
    const input = page.locator('#_08e130, textarea, input[type="url"], input[type="text"]').first();
    await input.waitFor({ state: 'visible', timeout: 20000 });
    await input.fill(TEST_YT);
    await page.waitForTimeout(1200);
    await page.locator('button[type="submit"], form button').first().click();

    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const cookies = await context.cookies(TARGET);
      const found = cookies.find((c) => c.name === 'clearance' && c.value);
      if (found) {
        const userAgent = await page.evaluate(() => navigator.userAgent);
        console.log('🍪 Cookie minted. UA:', userAgent);
        return { clearance: found.value, userAgent };
      }
      await clickTurnstile(page);
      await page.waitForTimeout(1500);
    }
    console.log('⏱️ No clearance cookie within 60s on this IP.');
    return null;
  } catch (err) {
    console.log(`⚠️ Browser failed: ${(err.message || '').slice(0, 120)}`);
    return null;
  } finally {
    await browser.close().catch(() => {});
  }
}

function verifyClearance(proxyUrl, clearance, userAgent) {
  return new Promise((resolve) => {
    const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
    let settled = false;
    let req;
    const done = (ok, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      try { agent && agent.destroy(); } catch {}
      resolve({ ok, why });
    };
    const timer = setTimeout(() => done(false, 'verify timeout'), 20000);
    try {
      req = https.request({
        hostname: 'anything.rip',
        port: 443,
        path: `/rip?url=${encodeURIComponent(TEST_YT)}`,
        method: 'GET',
        headers: {
          'User-Agent': userAgent,
          Accept: 'text/event-stream',
          Referer: TARGET,
          Cookie: `clearance=${clearance}`,
          'Accept-Encoding': 'identity',
        },
        agent,
      }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return done(false, `HTTP ${res.statusCode}`); }
        const ct = res.headers['content-type'] || '';
        if (!ct.includes('text/event-stream')) { res.resume(); return done(false, `content-type: ${ct}`); }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { buf += c; if (buf.includes('event:')) done(true, 'SSE OK'); });
        res.on('end', () => done(false, 'stream ended early'));
        res.on('error', () => done(false, 'response error'));
      });
      req.on('error', (e) => done(false, e.message));
      req.end();
    } catch (e) { done(false, e.message); }
  });
}
/* ===== END UNTOUCHED ===== */

async function pushRender(payload) {
  const res = await fetch(RENDER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45000),
  });
  const text = await res.text();
  console.log(`🚀 Render (${res.status}): ${text.slice(0, 200)}`);
  if (!res.ok) throw new Error(`Render rejected update: HTTP ${res.status}`);
}

async function pushWorker(payload) {
  if (!WORKER_URL) return;
  try {
    const r = await fetch(WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    console.log(`☁️ Worker (${r.status}): ${(await r.text()).slice(0, 200)}`);
  } catch (e) { console.log('Worker push failed (non-fatal):', e.message); }
}

async function tryProxy(proxyUrl) {
  const minted = await mintWithProxy(proxyUrl);
  if (!minted) return null;
  console.log('🔎 Verifying through same proxy + UA...');
  const check = await verifyClearance(proxyUrl, minted.clearance, minted.userAgent);
  if (!check.ok) {
    console.log(`❌ Verification failed (${check.why}) — not pushing.`);
    return null;
  }
  return { clearance: minted.clearance, proxyUrl, userAgent: minted.userAgent };
}

async function run() {
  if (!RENDER_URL || !ADMIN_SECRET) throw new Error('Missing RENDER_URL or ADMIN_SECRET');

  // ALWAYS mint fresh — no "still valid" skip.
  let payload = null;

  // 1) Webshare
  if (WEBSHARE_API_KEY || WEBSHARE_PROXY_URL) {
    let proxies = [];
    try {
      if (WEBSHARE_API_KEY) {
        proxies = await fetchWebshareProxies();
        console.log(`📦 Webshare: ${proxies.length} sticky proxies.`);
      }
    } catch (e) { console.log('Webshare list failed:', e.message); }
    if (WEBSHARE_PROXY_URL) proxies.unshift(WEBSHARE_PROXY_URL);
    proxies = proxies.sort(() => Math.random() - 0.5).slice(0, MAX_PROXIES);

    for (const p of proxies) {
      if (!timeLeft()) break;
      payload = await tryProxy(p);
      if (payload) break;
    }
    if (!payload) console.log('⚠️ Webshare exhausted → free proxies.');
  }

  // 2) Free proxies: 200 at a time, next 200 on failure, re-fetch rounds until it works
  if (!payload) {
    const tried = new Set();
    for (let round = 1; round <= FREE_ROUNDS && !payload && timeLeft(); round++) {
      const all = (await fetchFreeProxies()).filter((p) => !tried.has(p));
      console.log(`\n🆓 ROUND ${round}: ${all.length} untried free proxies`);
      if (!all.length) continue;

      for (let i = 0; i < all.length && !payload && timeLeft(); i += FREE_CHUNK) {
        const chunk = all.slice(i, i + FREE_CHUNK);
        chunk.forEach((p) => tried.add(p));
        console.log(`\n📦 Chunk ${Math.floor(i / FREE_CHUNK) + 1} (${chunk.length} proxies)`);
        const alive = await findWorkingHttpProxies(chunk);
        for (const p of alive) {
          if (!timeLeft()) break;
          payload = await tryProxy(p);
          if (payload) break;
        }
        if (!payload) console.log('→ chunk failed, pulling next 200...');
      }
    }
  }

  if (!payload) throw new Error('All proxies (Webshare + free) failed.');

  console.log('✅ Verified. Pushing...');
  await pushRender(payload);
  await pushWorker(payload);
  console.log('🎉 Done.');
  process.exit(0);
}

run().catch((err) => { console.error('❌ Failed:', err.message); process.exit(1); });