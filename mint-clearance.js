const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

process.on('uncaughtException', (err) => {
  if (err && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(err.code)) return;
  if (err && /socket|tls|connect|proxy|hang up/i.test(err.message || '')) return;
  console.error('⚠️ Uncaught error:', err.message);
});
process.on('unhandledRejection', () => {});

const RENDER_URL = process.env.RENDER_URL;
const WORKER_URL = process.env.WORKER_URL;
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const FALLBACK_PROXY_URL = (process.env.FALLBACK_PROXY_URL || process.env.PROXY_URL || '').trim();

const PROXY_FEEDS = [
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/https/data.txt',
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt',
  'https://raw.githubusercontent.com/wiki/gfpcom/free-proxy-list/lists/https.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/https.txt'
];

async function fetchProxyList() {
  const set = new Set();
  for (const url of PROXY_FEEDS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const text = await res.text();
      const lines = text.split(/\r?\n/);
      const step = Math.max(1, Math.floor(lines.length / 200)); 
      for (let i = 0; i < lines.length; i += step) {
        let line = lines[i].trim();
        if (!line) continue;
        line = line.replace(/^https?:\/\//i, '');
        if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(line)) set.add(`http://${line}`);
      }
    } catch (err) {}
  }
  return [...set].sort(() => Math.random() - 0.5);
}

function testProxy(proxyUrl, timeoutMs = 4000) {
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
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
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
    } catch { done(null); }
  });
}

// ✅ UPGRADED: Fetch 5 candidates to increase odds of finding a "clean" free proxy
async function findWorkingProxies(needed = 5, maxToTest = 200) {
  console.log('🌐 Fetching live proxy lists...');
  const all = (await fetchProxyList()).slice(0, maxToTest);
  console.log(`⚡ Loaded ${all.length} candidates. Testing real HTTPS tunnels...`);
  
  const working = [];
  const batchSize = 50;
  for (let i = 0; i < all.length && working.length < needed; i += batchSize) {
    const batch = all.slice(i, i + batchSize);
    console.log(`🔎 Testing batch of ${batch.length} proxies...`);
    const results = await Promise.all(batch.map((p) => testProxy(p, 4000)));
    for (const r of results) {
      if (r) {
        working.push(r);
        console.log(`✅ Verified HTTPS tunnel (${r.ms}ms): ${r.proxyUrl}`);
      }
    }
  }
  working.sort((a, b) => a.ms - b.ms);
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

// ✅ UPGRADED: Added retry logic. If Turnstile gets stuck, it reloads and tries again.
async function mintWithProxy(proxyUrl, maxAttempts = 2) {
  const safeLog = proxyUrl.replace(/:\/\/[^@]+@/, '://***@');
  console.log(`🔐 Trying proxy in Chrome: ${safeLog}`);
  
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) console.log(`🔄 Retrying proxy (attempt ${attempt})...`);

    const browser = await chromium.launch({
      headless: true,
      channel: 'chrome',
      proxy: parseProxyForChrome(proxyUrl),
      args: [
        '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled', '--disable-features=IsolateOrigins,site-per-process'
      ],
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    });
    const page = await context.newPage();

    try {
      await page.goto('https://anything.rip/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      
      const input = page.locator('#_08e130, textarea, input[type="url"], input[type="text"]').first();
      await input.waitFor({ state: 'visible', timeout: 15000 });
      
      // Give Turnstile a moment to initialize before interacting
      await page.waitForTimeout(2500); 
      
      await input.fill('https://youtu.be/pCa9_1ARPgs');
      await page.waitForTimeout(1000);
      await page.locator('button[type="submit"], form button').first().click();

      for (let i = 0; i < 20; i++) {
        const cookies = await context.cookies('https://anything.rip');
        // Check for both 'clearance' and standard 'cf_clearance' just in case
        const found = cookies.find((c) => c.name === 'clearance' || c.name === 'cf_clearance');
        if (found) {
          await browser.close().catch(() => {});
          return found.value;
        }
        
        // Click the turnstile at strategic intervals
        if (i === 2 || i === 10) {
          await tryClickTurnstile(page);
        }
        await page.waitForTimeout(1000);
      }
      
      console.log(`⚠️ Attempt ${attempt} failed: No clearance cookie found.`);
    } catch (err) {
      console.log(`⚠️ Attempt ${attempt} crashed: ${err.message.slice(0, 100)}`);
    } finally {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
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

  try {
    const resRender = await fetch(RENDER_URL, { method: 'POST', headers, body: payload });
    console.log(`🚀 Render response (${resRender.status}):`, await resRender.text());
  } catch (err) {
    console.error('❌ Failed to push to Render:', err.message);
  }

  if (WORKER_URL) {
    try {
      const resWorker = await fetch(WORKER_URL, { method: 'POST', headers, body: payload });
      console.log(`☁️ Worker response (${resWorker.status}):`, await resWorker.text());
    } catch (err) {
      console.error('❌ Failed to push to Cloudflare Worker:', err.message);
    }
  }
}

async function run() {
  if (!RENDER_URL || !ADMIN_SECRET) throw new Error('Missing RENDER_URL or ADMIN_SECRET env vars');

  if (FALLBACK_PROXY_URL) {
    console.log('🌟 Testing fallback proxy first...');
    const clearance = await mintWithProxy(FALLBACK_PROXY_URL);
    if (clearance) {
      console.log('🍪 Got clearance via fallback proxy! Pushing to services...');
      await pushToServices(clearance, FALLBACK_PROXY_URL);
      process.exit(0);
    } else {
      console.log('⚠️ Fallback proxy failed. Trying free proxies...');
    }
  }

  const candidates = await findWorkingProxies(5, 200);
  if (!candidates.length) throw new Error('No working HTTPS proxies found in this run.');

  console.log(`🚀 Launching Chrome concurrently on top ${candidates.length} proxies...`);
  const results = await Promise.all(candidates.map(async (proxyUrl) => {
    const clearance = await mintWithProxy(proxyUrl);
    return clearance ? { clearance, proxyUrl } : null;
  }));

  const winner = results.find(r => r !== null);
  if (winner) {
    console.log(`🍪 Got clearance cookie via ${winner.proxyUrl}! Pushing to services...`);
    await pushToServices(winner.clearance, winner.proxyUrl);
    process.exit(0);
  }

  throw new Error('All tested proxies failed Turnstile.');
}

run().catch((err) => {
  console.error('❌ Failed:', err.message);
  process.exit(1);
});