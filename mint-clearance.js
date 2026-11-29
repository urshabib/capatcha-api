const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

// Prevent flaky proxy socket errors from crashing the run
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
            const step = Math.max(1, Math.floor(lines.length / 500));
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

function testProxy(proxyUrl, timeoutMs = 5000) {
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
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36' },
                agent,
            }, (res) => {
                if (res.statusCode !== 200) { res.resume(); return done(null); }
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    body += chunk;
                    if (body.includes('Rip Anything From Anywhere') || body.includes('window.TS') || body.length > 4096) {
                        done({ proxyUrl, ms: Date.now() - start });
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

async function findWorkingProxies(needed = 5, maxToTest = 200) {
    console.log('🌐 Fetching live proxy lists...');
    const all = (await fetchProxyList()).slice(0, maxToTest);
    console.log(`⚡ Loaded ${all.length} candidates. Testing real HTTPS tunnels...`);
    const working = [];
    const batchSize = 50;
    for (let i = 0; i < all.length && working.length < needed; i += batchSize) {
        const batch = all.slice(i, i + batchSize);
        const results = await Promise.all(batch.map((p) => testProxy(p, 5000)));
        for (const r of results) if (r) working.push(r);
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

async function mintWithProxy(proxyUrl) {
    const safeLog = proxyUrl.replace(/:\/\/[^@]+@/, '://***@');
    console.log(`🔐 Trying proxy in Chrome: ${safeLog}`);

    const browser = await chromium.launch({
        headless: true, // Patchright's headless is stealthy. xvfb-run is no longer strictly needed.
        channel: 'chrome',
        proxy: parseProxyForChrome(proxyUrl),
        args: [
            '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
            '--disable-blink-features=AutomationControlled', '--window-size=1280,720'
        ],
    });

    const context = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
    });

    const page = await context.newPage();
    
    // 🚨 Network Interceptor to catch Set-Cookie headers directly
    let capturedClearance = null;
    page.on('response', async (response) => {
        try {
            const headers = response.headers();
            const setCookie = headers['set-cookie'];
            if (setCookie) {
                const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
                for (const c of cookies) {
                    if (c.includes('clearance=') || c.includes('cf_clearance=')) {
                        const match = c.match(/(clearance|cf_clearance)=([^;]+)/);
                        if (match) {
                            capturedClearance = match[2];
                            console.log(`🍪 Intercepted cookie via network: ${match[1]}`);
                        }
                    }
                }
            }
        } catch (e) {}
    });

    try {
        console.log('🌐 Navigating to anything.rip...');
        await page.goto('https://anything.rip/', { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForTimeout(2000);

        console.log('🔍 Waiting for Turnstile / Challenge to resolve...');
        for (let i = 0; i < 20; i++) {
            if (capturedClearance) break;

            // Try to click the checkbox if it's visible (Managed Challenge)
            const frames = page.frames();
            for (const frame of frames) {
                if (frame.url().includes('challenges.cloudflare.com')) {
                    try {
                        const checkbox = await frame.$('input[type="checkbox"], .cb-lb');
                        if (checkbox && await checkbox.isVisible()) {
                            console.log('🖱️ Clicking Cloudflare checkbox...');
                            await checkbox.click({ force: true, timeout: 2000 }).catch(() => {});
                        }
                    } catch (e) {}
                }
            }

            // Check context cookies
            const cookies = await context.cookies('https://anything.rip');
            const found = cookies.find(c => c.name === 'clearance' || c.name === 'cf_clearance');
            if (found) {
                capturedClearance = found.value;
                console.log(`🍪 Found cookie in context: ${found.name}`);
                break;
            }
            await page.waitForTimeout(2000);
        }

        // 🚨 Fallback: Extract Turnstile Token and manually POST if cookie wasn't set
        if (!capturedClearance) {
            console.log('⚠️ Cookie not set automatically. Attempting JS Token Extraction...');
            const token = await page.evaluate(() => {
                if (window.turnstileToken) return window.turnstileToken;
                if (window.cfTurnstileResponse) return window.cfTurnstileResponse;
                const ta = document.querySelector('[name="cf-turnstile-response"], [name="g-recaptcha-response"], textarea');
                if (ta && ta.value && ta.value.length > 50) return ta.value;
                return null;
            });

            if (token) {
                console.log(`🔑 Extracted Token: ${token.substring(0, 50)}...`);
                console.log('🚀 Manually posting to /human...');
                
                const result = await page.evaluate(async (tkn) => {
                    try {
                        const r = await fetch('/human', {
                            method: 'POST',
                            headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
                            body: tkn
                        });
                        return { status: r.status, ok: r.ok };
                    } catch (e) {
                        return { error: e.message };
                    }
                }, token);
                
                console.log('Manual POST result:', result);
                
                // Re-check cookies
                const cookies = await context.cookies('https://anything.rip');
                const found = cookies.find(c => c.name === 'clearance' || c.name === 'cf_clearance');
                if (found) capturedClearance = found.value;
            }
        }

        return capturedClearance;

    } catch (err) {
        console.log(`⚠️ Proxy failed in browser (${err.message.slice(0, 100)})`);
        return null;
    } finally {
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
    }
}

async function pushToServices(clearance, proxyUrl) {
    const payload = JSON.stringify({ clearance, proxyUrl });
    const headers = { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET };

    try {
        const resRender = await fetch(RENDER_URL, { method: 'POST', headers, body: payload });
        console.log(`🚀 Render response (${resRender.status}):`, await resRender.text());
    } catch (err) { console.error('❌ Failed to push to Render:', err.message); }

    if (WORKER_URL) {
        try {
            const resWorker = await fetch(WORKER_URL, { method: 'POST', headers, body: payload });
            console.log(`☁️ Worker response (${resWorker.status}):`, await resWorker.text());
        } catch (err) { console.error('❌ Failed to push to Cloudflare Worker:', err.message); }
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
            console.log('⚠️ Fallback proxy failed (Likely hit Cloudflare PrivateToken challenge). Trying free proxies...');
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

    throw new Error('All tested proxies failed Turnstile (Likely blocked by Cloudflare WAF).');
}

run().catch((err) => {
    console.error('❌ Failed:', err.message);
    process.exit(1);
});