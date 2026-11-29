const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

const RENDER_URL = process.env.RENDER_URL;           // https://xxx.onrender.com/admin/clearance
const WORKER_URL = process.env.WORKER_URL || '';     // optional
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const WEBSHARE_API_KEY = process.env.WEBSHARE_API_KEY || '';
const WEBSHARE_PROXY_URL = (process.env.WEBSHARE_PROXY_URL || '').trim(); // optional single STICKY proxy
const MAX_PROXIES = parseInt(process.env.MAX_PROXIES || '8', 10);

const TARGET = 'https://anything.rip/';
const TEST_YT = 'https://youtu.be/pCa9_1ARPgs';
const RUN_BUDGET_MS = 12 * 60 * 1000;

process.on('unhandledRejection', (e) => console.error('Unhandled:', e?.message || e));

// ---------- Webshare proxy list (dedicated/sticky IPs, NOT rotating) ----------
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

function parseProxyForChrome(proxyUrl) {
  const u = new URL(proxyUrl);
  const cfg = { server: `${u.hostname}:${u.port}` };
  if (u.username) cfg.username = decodeURIComponent(u.username);
  if (u.password) cfg.password = decodeURIComponent(u.password);
  return cfg;
}

const safeLog = (p) => p.replace(/:\/\/[^@]+@/, '://***@');

// ---------- Turnstile: click the CHECKBOX (left side), not the center ----------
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

// ---------- Mint: headful (xvfb), NO UA override, capture the REAL UA ----------
async function mintWithProxy(proxyUrl) {
  console.log(`\n🔐 Minting via ${safeLog(proxyUrl)}`);
  const browser = await chromium.launch({
    headless: false, // xvfb-run in CI
    channel: 'chrome',
    proxy: parseProxyForChrome(proxyUrl),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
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
    console.log('⏱️ No clearance cookie within 60s (Turnstile did not pass on this IP).');
    return null;
  } catch (err) {
    console.log(`⚠️ Browser failed: ${(err.message || '').slice(0, 120)}`);
    return null;
  } finally {
    await browser.close().catch(() => {});
  }
}

// ---------- VERIFY through the SAME proxy + SAME UA before pushing ----------
function verifyClearance(proxyUrl, clearance, userAgent) {
  return new Promise((resolve) => {
    const agent = new HttpsProxyAgent(proxyUrl);
    let settled = false;
    let req;
    const done = (ok, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      try { agent.destroy(); } catch {}
      resolve({ ok, why });
    };
    const timer = setTimeout(() => done(false, 'verify timeout'), 20000);
    try {
      req = https.request(
        {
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
        },
        (res) => {
          if (res.statusCode !== 200) { res.resume(); return done(false, `HTTP ${res.statusCode}`); }
          const ct = res.headers['content-type'] || '';
          if (!ct.includes('text/event-stream')) { res.resume(); return done(false, `content-type: ${ct}`); }
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { buf += c; if (buf.includes('event:')) done(true, 'SSE OK'); });
          res.on('end', () => done(false, 'stream ended early'));
          res.on('error', () => done(false, 'response error'));
        }
      );
      req.on('error', (e) => done(false, e.message));
      req.end();
    } catch (e) { done(false, e.message); }
  });
}

// ---------- Push (Render required, Worker best-effort) ----------
async function pushToServices(payload) {
  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET };

  const res = await fetch(RENDER_URL, { method: 'POST', headers, body, signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  console.log(`🚀 Render (${res.status}): ${text.slice(0, 200)}`);
  if (!res.ok) throw new Error(`Render rejected update: HTTP ${res.status}`);

  if (WORKER_URL) {
    try {
      const r2 = await fetch(WORKER_URL, { method: 'POST', headers, body, signal: AbortSignal.timeout(20000) });
      console.log(`☁️ Worker (${r2.status}): ${(await r2.text()).slice(0, 200)}`);
    } catch (e) { console.log('Worker push failed (non-fatal):', e.message); }
  }
}

// ---------- Main ----------
async function run() {
  if (!RENDER_URL || !ADMIN_SECRET) throw new Error('Missing RENDER_URL or ADMIN_SECRET');
  if (!WEBSHARE_API_KEY && !WEBSHARE_PROXY_URL) throw new Error('Set WEBSHARE_API_KEY (recommended) or WEBSHARE_PROXY_URL');

  let proxies = [];
  if (WEBSHARE_API_KEY) {
    proxies = await fetchWebshareProxies();
    console.log(`📦 Webshare: ${proxies.length} valid sticky proxies loaded.`);
  }
  if (WEBSHARE_PROXY_URL) proxies.unshift(WEBSHARE_PROXY_URL);
  if (!proxies.length) throw new Error('Webshare returned no valid proxies.');

  // shuffle so you don't hammer the same IP every hour, cap attempts
  proxies = proxies.sort(() => Math.random() - 0.5).slice(0, MAX_PROXIES);

  const started = Date.now();
  for (const proxyUrl of proxies) {
    if (Date.now() - started > RUN_BUDGET_MS) { console.log('🕒 Run budget exhausted.'); break; }

    const minted = await mintWithProxy(proxyUrl);
    if (!minted) continue;

    console.log('🔎 Verifying cookie through same proxy + UA...');
    const check = await verifyClearance(proxyUrl, minted.clearance, minted.userAgent);
    if (!check.ok) {
      console.log(`❌ Verification failed (${check.why}) — NOT pushing. Trying next proxy.`);
      continue;
    }

    console.log('✅ Verified working. Pushing to services...');
    await pushToServices({ clearance: minted.clearance, proxyUrl, userAgent: minted.userAgent });
    console.log('🎉 Done.');
    process.exit(0);
  }
  throw new Error('All Webshare proxies failed (mint or verify). See logs above for which stage failed.');
}

run().catch((err) => { console.error('❌ Failed:', err.message); process.exit(1); });