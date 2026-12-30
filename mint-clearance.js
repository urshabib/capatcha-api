const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

const RENDER_URL = process.env.RENDER_URL;
const WORKER_URL = (process.env.WORKER_URL || '').trim().replace(/\/+$/, '');
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const WEBSHARE_API_KEY = process.env.WEBSHARE_API_KEY || '';
const WEBSHARE_PROXY_URL = (process.env.WEBSHARE_PROXY_URL || '').trim();
const MAX_PROXIES = parseInt(process.env.MAX_PROXIES || '8', 10);
const FORCE_MINT = /^(1|true|yes)$/i.test(process.env.FORCE_MINT || '');
const MINT_CONCURRENCY = parseInt(process.env.MINT_CONCURRENCY || '3', 10);

const TARGET = 'https://anything.rip/';
const TEST_YT = 'https://youtu.be/pCa9_1ARPgs';
const RUN_BUDGET_MS = 12 * 60 * 1000;
const FREE_BATCH_SIZE = 200;
const MAX_COOKIE_AGE_MS = 7 * 60 * 1000;

process.on('unhandledRejection', (e) => console.error('Unhandled:', e?.message || e));

const safeLog = (p) => p.replace(/:\/\/[^@]+@/, '://***@');

// ---- Webshare sticky proxy list ----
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

// ---- Free proxy sources (frequently validated HTTP/HTTPS feeds) ----
const FREE_PROXY_FEEDS = [
  'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text&timeout=5000',
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt',
  'https://vakhov.github.io/fresh-proxy-list/http.txt',
  'https://vakhov.github.io/fresh-proxy-list/https.txt',
  'https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/http.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
];

async function fetchAllFreeProxies() {
  const set = new Set();
  await Promise.allSettled(
    FREE_PROXY_FEEDS.map(async (url) => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) return;
        const text = await res.text();
        for (let line of text.split(/\r?\n/)) {
          line = line.trim();
          if (!line || line.startsWith('#')) continue;
          if (!line.startsWith('http://') && !line.startsWith('https://')) {
            line = `http://${line}`;
          }
          try {
            new URL(line);
            set.add(line);
          } catch {}
        }
      } catch {}
    })
  );
  return [...set].sort(() => Math.random() - 0.5);
}

function testHttpProxy(proxyUrl, timeoutMs = 4500) {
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
        hostname: 'anything.rip',
        port: 443,
        path: '/',
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0' },
        agent,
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
    const results = await Promise.all(batch.map((p) => testHttpProxy(p, 4500)));
    for (const r of results) if (r) working.push(r);
  }
  working.sort((a, b) => a.ms - b.ms);
  return working.map((w) => w.proxyUrl);
}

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

async function mintWithProxy(proxyUrl, shouldAbort = () => false) {
  if (shouldAbort()) return null;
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
    await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 25000 });
    if (shouldAbort()) return null;

    const html = await page.content();
    if (/access denied|you have been blocked|cf-error-details/i.test(html)) {
      console.log(`⛔ Cloudflare hard-blocked ${safeLog(proxyUrl)} — skipping.`);
      return null;
    }
    const input = page.locator('#_08e130, textarea, input[type="url"], input[type="text"]').first();
    await input.waitFor({ state: 'visible', timeout: 15000 });
    await input.fill(TEST_YT);
    await page.waitForTimeout(1000);
    await page.locator('button[type="submit"], form button').first().click();

    const deadline = Date.now() + 28000;
    while (Date.now() < deadline && !shouldAbort()) {
      const cookies = await context.cookies(TARGET);
      const found = cookies.find((c) => c.name === 'clearance' && c.value);
      if (found) {
        const userAgent = await page.evaluate(() => navigator.userAgent);
        console.log(`🍪 Cookie minted via ${safeLog(proxyUrl)}. UA: ${userAgent}`);
        return { clearance: found.value, userAgent };
      }
      await clickTurnstile(page);
      await page.waitForTimeout(1500);
    }
    if (!shouldAbort()) console.log(`⏱️ No clearance cookie within 28s on ${safeLog(proxyUrl)}.`);
    return null;
  } catch (err) {
    if (!shouldAbort()) console.log(`⚠️ Browser failed (${safeLog(proxyUrl)}): ${(err.message || '').slice(0, 120)}`);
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
    const timer = setTimeout(() => done(false, 'verify timeout'), 15000);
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

async function pushRender(payload) {
  const res = await fetch(RENDER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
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

async function mintBatchConcurrently(proxies, started) {
  let idx = 0;
  let winner = null;
  const shouldAbort = () => Boolean(winner) || Date.now() - started >= RUN_BUDGET_MS;

  const worker = async () => {
    while (!shouldAbort()) {
      const i = idx++;
      if (i >= proxies.length) break;
      const proxyUrl = proxies[i];
      console.log(`\n[${i + 1}/${proxies.length}] Trying ${safeLog(proxyUrl)}...`);
      const minted = await mintWithProxy(proxyUrl, shouldAbort);
      if (!minted || shouldAbort()) continue;

      const check = await verifyClearance(proxyUrl, minted.clearance, minted.userAgent);
      if (check.ok) {
        if (!winner) {
          winner = { clearance: minted.clearance, proxyUrl, userAgent: minted.userAgent };
        }
        return;
      }
      console.log(`❌ Verification failed for ${safeLog(proxyUrl)} (${check.why}).`);
    }
  };

  await Promise.all(Array.from({ length: Math.min(MINT_CONCURRENCY, proxies.length) }, worker));
  return winner;
}

async function run() {
  if (!RENDER_URL || !ADMIN_SECRET) throw new Error('Missing RENDER_URL or ADMIN_SECRET');
  const started = Date.now();

  // 1) VALIDATE FIRST — only skip if not forced AND cookie is fresh AND still alive.
  if (!FORCE_MINT) {
    try {
      const cur = await fetch(RENDER_URL, {
        headers: { 'x-admin-secret': ADMIN_SECRET },
        signal: AbortSignal.timeout(15000),
      });
      if (cur.ok) {
        const state = await cur.json();
        const ageMs = state.clearanceUpdatedAt ? Date.now() - Date.parse(state.clearanceUpdatedAt) : Infinity;
        if (state.clearance && state.proxyUrl && ageMs < MAX_COOKIE_AGE_MS) {
          console.log(`🔎 Checking existing cookie (${Math.round(ageMs / 60000)}m old)...`);
          const check = await verifyClearance(state.proxyUrl, state.clearance, state.userAgent);
          if (check.ok) {
            await pushWorker({ clearance: state.clearance, proxyUrl: state.proxyUrl, userAgent: state.userAgent });
            console.log('✅ Existing cookie still fresh & valid — skipped minting. Done.');
            process.exit(0);
          }
          console.log(`⚠️ Existing cookie dead (${check.why}) — minting a fresh one.`);
        } else {
          console.log('⏰ Cookie missing or stale — minting a fresh one.');
        }
      }
    } catch (e) {
      console.log('Could not fetch current state:', e.message, '— minting fresh.');
    }
  } else {
    console.log('⚡ FORCE_MINT enabled — minting a fresh cookie.');
  }

  // 2) Try Webshare first
  if (WEBSHARE_API_KEY || WEBSHARE_PROXY_URL) {
    let proxies = [];
    try {
      if (WEBSHARE_API_KEY) {
        proxies = await fetchWebshareProxies();
        console.log(`📦 Webshare: ${proxies.length} valid sticky proxies loaded.`);
      }
    } catch (e) {
      console.log('⚠️ Webshare API failed:', e.message);
    }
    if (WEBSHARE_PROXY_URL) proxies.unshift(WEBSHARE_PROXY_URL);
    proxies = proxies.sort(() => Math.random() - 0.5).slice(0, MAX_PROXIES);

    if (proxies.length) {
      const winner = await mintBatchConcurrently(proxies, started);
      if (winner) {
        console.log('✅ Verified Webshare proxy. Pushing to services...');
        await pushRender(winner);
        await pushWorker(winner);
        console.log('🎉 Done.');
        process.exit(0);
      }
    }
    console.log('⚠️ All Webshare proxies failed. Falling back to free proxies...');
  }

  // 3) Free proxy fallback — test 200 at a time, mint concurrently with working ones
  const allFreeProxies = await fetchAllFreeProxies();
  console.log(`🆓 Loaded ${allFreeProxies.length} unique free proxies total.`);

  let offset = 0;
  let round = 1;
  while (offset < allFreeProxies.length && Date.now() - started < RUN_BUDGET_MS) {
    const chunk = allFreeProxies.slice(offset, offset + FREE_BATCH_SIZE);
    offset += FREE_BATCH_SIZE;
    console.log(`\n🔄 Free proxy round ${round++} (testing ${chunk.length} proxies, ${allFreeProxies.length - offset} remaining)...`);

    const workingFree = await findWorkingHttpProxies(chunk);
    console.log(`✅ Found ${workingFree.length} working HTTP proxies in this batch.`);

    if (!workingFree.length) continue;

    const winner = await mintBatchConcurrently(workingFree, started);
    if (winner) {
      console.log('✅ Verified free proxy. Pushing to services...');
      await pushRender(winner);
      await pushWorker(winner);
      console.log('🎉 Done with free proxy.');
      process.exit(0);
    }
  }

  throw new Error('All proxies (Webshare + free) failed or run budget exhausted.');
}

run().catch((err) => { console.error('❌ Failed:', err.message); process.exit(1); });
