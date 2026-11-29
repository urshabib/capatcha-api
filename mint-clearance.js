const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

// Never let a flaky free proxy's stray socket error crash the whole run
process.on('uncaughtException', (err) => {
    if (err && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(err.code)) {
        return;
    }
    if (err && /socket|tls|connect|proxy|hang up/i.test(err.message || '')) {
        return;
    }
    console.error('⚠️ Uncaught error:', err.message);
});
process.on('unhandledRejection', () => {});

const RENDER_URL = process.env.RENDER_URL;
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const FALLBACK_PROXY_URL = (process.env.PROXY_URL || '').trim();

const PROXY_FEEDS = [
    'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/https/data.txt',
    'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt',
    'https://raw.githubusercontent.com/wiki/gfpcom/free-proxy-list/lists/https.txt',
];

async function fetchProxyList() {
    const set = new Set();
    for (const url of PROXY_FEEDS) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
            if (!res.ok) continue;
            const text = await res.text();
            const lines = text.split(/\r?\n/);

            const step = Math.max(1, Math.floor(lines.length / 400));
            for (let i = 0; i < lines.length; i += step) {
                let line = lines[i].trim();
                if (!line) continue;
                // Strip any https:// or http:// and normalize to http://ip:port for CONNECT tunneling
                line = line.replace(/^https?:\/\//i, '');
                if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(line)) {
                    set.add(`http://${line}`);
                }
            }
        } catch (err) {
            console.log(`⚠️ Feed skipped (${url.split('/').slice(-2).join('/')}): ${err.message}`);
        }
    }
    return [...set].sort(() => Math.random() - 0.5);
}

// Strict HTTPS tunnel test: MUST return HTTP 200 + real anything.rip HTML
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
            req = https.request(
                {
                    hostname: 'anything.rip',
                    port: 443,
                    path: '/',
                    method: 'GET',
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
                        'Accept-Encoding': 'identity',
                    },
                    agent,
                },
                (res) => {
                    if (res.statusCode !== 200) {
                        res.resume();
                        return done(null);
                    }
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
                }
            );
            req.on('error', () => done(null));
            req.end();
        } catch {
            done(null);
        }
    });
}

async function findWorkingProxies(needed = 3, maxToTest = 240) {
    console.log('🌐 Fetching live proxy lists (Proxifly + GetFreeProxy)...');
    const all = (await fetchProxyList()).slice(0, maxToTest);
    console.log(`⚡ Loaded ${all.length} candidates. Testing real HTTPS tunnels in 4s batches...`);

    const working = [];
    const batchSize = 40;

    for (let i = 0; i < all.length && working.length < needed; i += batchSize) {
        const batchNum = Math.floor(i / batchSize) + 1;
        const batch = all.slice(i, i + batchSize);
        console.log(`🔎 Batch ${batchNum} (${batch.length} proxies)...`);

        const results = await Promise.all(batch.map((p) => testProxy(p, 4000)));
        for (const r of results) {
            if (r) {
                working.push(r);
                console.log(`  ✅ Verified HTTPS tunnel (${r.ms}ms): ${r.proxyUrl}`);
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
                const box = await frame.frameElement().then((el) => el.boundingBox());
                if (box && box.width > 0 && box.height > 0) {
                    console.log('🖱️ Clicking Cloudflare Turnstile checkbox...');
                    await page.mouse.click(box.x + 30, box.y + box.height / 2);
                    return true;
                }
            } catch {}
        }
    }
    return false;
}

async function mintWithProxy(proxyUrl) {
    const safeLog = proxyUrl.replace(/:\/\/[^@]+@/, '://***@');
    console.log(`🔐 Trying proxy in Chrome: ${safeLog}`);
    const context = await chromium.launchPersistentContext(`/tmp/profile-${Date.now()}`, {
        headless: false,
        channel: 'chrome',
        proxy: parseProxyForChrome(proxyUrl),
        viewport: { width: 1280, height: 720 },
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    const page = await context.newPage();
    try {
        await page.goto('https://anything.rip/', { waitUntil: 'domcontentloaded', timeout: 20000 });
        const input = page.locator('#_08e130, textarea, input[type="url"], input[type="text"]').first();
        await input.waitFor({ state: 'visible', timeout: 15000 });
        await input.fill('https://youtu.be/pCa9_1ARPgs');
        await page.waitForTimeout(2000);
        await page.locator('button[type="submit"], form button').first().click();

        for (let i = 0; i < 25; i++) {
            const cookies = await context.cookies('https://anything.rip');
            const found = cookies.find((c) => c.name === 'clearance');
            if (found) return found.value;
            if (i % 4 === 2) await tryClickTurnstile(page);
            await page.waitForTimeout(1000);
        }
        return null;
    } catch (err) {
        console.log(`⚠️ Proxy failed (${err.message.slice(0, 80)})`);
        return null;
    } finally {
        await context.close().catch(() => {});
    }
}

async function run() {
    if (!RENDER_URL || !ADMIN_SECRET) {
        throw new Error('Missing RENDER_URL or ADMIN_SECRET env vars');
    }

    const candidates = await findWorkingProxies(3, 240);
    if (FALLBACK_PROXY_URL) {
        candidates.push(FALLBACK_PROXY_URL);
    }

    if (!candidates.length) {
        throw new Error('No working HTTPS proxies found in this run.');
    }

    for (const proxyUrl of candidates) {
        const clearance = await mintWithProxy(proxyUrl);
        if (clearance) {
            const safeLog = proxyUrl.replace(/:\/\/[^@]+@/, '://***@');
            console.log(`🍪 Got clearance cookie via ${safeLog}! Pushing both to Render...`);
            const res = await fetch(RENDER_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-admin-secret': ADMIN_SECRET,
                },
                body: JSON.stringify({ clearance, proxyUrl }),
            });
            const text = await res.text();
            console.log(`🚀 Render response (${res.status}):`, text);
            if (!res.ok) throw new Error(`Render rejected update: HTTP ${res.status}`);
            process.exit(0);
        }
    }

    throw new Error('All tested proxies failed Turnstile.');
}

run().catch((err) => {
    console.error('❌ Failed:', err.message);
    process.exit(1);
});