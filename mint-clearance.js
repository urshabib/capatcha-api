const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

// Suppress noisy network errors
process.on('uncaughtException', (err) => {
  const ignorable = ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'EAI_AGAIN', 'ENOTFOUND', 'EHOSTUNREACH'];
  if (err && ignorable.includes(err.code)) return;
  if (err && /socket|tls|connect|proxy|hang up|target closed|browser has been closed/i.test(err.message || '')) return;
  console.error('⚠️ Uncaught error:', err.message);
});
process.on('unhandledRejection', () => {});

const RENDER_URL = process.env.RENDER_URL;
const WORKER_URL = process.env.WORKER_URL;
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const FALLBACK_PROXY_URL = (process.env.FALLBACK_PROXY_URL || process.env.PROXY_URL || '').trim();

// Updated with your requested sources + reliable backups
const PROXY_FEEDS = [
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/wiki/gfpcom/free-proxy-list/lists/https.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt'
];

async function fetchProxyList() {
  const set = new Set();
  console.log('🌐 Fetching live proxy lists...');
  
  for (const url of PROXY_FEEDS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) continue;
      const text = await res.text();
      for (let line of text.split(/\r?\n/)) {
        line = line.trim().replace(/^https?:\/\//i, '');
        if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(line)) {
          set.add(`http://${line}`);
        }
      }
    } catch (err) {
      // Ignore individual feed failures
    }
  }
  
  const list = [...set].sort(() => Math.random() - 0.5);
  console.log(`⚡ Loaded ${list.length} unique candidates.`);
  return list;
}

function testProxy(proxyUrl, timeoutMs = 6000) {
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
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Encoding': 'identity',
        },
        agent,
      }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return done(null); }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.includes('Rip Anything From Anywhere') || body.includes('window.TS')) {
            done({ proxyUrl, ms: Date.now() - start });
          } else if (body.length > 4096) {
            done(null);
          }
        });
        res.on('end', () => done(null));
        res.on('error', () => done(null));
      });
      req.on('error', () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });
}

async function findWorkingProxies(needed = 20, maxToTest = 1500) {
  const all = (await fetchProxyList()).slice(0, maxToTest);
  console.log(`🔎 Testing HTTPS tunnels in batches of 100...`);
  
  const working = [];
  const batchSize = 100;
  
  for (let i = 0; i < all.length && working.length < needed; i += batchSize) {
    const batch = all.slice(i, i + batchSize);
    const batchNum = Math.floor(i / batchSize) + 1;
    console.log(`   Batch ${batchNum} (${batch.length} proxies) | Verified: ${working.length}/${needed}`);
    
    const results = await Promise.all(batch.map((p) => testProxy(p, 6000)));
    for (const r of results) {
      if (r) working.push(r);
    }
  }
  
  working.sort((a, b) => a.ms - b.ms);
  console.log(`✅ Found ${working.length} verified proxies. Using the fastest ${Math.min(needed, working.length)}.`);
  return working.slice(0, needed).map((w) => w.proxyUrl);
}

function parseProxyForChrome(proxyUrl) {
  const u = new URL(proxyUrl);
  const cfg = { server: `${u.protocol}//${u.hostname}:${u.port}` };
  if (u.username) cfg.username = decodeURIComponent(u.username);
  if (u.password) cfg.password = decodeURIComponent(u.password);
  return cfg;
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

// Uses isolated in-memory contexts (no disk locks) + sequential execution (saves CPU)
async function mintWithProxy(proxyUrl, maxAttempts = 2) {
  const safeLog = proxyUrl.replace(/:\/\/[^@]+@/, '://***@');
  
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(`🔐 Chrome attempt ${attempt}/${maxAttempts} via: ${safeLog}`);
    let browser, context;
    
    try {
      browser = await chromium.launch({
        headless: false, // xvfb-run provides the display
        channel: 'chrome',
        proxy: parseProxyForChrome(proxyUrl),
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-blink-features=AutomationControlled',
          '--disable-features=IsolateOrigins,site-per-process',
          '--window-size=1280,720'
        ],
      });

      context = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      });
      
      const page = await context.newPage();
      
      await page.goto('https://anything.rip/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      
      const input = page.locator('#_08e130, textarea, input[type="url"], input[type="text"]').first();
      await input.waitFor({ state: 'visible', timeout: 15000 });
      
      await page.waitForTimeout(2500); // Let Turnstile fully render
      await input.fill('https://youtu.be/pCa9_1ARPgs');
      await page.waitForTimeout(1500);
      await page.locator('button[type="submit"], form button').first().click();

      // Wait for cookie
      for (let i = 0; i < 40; i++) {
        const cookies = await context.cookies('https://anything.rip');
        const found = cookies.find((c) => (c.name === 'clearance' || c.name === 'cf_clearance') && c.value);
        if (found) {
          await context.close().catch(() => {});
          await browser.close().catch(() => {});
          return found.value;
        }
        if (i % 5 === 0) await tryClickTurnstile(page);
        await page.waitForTimeout(1000);
      }
      
      console.log(`⚠️ Attempt ${attempt}: no clearance cookie after 40s.`);
    } catch (err) {
      console.log(`⚠️ Attempt ${attempt} crashed: ${(err.message || '').slice(0, 100)}`);
    } finally {
      try { if (context) await context.close(); } catch {}
      try { if (browser) await browser.close(); } catch {}
    }
  }
  return null;
}

async function pushToServices(clearance, proxyUrl) {
  const payload = JSON.stringify({ clearance, proxyUrl });
  const headers = {
    'Content-Type': 'application/json',
    'x-admin-secret': ADMIN_SECRET,
  };

  if (RENDER_URL) {
    try {
      const res = await fetch(RENDER_URL, { method: 'POST', headers, body: payload });
      console.log(`🚀 Render response (${res.status}):`, await res.text());
    } catch (err) {
      console.error('❌ Render push failed:', err.message);
    }
  }
  
  if (WORKER_URL) {
    try {
      const res = await fetch(WORKER_URL, { method: 'POST', headers, body: payload });
      console.log(`☁️ Worker response (${res.status}):`, await res.text());
    } catch (err) {
      console.error('❌ Worker push failed:', err.message);
    }
  } else {
    console.log('⚠️ WORKER_URL not set — skipping Cloudflare push.');
  }
}

async function run() {
  if (!RENDER_URL || !ADMIN_SECRET) throw new Error('Missing RENDER_URL or ADMIN_SECRET env vars');

  // 1. Try fallback proxy FIRST if provided
  if (FALLBACK_PROXY_URL) {
    console.log('🌟 Testing fallback proxy first...');
    const clearance = await mintWithProxy(FALLBACK_PROXY_URL, 3);
    if (clearance) {
      console.log('🍪 Got clearance via fallback proxy! Pushing...');
      await pushToServices(clearance, FALLBACK_PROXY_URL);
      process.exit(0);
    }
    console.log('⚠️ Fallback proxy failed. Falling back to free proxies...');
  }

  // 2. Big pool of verified free proxies
  const candidates = await findWorkingProxies(20, 1500);
  if (!candidates.length) throw new Error('No working HTTPS proxies found in this run.');

  // 3. Try them ONE BY ONE (Sequential = reliable, prevents CI profile clashes and OOM)
  for (let i = 0; i < candidates.length; i++) {
    const proxyUrl = candidates[i];
    console.log(`\n[${i + 1}/${candidates.length}] Minting clearance...`);
    const clearance = await mintWithProxy(proxyUrl, 2);
    
    if (clearance) {
      console.log(`🍪 SUCCESS via ${proxyUrl}! Pushing to services...`);
      await pushToServices(clearance, proxyUrl);
      process.exit(0);
    }
  }

  throw new Error('All tested proxies (free + fallback) failed Turnstile.');
}

run().catch((err) => {
  console.error('❌ Failed:', err.message);
  process.exit(1);
});