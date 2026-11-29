const { chromium } = require('patchright');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');

const RENDER_URL = process.env.RENDER_URL;
const ADMIN_SECRET = process.env.ADMIN_SECRET;

const PROXY_FEEDS = [
    'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/https/data.txt',
    'https://cdn.jsdelivr.net/gh/proxyscrape/free-proxy-list@main/proxies/protocols/https/data.txt',
];

async function fetchProxyList() {
    const set = new Set();
    for (const url of PROXY_FEEDS) {
        try {
            const res = await fetch(url);
            if (!res.ok) continue;
            const text = await res.text();
            for (const line of text.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (trimmed && /^https?:\/\/.+:\d+$/i.test(trimmed)) {
                    set.add(trimmed);
                }
            }
        } catch {}
    }
    return [...set].sort(() => Math.random() - 0.5);
}

function testProxy(proxyUrl, timeoutMs = 2500) {
    return new Promise((resolve) => {
        const start = Date.now();
        const req = https.request(
            {
                hostname: 'anything.rip',
                port: 443,
                path: '/favicon.ico',
                method: 'HEAD',
                agent: new HttpsProxyAgent(proxyUrl),
                timeout: timeoutMs,
            },
            (res) => {
                res.resume();
                resolve(res.statusCode < 500 ? { proxyUrl, ms: Date.now() - start } : null);
            }
        );
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
        req.end();
    });
}

// Races batches of 40 and stops IMMEDIATELY once `needed` fast proxies pass
async function findWorkingProxies(needed = 3, maxToTest = 120) {
    console.log('🌐 Fetching live free HTTPS proxy lists...');
    const all = (await fetchProxyList()).slice(0, maxToTest);
    console.log(`⚡ Racing up to ${all.length} proxies (stopping as soon as ${needed} respond)...`);

    const working = [];

    for (let i = 0; i < all.length && working.length < needed; i += 40) {
        const batch = all.slice(i, i + 40);

        await new Promise((resolve) => {
            let pending = batch.length;
            let done = false;

            const finish = () => {
                if (!done) {
                    done = true;
                    resolve();
                }
            };

            for (const proxyUrl of batch) {
                testProxy(proxyUrl, 2500).then((result) => {
                    if (result && working.length < needed) {
                        working.push(result);
                        console.log(`  ✅ Fast proxy (${result.ms}ms): ${result.proxyUrl}`);
                        if (working.length >= needed) return finish();
                    }
                    if (--pending === 0) finish();
                });
            }
        });
    }

    working.sort((a, b) => a.ms - b.ms);
    return working.map((w) => w.proxyUrl);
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
    console.log(`🔐 Trying proxy: ${proxyUrl}`);
    const context = await chromium.launchPersistentContext(`/tmp/profile-${Date.now()}`, {
        headless: false,
        channel: 'chrome',
        proxy: { server: proxyUrl },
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

    const workingProxies = await findWorkingProxies(3, 120);
    if (!workingProxies.length) {
        throw new Error('No working free HTTPS proxies found in this run.');
    }

    for (const proxyUrl of workingProxies) {
        const clearance = await mintWithProxy(proxyUrl);
        if (clearance) {
            console.log(`🍪 Got clearance cookie via ${proxyUrl}! Pushing both to Render...`);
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
            return;
        }
    }

    throw new Error('All tested free proxies failed Turnstile.');
}

run().catch((err) => {
    console.error('❌ Failed:', err.message);
    process.exit(1);
});