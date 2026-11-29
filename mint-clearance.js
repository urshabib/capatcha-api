const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

// Catch-all to prevent CI from crashing on weird network/socket errors
process.on('uncaughtException', (err) => {
  console.error('⚠️ Uncaught Exception (ignored):', err.message);
});
process.on('unhandledRejection', (err) => {
  console.error('⚠️ Unhandled Rejection (ignored):', err?.message || err);
});

const RENDER_URL = process.env.RENDER_URL;
const WORKER_URL = process.env.WORKER_URL;
const ADMIN_SECRET = process.env.ADMIN_SECRET;

const PROXY_LIST_URL = 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt';

async function fetchProxyList() {
  console.log('🌐 Fetching proxy list...');
  const res = await fetch(PROXY_LIST_URL, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Failed to fetch proxy list: HTTP ${res.status}`);
  const text = await res.text();
  
  const proxies = [];
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    // Ensure it has http:// prefix
    if (!line.startsWith('http://') && !line.startsWith('https://')) {
      line = `http://${line}`;
    }
    // Basic validation
    try {
      new URL(line);
      proxies.push(line);
    } catch {}
  }
  
  // Shuffle to get different proxies on each run
  for (let i = proxies.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [proxies[i], proxies[j]] = [proxies[j], proxies[i]];
  }
  
  console.log(`⚡ Loaded ${proxies.length} raw proxies.`);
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
        },
        agent,
      }, (res) => {
        res.resume(); // drain response
        if (res.statusCode >= 200 && res.statusCode < 400) {
          done({ proxyUrl, ms: Date.now() - start });
        } else {
          done(null);
        }
      });
      req.on('error', () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });
}

async function findWorkingHttpProxies(proxiesToTest) {
  console.log(`🔎 Testing ${proxiesToTest.length} proxies for basic HTTP connectivity...`);
  const working = [];
  const batchSize = 100;
  
  for (let i = 0; i < proxiesToTest.length; i += batchSize) {
    const batch = proxiesToTest.slice(i, i + batchSize);
    const results = await Promise.all(batch.map(p => testHttpProxy(p, 6000)));
    for (const r of results) {
      if (r) working.push(r);
    }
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
    // CRITICAL: Use launch() not launchPersistentContext() to avoid disk lock crashes
    browser = await chromium.launch({
      headless: true, // Much lighter on CPU, prevents OOM crashes on 2-core runners
      channel: 'chrome',
      proxy: { server: proxyUrl },
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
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
    await page.waitForTimeout(2000);
    await input.fill('https://youtu.be/pCa9_1ARPgs');
    await page.waitForTimeout(1500);
    await page.locator('button[type="submit"], form button').first().click();

    // Wait for clearance cookie
    for (let i = 0; i < 40; i++) {
      const cookies = await context.cookies('https://anything.rip');
      const found = cookies.find((c) => (c.name === 'clearance' || c.name === 'cf_clearance') && c.value);
      if (found) {
        console.log('🍪 Got clearance cookie!');
        return found.value;
      }
      if (i % 5 === 0) await tryClickTurnstile(page);
      await page.waitForTimeout(1000);
    }
    
    console.log('⚠️ No clearance cookie found after 40s.');
    return null;
  } catch (err) {
    console.log(`⚠️ Chrome crashed or failed: ${(err.message || '').slice(0, 100)}`);
    return null;
  } finally {
    try { if (context) await context.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
  }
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

  const allProxies = await fetchProxyList();
  
  // Process in chunks of 500. 
  // This ensures we don't spend 20 minutes testing HTTP before opening Chrome.
  // If the first 500 fail in Chrome, it automatically moves to the next 500.
  const CHUNK_SIZE = 500;
  
  for (let i = 0; i < allProxies.length; i += CHUNK_SIZE) {
    const chunk = allProxies.slice(i, i + CHUNK_SIZE);
    console.log(`\n📦 Processing chunk ${Math.floor(i/CHUNK_SIZE) + 1} (${chunk.length} proxies)...`);
    
    const workingHttpProxies = await findWorkingHttpProxies(chunk);
    
    if (workingHttpProxies.length === 0) {
      console.log('❌ No working HTTP proxies in this chunk. Moving to next...');
      continue;
    }
    
    console.log(`🚀 Testing ${workingHttpProxies.length} verified proxies in Chrome (sequentially)...`);
    
    for (let j = 0; j < workingHttpProxies.length; j++) {
      const proxyUrl = workingHttpProxies[j];
      console.log(`\n[${j + 1}/${workingHttpProxies.length}] Minting clearance...`);
      
      const clearance = await mintWithProxy(proxyUrl);
      
      if (clearance) {
        console.log(`✅ SUCCESS via ${proxyUrl}! Pushing to services...`);
        await pushToServices(clearance, proxyUrl);
        process.exit(0);
      }
    }
    
    console.log('⚠️ All working HTTP proxies in this chunk failed Cloudflare. Moving to next chunk...');
  }

  throw new Error('Exhausted entire proxy list. No proxy could bypass Cloudflare.');
}

run().catch((err) => {
  console.error('❌ Fatal Error:', err.message);
  process.exit(1);
});