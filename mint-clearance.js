const { chromium } = require('patchright');

const RENDER_URL = process.env.RENDER_URL; // e.g. https://anythingrip-api.onrender.com/admin/clearance
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const PROXY_URL = process.env.PROXY_URL;   // e.g. http://user:pass@ip:port

function parseProxy(proxyUrl) {
    if (!proxyUrl) return undefined;
    const u = new URL(proxyUrl);
    return {
        server: `${u.protocol}//${u.hostname}:${u.port}`,
        username: decodeURIComponent(u.username || ''),
        password: decodeURIComponent(u.password || ''),
    };
}

async function run() {
    if (!RENDER_URL || !ADMIN_SECRET) {
        throw new Error('Missing RENDER_URL or ADMIN_SECRET env vars');
    }

    console.log('🔐 Launching Patchright via proxy to mint 24h clearance cookie...');
    const context = await chromium.launchPersistentContext('/tmp/anythingrip-profile', {
        headless: false, // Runs inside xvfb-run so Turnstile sees a real display
        channel: 'chrome',
        proxy: parseProxy(PROXY_URL),
        viewport: { width: 1280, height: 720 },
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    const page = await context.newPage();
    try {
        await page.goto('https://anything.rip/', { waitUntil: 'domcontentloaded', timeout: 30000 });
        const input = page.locator('#_08e130, textarea, input[type="url"], input[type="text"]').first();
        await input.waitFor({ state: 'visible', timeout: 20000 });
        await input.fill('https://youtu.be/pCa9_1ARPgs');
        await page.waitForTimeout(3000);
        await page.locator('button[type="submit"], form button').first().click();

        let clearance = null;
        for (let i = 0; i < 35; i++) {
            const cookies = await context.cookies('https://anything.rip');
            const found = cookies.find((c) => c.name === 'clearance');
            if (found) {
                clearance = found.value;
                break;
            }
            await page.waitForTimeout(1000);
        }

        if (!clearance) throw new Error('Timed out waiting for clearance cookie');
        console.log('🍪 Got clearance cookie! Pushing to Render...');

        const res = await fetch(RENDER_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-admin-secret': ADMIN_SECRET,
            },
            body: JSON.stringify({ clearance }),
        });

        const text = await res.text();
        console.log(`🚀 Render response (${res.status}):`, text);
        if (!res.ok) throw new Error(`Render rejected cookie: HTTP ${res.status}`);
    } finally {
        await context.close().catch(() => {});
    }
}

run().catch((err) => {
    console.error('❌ Failed:', err.message);
    process.exit(1);
});