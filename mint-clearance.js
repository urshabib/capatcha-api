const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin()); // Automatically bypasses Cloudflare bot detection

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

const safeLog = (p) => {
  try { return String(p).replace(/:\/\/[^@]+@/, '://***@'); } catch { return '***'; }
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
    if (!res.ok) throw new Error(`Webshare API HTTP ${res.status}`);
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
// Free Proxy Sources
// ==========================================
const FREE_PROXY_FEEDS = [
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/http.txt',
  'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-http.txt',
  'https://raw.githubusercontent.com/mmpx12/proxy-list/master/http.txt',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=10000&country=all&ssl=all&anonymity=all',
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
        if (!line.startsWith('http://') && !line.startsWith('https://')) line = `http://${line}`;
        set.add(line);
      }
    } catch {}
  }
  const proxies = Array.from(set);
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
        hostname: 'anything.rip', port: 443, path: '/', method: 'HEAD',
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
  console.log(`🔎 Testing ${proxiesToTest.length} free proxies...`);
  const working = [];
  for (let i = 0; i < proxiesToTest.length; i += 50) {
    const batch = proxiesToTest.slice(i, i + 50);
    const results = await Promise.all(batch.map((p) => testHttpProxy(p, 6000)));
    for (const r of results) if (r) working.push(r);
    console.log(`    Progress: ${Math.min(i + 50, proxiesToTest.length)}/${proxiesToTest.length} | Working: ${working.length}`);
  }
  working.sort((a, b) => a.ms - b.ms);
  return working.map((w) => w.proxyUrl);
}

function parseProxyForChrome(proxyUrl) {
  const u = new URL(proxyUrl);
  const cfg = { server: `http://${u.hostname}:${u.port}` };
  if (u.username) cfg.username = decodeURIComponent(u.username);
  if (u.password) cfg.password = decodeURIComponent(u.password);
  return cfg;
}

async function clickTurnstile(page) {
  try {
    const frames = page.frames();
    for (const frame of frames) {
      if (frame.url().includes('challenges.cloudflare.com')) {
        const checkbox = await frame.$('input[type="checkbox"], .cf-turnstile');
        if (checkbox) { await checkbox.click(); return true; }
      }
    }
  } catch {}
  return false;
}

// ==========================================
// Minting with Puppeteer + Stealth
// ==========================================
async function mintWithProxy(proxyUrl) {
  console.log(`\n🔐 Minting via ${safeLog(proxyUrl)}`);
  const proxyCfg = parseProxyForChrome(proxyUrl);
  let browser;
  
  try {
    browser = await puppeteer.launch({
      headless: "new", // Real Chrome engine
      args: [
        '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        `--proxy-server=${proxyCfg.server}`, '--window-size=1920,1080'
      ],
    });

    const page = await browser.newPage();
    if (proxyCfg.username) await page.authenticate({ username: proxyCfg.username, password: proxyCfg.password });
    await page.setViewport({ width: 1920, height: 1080 });

    // Block heavy resources to load faster
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (['image', 'media', 'font'].includes(req.resourceType())) req.abort();
      else req.continue();
    });

    await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 45000 });

    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const cookies = await page.cookies();
      const found = cookies.find((c) => c.name === 'cf_clearance' && c.value);
      if (found) {
        const userAgent = await page.evaluate(() => navigator.userAgent);
        console.log('🍪 Cookie minted. UA:', userAgent);
        await browser.close().catch(() => {});
        return { clearance: found.value, userAgent };
      }
      await clickTurnstile(page);
      await new Promise(r => setTimeout(r, 2000));
    }
    console.log('⏱️ No cf_clearance cookie within 60s.');
    return null;
  } catch (err) {
    console.log(`⚠️ Browser failed: ${(err.message || '').slice(0, 120)}`);
    return null;
  } finally {
    if (browser) await browser.close().catch(() => {});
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
      try { if (agent) agent.destroy(); } catch {}
      resolve({ ok, why });
    };
    const timer = setTimeout(() => done(false, 'verify timeout'), 20000);
    try {
      req = https.request({
        hostname: 'anything.rip', port: 443, path: `/rip?url=${encodeURIComponent(TEST_YT)}`, method: 'GET',
        headers: { 'User-Agent': userAgent, 'Cookie': `cf_clearance=${clearance}`, 'Accept': '*/*' }, agent,
      }, (res) => {
        let body = '';
        res.on('data', (chunk) => body += chunk);
        res.on('end', () => done(res.statusCode === 200 && body.length > 100, `HTTP ${res.statusCode}, body=${body.length}`));
      });
      req.on('error', (e) => done(false, e.message));
      req.end();
    } catch (e) { done(false, e.message); }
  });
}

async function pushRender(payload) {
  if (!RENDER_URL) return;
  try {
    const res = await fetch(RENDER_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(20000),
    });
    console.log(`🚀 Render (${res.status}): ${(await res.text()).slice(0, 200)}`);
  } catch (e) { console.log('Render push failed:', e.message); }
}

async function pushWorker(payload) {
  if (!WORKER_URL) return;
  try {
    const r = await fetch(WORKER_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(20000),
    });
    console.log(`☁️ Worker (${r.status}): ${(await r.text()).slice(0, 200)}`);
  } catch (e) { console.log('Worker push failed:', e.message); }
}

async function run() {
  if (!RENDER_URL || !ADMIN_SECRET) throw new Error('Missing RENDER_URL or ADMIN_SECRET');
  const started = Date.now();

  if (!FORCE_MINT) {
    try {
      const cur = await fetch(RENDER_URL, { headers: { 'x-admin-secret': ADMIN_SECRET }, signal: AbortSignal.timeout(15000) });
      if (cur.ok) {
        const state = await cur.json();
        const ageMs = state.clearanceUpdatedAt ? Date.now() - Date.parse(state.clearanceUpdatedAt) : Infinity;
        if (state.clearance && state.proxyUrl && ageMs < MAX_COOKIE_AGE_MS) {
          console.log(`🔎 Checking existing cookie (${Math.round(ageMs / 60000)}m old)...`);
          const check = await verifyClearance(state.proxyUrl, state.clearance, state.userAgent);
          if (check.ok) {
            await pushWorker({ clearance: state.clearance, proxyUrl: state.proxyUrl, userAgent: state.userAgent });
            console.log('✅ Existing cookie still fresh. Done.');
            process.exit(0);
          }
        }
      }
    } catch {}
  }

  if (WEBSHARE_API_KEY || WEBSHARE_PROXY_URL) {
    let proxies = [];
    try { if (WEBSHARE_API_KEY) proxies = await fetchWebshareProxies(); } catch {}
    if (WEBSHARE_PROXY_URL) proxies.unshift(WEBSHARE_PROXY_URL);
    proxies = proxies.sort(() => Math.random() - 0.5).slice(0, MAX_PROXIES);
    for (const proxyUrl of proxies) {
      if (Date.now() - started > RUN_BUDGET_MS) break;
      const minted = await mintWithProxy(proxyUrl);
      if (!minted) continue;
      const check = await verifyClearance(proxyUrl, minted.clearance, minted.userAgent);
      if (check.ok) {
        await pushRender({ clearance: minted.clearance, proxyUrl, userAgent: minted.userAgent });
        await pushWorker({ clearance: minted.clearance, proxyUrl, userAgent: minted.userAgent });
        process.exit(0);
      }
    }
  }

  const allFreeProxies = await fetchAllFreeProxies();
  let offset = 0;
  while (offset < allFreeProxies.length && Date.now() - started < RUN_BUDGET_MS) {
    const chunk = allFreeProxies.slice(offset, offset + FREE_BATCH_SIZE);
    offset += FREE_BATCH_SIZE;
    const workingFree = await findWorkingHttpProxies(chunk);
    for (const proxyUrl of workingFree) {
      if (Date.now() - started >= RUN_BUDGET_MS) break;
      const minted = await mintWithProxy(proxyUrl);
      if (minted) {
        const check = await verifyClearance(proxyUrl, minted.clearance, minted.userAgent);
        if (check.ok) {
          await pushRender({ clearance: minted.clearance, proxyUrl, userAgent: minted.userAgent });
          await pushWorker({ clearance: minted.clearance, proxyUrl, userAgent: minted.userAgent });
          process.exit(0);
        }
      }
    }
  }
  throw new Error('All proxies failed or budget exhausted.');
}

run().catch((err) => { console.error('❌ Failed:', err.message); process.exit(1); });
