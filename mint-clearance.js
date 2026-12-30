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

const TARGET = 'https://anything.rip/';
const TEST_YT = 'https://youtu.be/pCa9_1ARPgs';
const RUN_BUDGET_MS = 12 * 60 * 1000;
const FREE_BATCH_SIZE = 200;
const MAX_COOKIE_AGE_MS = 7 * 60 * 1000;

process.on('unhandledRejection', (e) => console.error('Unhandled:', e?.message || e));

// FIX 1: Properly escaped regex for proxy logging
const safeLog = (p) => {
  try {
    return String(p).replace(/:\/\/[^@]+@/, '://***@');
  } catch {
    return '***';
  }
};

// ==========================================
// Webshare Proxies
// ==========================================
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

// ==========================================
// Free Proxy Sources (Expanded)
// ==========================================
const FREE_PROXY_FEEDS = [
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/http.txt',
  'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-http.txt',
  'https://raw.githubusercontent.com/mmpx12/proxy-list/master/http.txt',
  'https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=10000&country=all&ssl=all&anonymity=all',
  'https://www.proxy-list.download/api/v1/get?type=https',
];

async function fetchAllFreeProxies() {
  const set = new Set();
  for (const url of FREE_PROXY_FEEDS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) continue;
      const text = await res.text();
      for (let line of text.split(/\r?\n/)) {
        line = line.trim();
        if (!line) continue;
        if (!line.startsWith('http://') && !line.startsWith('https://')) {
          line = `http://${line}`;
        }
        set.add(line);
      }
    } catch { /* skip dead sources */ }
  }
  const proxies = Array.from(set);
  // Shuffle for better distribution
  for (let i = proxies.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [proxies[i], proxies[j]] = [proxies[j], proxies[i]];
  }
  return proxies;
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
        hostname: 'anything.rip',
        port: 443,
        path: '/',
        method: 'HEAD',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
        },
        agent,
      }, (res) => {
        res.resume();
        done(res.statusCode >= 200 && res.statusCode < 600 ? { proxyUrl, ms: Date.now() - start } : null);
      });
      req.on('error', () => done(null));
      req.end();
    } catch { done(null); }
  });
}

async function findWorkingHttpProxies(proxiesToTest) {
  console.log(`🔎 Testing ${proxiesToTest.length} free proxies against target...`);
  const working = [];

  for (let i = 0; i < proxiesToTest.length; i += 50) {
    const batch = proxiesToTest.slice(i, i + 50);
    const results = await Promise.all(batch.map((p) => testHttpProxy(p, 6000)));
    for (const r of results) {
      if (r) working.push(r);
    }
    const tested = Math.min(i + 50, proxiesToTest.length);
    console.log(`    Progress: ${tested}/${proxiesToTest.length} | Working: ${working.length}`);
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

// ==========================================
// Turnstile Clicker
// ==========================================
async function clickTurnstile(page) {
  for (const frame of page.frames()) {
    if (!frame.url().includes('challenges.cloudflare.com')) continue;
    try {
      // Try clicking the checkbox directly inside the iframe
      const checkbox = await frame.$('input[type="checkbox"], .cf-turnstile, #turnstile-wrapper');
      if (checkbox) {
        await checkbox.click({ force: true });
        return true;
      }
      // Fallback: click center of the iframe
      const el = await frame.frameElement();
      const box = await el.boundingBox();
      if (box && box.width > 0) {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        return true;
      }
    } catch {}
  }
  return false;
}

// ==========================================
// Mint Clearance Cookie
// ==========================================
async function mintWithProxy(proxyUrl) {
  console.log(`\n🔐 Minting via ${safeLog(proxyUrl)}`);
  let browser;
  try {
    const proxyCfg = parseProxyForChrome(proxyUrl);
    browser = await chromium.launch({
      headless: false, // Must be false for xvfb-run to work properly
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--window-size=1920,1080',
        '--start-maximized',
      ],
      proxy: {
        server: proxyCfg.server,
        username: proxyCfg.username,
        password: proxyCfg.password,
      },
    });

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
      viewport: { width: 1920, height: 1080 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
    });

    // Remove webdriver flag to avoid detection
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      // Override plugins to look real
      Object.defineProperty(navigator, 'plugins', {
        get: () => [1, 2, 3, 4, 5],
      });
      // Override languages
      Object.defineProperty(navigator, 'languages', {
        get: () => ['en-US', 'en'],
      });
      // Chrome runtime mock
      window.chrome = { runtime: {} };
    });

    const page = await context.newPage();
    const deadline = Date.now() + 60000;

    await page.goto(TARGET, { timeout: 45000, waitUntil: 'domcontentloaded' });

    while (Date.now() < deadline) {
      // FIX 3: Correct cookie name is cf_clearance
      const cookies = await context.cookies(TARGET);
      const found = cookies.find((c) => c.name === 'cf_clearance' && c.value);
      if (found) {
        const userAgent = await page.evaluate(() => navigator.userAgent);
        console.log('🍪 Cookie minted. UA:', userAgent);
        return { clearance: found.value, userAgent };
      }

      // Try clicking Turnstile challenge if present
      await clickTurnstile(page);
      await page.waitForTimeout(2000);
    }

    console.log('⏱️ No cf_clearance cookie within 60s on this IP.');
    return null;
  } catch (err) {
    console.log(`⚠️ Browser failed: ${(err.message || '').slice(0, 120)}`);
    return null;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

// ==========================================
// Verify Clearance
// ==========================================
// FIX 2: Corrected arrow function syntax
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
      try { if (agent) agent.destroy(); } catch {}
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
          'Cookie': `cf_clearance=${clearance}`,
          'Accept': '*/*',
        },
        agent,
      }, (res) => {
        let body = '';
        res.on('data', (chunk) => body += chunk);
        res.on('end', () => {
          if (res.statusCode === 200 && body.length > 100) {
            done(true, 'OK');
          } else {
            done(false, `HTTP ${res.statusCode}, body=${body.length}`);
          }
        });
      });
      req.on('error', (e) => done(false, e.message));
      req.end();
    } catch (e) {
      done(false, e.message);
    }
  });
}

// ==========================================
// Push Functions
// ==========================================
async function pushRender(payload) {
  if (!RENDER_URL) return;
  try {
    const res = await fetch(RENDER_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': ADMIN_SECRET,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    console.log(`🚀 Render (${res.status}): ${text.slice(0, 200)}`);
    if (!res.ok) throw new Error(`Render rejected update: HTTP ${res.status}`);
  } catch (e) {
    console.log('Render push failed (non-fatal):', e.message);
  }
}

async function pushWorker(payload) {
  if (!WORKER_URL) return;
  try {
    const r = await fetch(WORKER_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': ADMIN_SECRET,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    console.log(`☁️ Worker (${r.status}): ${(await r.text()).slice(0, 200)}`);
  } catch (e) {
    console.log('Worker push failed (non-fatal):', e.message);
  }
}

// ==========================================
// Main Runner
// ==========================================
async function run() {
  if (!RENDER_URL || !ADMIN_SECRET) throw new Error('Missing RENDER_URL or ADMIN_SECRET');

  const started = Date.now();

  // 1) VALIDATE FIRST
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
          console.log('⏰ Cookie missing or older than 7m — minting a fresh one.');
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

    for (const proxyUrl of proxies) {
      if (Date.now() - started > RUN_BUDGET_MS) { console.log('🕒 Run budget exhausted.'); break; }
      const minted = await mintWithProxy(proxyUrl);
      if (!minted) continue;
      console.log('🔎 Verifying cookie through same proxy + UA...');
      const check = await verifyClearance(proxyUrl, minted.clearance, minted.userAgent);
      if (!check.ok) {
        console.log(`❌ Verification failed (${check.why}) — NOT pushing. Next proxy.`);
        continue;
      }
      const payload = { clearance: minted.clearance, proxyUrl, userAgent: minted.userAgent };
      console.log('✅ Verified. Pushing to services...');
      await pushRender(payload);
      await pushWorker(payload);
      console.log('🎉 Done.');
      process.exit(0);
    }
    console.log('⚠️ All Webshare proxies failed. Falling back to free proxies...');
  }

  // 3) Free proxy fallback
  const allFreeProxies = await fetchAllFreeProxies();
  console.log(`🆓 Loaded ${allFreeProxies.length} free proxies total.`);

  let offset = 0;
  let round = 1;

  while (offset < allFreeProxies.length && Date.now() - started < RUN_BUDGET_MS) {
    const chunk = allFreeProxies.slice(offset, offset + FREE_BATCH_SIZE);
    offset += FREE_BATCH_SIZE;
    console.log(`\n🔄 Free proxy round ${round++} (testing ${chunk.length} proxies, ${allFreeProxies.length - offset} remaining)...`);

    const workingFree = await findWorkingHttpProxies(chunk);
    console.log(`✅ Found ${workingFree.length} working HTTP proxies in this batch.`);

    for (let i = 0; i < workingFree.length; i++) {
      if (Date.now() - started >= RUN_BUDGET_MS) {
        console.log('🕒 Run budget exhausted.');
        break;
      }
      const proxyUrl = workingFree[i];
      console.log(`\n[${i + 1}/${workingFree.length}] Minting with free proxy...`);
      const minted = await mintWithProxy(proxyUrl);
      if (minted) {
        const check = await verifyClearance(proxyUrl, minted.clearance, minted.userAgent);
        if (check.ok) {
          const payload = { clearance: minted.clearance, proxyUrl, userAgent: minted.userAgent };
          console.log('✅ Verified free proxy. Pushing to services...');
          await pushRender(payload);
          await pushWorker(payload);
          console.log('🎉 Done with free proxy.');
          process.exit(0);
        }
        console.log(`❌ Free proxy verification failed (${check.why}). Next.`);
      }
    }
  }

  throw new Error('All proxies (Webshare + free) failed or run budget exhausted.');
}

run().catch((err) => { console.error('❌ Failed:', err.message); process.exit(1); });
