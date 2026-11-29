const { chromium } = require('patchright');

const RENDER_URL = process.env.RENDER_URL;
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const PROXY_URL = process.env.PROXY_URL;

function parseProxy(proxyUrl) {
    if (!proxyUrl) return undefined;
    const u = new URL(proxyUrl);
    return {
        server: `${u.protocol}//${u.hostname}:${u.port}`,
        username: decodeURIComponent(u.username || ''),
        password: decodeURIComponent(u.password || ''),
    };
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

async function run() {
    if (!RENDER_URL || !ADMIN_SECRET) {
        throw new Error('Missing RENDER_URL or ADMIN_SECRET env vars');
    }

    console.log('🔐 Launching Patchright via proxy to mint 24h clearance cookie...');
    const context = await chromium.launchPersistentContext('/tmp/anythingrip-profile', {
        headless: false,
        channel: 'chrome',
        proxy: parseProxy(PROXY_URL),
        viewport: { width: 1280, height: 720 },
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    const page = await context.newPage();
    try {
        await page.goto('https://anything.rip/', { waitUntil: 'domcontentloaded', timeout: 30000 });
        console.log('📄 Loaded page:', await page.title());

        const input = page.locator('#_08e130, textarea, input[type="url"], input[type="text"]').first();
        await input.waitFor({ state: 'visible', timeout: 20000 });
        await input.fill('https://youtu.be/pCa9_1ARPgs');
        await page.waitForTimeout(2000);
        await page.locator('button[type="submit"], form button').first().click();

        let clearance = null;
        for (let i = 0; i < 40; i++) {
            const cookies = await context.cookies('https://anything.rip');
            const found = cookies.find((c) => c.name === 'clearance');
            if (found) {
                clearance = found.value;
                break;
            }
            // Every 4 seconds, check if Turnstile checkbox is waiting for a click
            if (i % 4 === 2) {
                await tryClickTurnstile(page);
            }
            await page.waitForTimeout(1000);
        }

        if (!clearance) {
            const cookies = await context.cookies('https://anything.rip');
            const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 400));
            console.log('🍪 Cookies present:', cookies.map((c) => c.name));
            console.log('📝 Page text:', bodyText);
            throw new Error('Timed out waiting for clearance cookie');
        }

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