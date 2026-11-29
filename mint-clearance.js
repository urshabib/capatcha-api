const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

process.on('uncaughtException', (err) => console.error('⚠️ Uncaught Exception (ignored):', err.message));
process.on('unhandledRejection', (err) => console.error('⚠️ Unhandled Rejection (ignored):', err?.message || err));

const RENDER_URL = process.env.RENDER_URL;
const WORKER_URL = process.env.WORKER_URL;
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const FALLBACK_PROXY_URL = (process.env.FALLBACK_PROXY_URL || process.env.PROXY_URL || '').trim();

const PROXY_LIST_URL = 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt';

// ✅ FIXED: Properly splits the URL, username, and password for Chromium
function parseProxy(proxyUrl) {
  try {
    const u = new URL(proxyUrl);
    const cfg = { server: `${u.protocol}//${u.hostname}:${u.port}` };
    if (u.username) cfg.username = decodeURIComponent(u.username);
    if (u.password) cfg.password = decodeURIComponent(u.password);
    return cfg;
  } catch {
    return { server: proxyUrl };
  }
}

async function fetchProxyList() {
  console.log('🌐 Fetching free proxy list (backup)...');
  try {
    const res = await fetch(PROXY_LIST_URL, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return [];
    const text = await res.text();
    const proxies = text.split(/\r?\n/).map(l => l.trim()).filter(l => /^\d/.test(l)).map(l => l.startsWith('http') ? l : `http://${l}`);
    return proxies.sort(() => Math.random() - 0.5);
  } catch { return []; }
}

function testHttpProxy(proxyUrl, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const agent = new HttpsProxyAgent(proxyUrl);
    const done = (result) => { if (settled) return; settled = true; clearTimeout(timer); try { req.destroy(); } catch {}; resolve(result); };
    const timer = setTimeout(() => done(null), timeoutMs);
    let req;
    try {
      req = https.request({ hostname: 'anything.rip', port: 443, path: '/', method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0' }, agent }, (res) => {
        res.resume();
        done(res.statusCode >= 200 && res.statusCode < 400 ? { proxyUrl, ms: Date.now() - start } : null);
      });
      req.on('error', () => done(null));
      req.end();
    } catch { done(null); }
  });
}

async function findWorkingHttpProxies(proxiesToTest) {
  console.log(`🔎 Testing ${proxiesToTest.length} free proxies for basic HTTP connectivity...`);
  const working = [];
  for (let i = 0; i < proxiesToTest.length; i += 100) {
    const batch = proxiesToTest.slice(i, i + 100);
    const results = await Promise.all(batch.map(p => testHttpProxy(p, 6000)));
    for (const r of results) if (r) working.push(r);
  }
  working.sort((a, b) => a.ms - b.ms);
  return working.map(w => w.proxyUrl);
}

async function tryClickTurnstile(page) {
  for (const frame of page.frames()) {
    if (frame.url().includes('challenges.cloudflare.com')) {
      try {
        const el = await frame.frameElement();
        if (el) {
          const box = await el.boundingBox();
          if (box && box.width > 0 && box.height > 0) {
            console.log('🖱️ Clicking Cloudflare Turnstile checkbox...');
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            return true;
          }
        }
      } catch {}
    }
  }
  return false;
}

async function mintWithProxy(proxyUrl) {
  const safeLog = proxyUrl.replace(/:\/\/[^@]+@/, '://***@');
  console.log(`🔐 Launching Chrome via: ${safeLog}`);
  let browser, context;
  
  try {
    browser = await chromium.launch({
      headless: false, // Uses xvfb display to render Turnstile correctly
      channel: 'chrome',
      proxy: parseProxy(proxyUrl), // ✅ Passes cleanly separated credentials
      args: [
        '--no-sandbox', 
        '--disable-setuid-sandbox', 
        '--disable-dev-shm-usage', 
        '--disable-blink-features=AutomationControlled',
        '--window-size=1280,720'
      ],
    });

    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });
    
    const page = await context.newPage();

    // 🚀 BANDWIDTH SAVER: Block images, fonts, and CSS!
    // This ensures your Webshare free tier barely uses any data.
    await page.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (['image', 'media', 'font', 'stylesheet'].includes(type)) {
        route.abort();
      } else {
        route.continue();
      }
    });

    await page.goto('https://anything.rip/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    
    const input = page.locator('#_08e130, textarea, input[type="url"], input[type="text"]').first();
    await input.waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForTimeout(2000);
    await input.fill('https://youtu.be/pCa9_1ARPgs');
    await page.waitForTimeout(1500);
    await page.locator('button[type="submit"], form button').first().click();

    for (let i = 0; i < 40; i++) {
      const cookies = await context.cookies('https://anything.rip');
      const found = cookies.find((c) => (c.name === 'clearance' || c.name === 'cf_clearance') && c.value);
      if (found) {
        console.log('🍪 Got clearance cookie! Closing browser immediately to save bandwidth.');
        return found.value;
      }
      if (i % 5 === 0) await tryClickTurnstile(page);
      await page.waitForTimeout(1000);
    }
    
    console.log('⚠️ No clearance cookie found after 40s.');
    return null;
  } catch (err) {
    console.log(`⚠️ Chrome crashed or failed: ${(err.message || '').slice(0, 150)}`);
    return null;
  } finally {
    try { if (context) await context.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
  }
}

async function pushToServices(clearance, proxyUrl) {
  const payload = JSON.stringify({ clearance, proxyUrl });
  const headers = { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET };

  if (RENDER_URL) {
    try {
      const res = await fetch(RENDER_URL, { method: 'POST', headers, body: payload });
      console.log(`🚀 Render response (${res.status}):`, await res.text());
    } catch (err) { console.error('❌ Render push failed:', err.message); }
  }
  
  if (WORKER_URL) {
    try {
      const res = await fetch(WORKER_URL, { method: 'POST', headers, body: payload });
      console.log(`☁️ Worker response (${res.status}):`, await res.text());
    } catch (err) { console.error('❌ Worker push failed:', err.message); }
  }
}

async function run() {
  if (!RENDER_URL || !ADMIN_SECRET) throw new Error('Missing RENDER_URL or ADMIN_SECRET env vars');

  // 1. Try Webshare FIRST
  if (FALLBACK_PROXY_URL) {
    console.log('🌟 Testing premium Webshare proxy first...');
    const clearance = await mintWithProxy(FALLBACK_PROXY_URL);
    if (clearance) {
      console.log('✅ SUCCESS via Webshare! Pushing to services...');
      await pushToServices(clearance, FALLBACK_PROXY_URL);
      process.exit(0);
    }
    console.log('⚠️ Webshare failed (rare). Falling back to free proxies...');
  }

  // 2. Free proxies chunking (Only runs if Webshare fails)
  const allProxies = await fetchProxyList();
  const CHUNK_SIZE = 500;
  
  for (let i = 0; i < allProxies.length; i += CHUNK_SIZE) {
    const chunk = allProxies.slice(i, i + CHUNK_SIZE);
    console.log(`\n📦 Processing free proxy chunk ${Math.floor(i/CHUNK_SIZE) + 1}...`);
    const workingHttpProxies = await findWorkingHttpProxies(chunk);
    
    if (workingHttpProxies.length === 0) continue;
    
    for (let j = 0; j < workingHttpProxies.length; j++) {
      const proxyUrl = workingHttpProxies[j];
      console.log(`\n[${j + 1}/${workingHttpProxies.length}] Minting clearance...`);
      const clearance = await mintWithProxy(proxyUrl);
      
      if (clearance) {
        console.log(`✅ SUCCESS via free proxy! Pushing to services...`);
        await pushToServices(clearance, proxyUrl);
        process.exit(0);
      }
    }
  }

  throw new Error('Exhausted all proxies.');
}

run().catch((err) => {
  console.error('❌ Fatal Error:', err.message);
  process.exit(1);
});