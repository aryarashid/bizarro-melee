/**
 * Generates the 1200x630 Open Graph / social preview card at web/assets/og-card.png
 * using the live 3D WebGL arena backdrop, game branding, and illustrated fighter portraits.
 *
 * Set PLAYWRIGHT_MODULE to a local playwright module path if not installed in node_modules.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {}
  }
  throw new Error('Playwright not found. Install `playwright` or set PLAYWRIGHT_MODULE=/path/to/playwright');
}

const { chromium } = loadPlaywright();

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const WEB_DIR = fs.realpathSync(path.join(ROOT, 'web'));
const OUT_FILE = path.join(WEB_DIR, 'assets', 'og-card.png');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.glb': 'model/gltf-binary',
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
      const candidate = path.resolve(WEB_DIR, rel);
      if (candidate !== WEB_DIR && !candidate.startsWith(WEB_DIR + path.sep)) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
        res.writeHead(404); res.end('Not found'); return;
      }
      const real = fs.realpathSync(candidate);
      if (!real.startsWith(WEB_DIR + path.sep)) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      const ext = path.extname(real);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(real).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  const { server, port } = await startServer();
  const gpuArgs = process.platform === 'darwin'
    ? ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=metal']
    : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'];
  const browser = await chromium.launch({ headless: true, args: gpuArgs });

  try {
    // 1. Capture live 3D WebGL arena backdrop (Final Obligation) at 1200x630
    let backdropDataUrl = '';
    try {
      const stagePage = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
      await stagePage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
      await stagePage.waitForFunction(() => Boolean(window.__BIZARRO_MELEE__), { timeout: 15000 });
      await stagePage.waitForTimeout(700);
      await stagePage.evaluate(() => {
        const ui = document.getElementById('ui-layer');
        if (ui) ui.style.display = 'none';
        const c2 = document.getElementById('game-canvas');
        if (c2) c2.style.display = 'none';
        window.__BIZARRO_MELEE__.renderStagePreview('final-obligation');
      });
      await stagePage.waitForTimeout(120);
      const buf = await stagePage.screenshot({ type: 'png', animations: 'allow' });
      backdropDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
      await stagePage.close();
    } catch (err) {
      console.warn('WebGL backdrop unavailable, using gradient backdrop:', err.message);
    }

    // 2. Compose the 1200x630 OG card using real game branding & cleanly cropped portraits
    const iconSvg = fs.readFileSync(path.join(WEB_DIR, 'assets', 'icon.svg'), 'utf8');
    const iconDataUrl = `data:image/svg+xml;base64,${Buffer.from(iconSvg).toString('base64')}`;

    const sheetUrls = {};
    for (const n of [1, 2, 3]) {
      const buf = fs.readFileSync(path.join(WEB_DIR, 'assets', 'portraits', `sheet_${n}.jpg`));
      sheetUrls[n] = `data:image/jpeg;base64,${buf.toString('base64')}`;
    }

    const featured = [
      { name: 'FAUX', sheet: 2, col: 1, row: 0, ring: '#38f5ff' },
      { name: 'CAPTAIN PIGEON', sheet: 1, col: 1, row: 2, ring: '#ffdf4d' },
      { name: 'GARTH', sheet: 3, col: 2, row: 1, ring: '#ff5294' },
      { name: 'BARIO', sheet: 1, col: 1, row: 0, ring: '#ffdf4d' },
      { name: 'GIGGLEFLUFF', sheet: 3, col: 2, row: 0, ring: '#ff5294' },
      { name: 'SOURZER', sheet: 1, col: 0, row: 1, ring: '#38f5ff' },
    ];

    const cardPage = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
    await cardPage.setContent(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1200px;
    height: 630px;
    overflow: hidden;
    background: #0b081b;
    color: #f4f7ff;
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  .card {
    position: relative;
    width: 1200px;
    height: 630px;
    overflow: hidden;
    background:
      radial-gradient(circle at 76% 48%, rgba(164, 52, 235, 0.34), transparent 52%),
      radial-gradient(circle at 22% 24%, rgba(56, 245, 255, 0.20), transparent 48%),
      linear-gradient(135deg, #0b081b 0%, #151034 52%, #24103f 100%);
  }
  .backdrop {
    position: absolute;
    inset: 0;
    width: 1200px;
    height: 630px;
    object-fit: cover;
    opacity: 0.38;
    filter: saturate(1.2) contrast(1.08);
    transform: scale(1.06) translateX(64px);
  }
  .scrim {
    position: absolute;
    inset: 0;
    background:
      linear-gradient(95deg, rgba(10, 7, 26, 0.94) 0%, rgba(12, 9, 32, 0.86) 48%, rgba(12, 9, 32, 0.48) 76%, rgba(10, 7, 26, 0.72) 100%),
      radial-gradient(circle at 50% 105%, rgba(56, 245, 255, 0.16), transparent 55%);
  }
  .slash-1 {
    position: absolute;
    top: -120px;
    left: 560px;
    width: 10px;
    height: 900px;
    background: linear-gradient(180deg, transparent, rgba(56, 245, 255, 0.55), rgba(255, 82, 148, 0.55), transparent);
    transform: rotate(12deg);
    filter: blur(1px);
    opacity: 0.65;
  }
  .slash-2 {
    position: absolute;
    top: -120px;
    left: 582px;
    width: 3px;
    height: 900px;
    background: linear-gradient(180deg, transparent, rgba(255, 223, 77, 0.75), transparent);
    transform: rotate(12deg);
    opacity: 0.65;
  }
  .frame-border {
    position: absolute;
    inset: 18px;
    border-radius: 22px;
    border: 1.5px solid rgba(124, 232, 255, 0.28);
    box-shadow: inset 0 0 40px rgba(56, 245, 255, 0.07);
    pointer-events: none;
  }
  .layout {
    position: relative;
    z-index: 2;
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 46px 56px;
    gap: 36px;
  }
  .left {
    width: 560px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
  }
  .eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 7px 16px 7px 9px;
    border-radius: 999px;
    background: rgba(56, 245, 255, 0.13);
    border: 1.5px solid rgba(56, 245, 255, 0.48);
    color: #7ae5ff;
    font-size: 14px;
    font-weight: 800;
    letter-spacing: 0.11em;
    text-transform: uppercase;
    margin-bottom: 22px;
    box-shadow: 0 4px 20px rgba(56, 245, 255, 0.16);
  }
  .eyebrow img {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: block;
  }
  .title-wrap {
    font-family: "Impact", "Arial Black", "Helvetica Neue", system-ui, sans-serif;
    transform: skewX(-7deg);
    line-height: 0.90;
    margin-bottom: 22px;
  }
  .title-top {
    display: block;
    font-size: 46px;
    letter-spacing: 0.22em;
    color: #ffdf4d;
    text-shadow: 0 4px 0 #7a2400, 0 8px 24px rgba(0, 0, 0, 0.65);
    margin-bottom: 4px;
  }
  .title-main {
    display: block;
    font-size: 118px;
    letter-spacing: 0.05em;
    background: linear-gradient(180deg, #ffffff 10%, #7ce8ff 52%, #ff5294 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    filter: drop-shadow(0 7px 0 rgba(0, 0, 0, 0.82)) drop-shadow(0 12px 26px rgba(255, 82, 148, 0.28));
  }
  .tagline {
    font-size: 22px;
    line-height: 1.42;
    color: #dce4ff;
    font-weight: 500;
    margin-bottom: 26px;
    max-width: 510px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-bottom: 28px;
  }
  .chip {
    padding: 8px 14px;
    border-radius: 10px;
    background: rgba(20, 18, 48, 0.90);
    border: 1.5px solid rgba(124, 232, 255, 0.34);
    color: #f4f7ff;
    font-size: 14px;
    font-weight: 800;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    box-shadow: 0 6px 16px rgba(0, 0, 0, 0.36);
  }
  .chip.gold {
    border-color: rgba(255, 223, 77, 0.55);
    color: #ffdf4d;
  }
  .chip.hot {
    border-color: rgba(255, 82, 148, 0.55);
    color: #ff8ab6;
  }
  .footer-url {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    color: #a8b3d6;
    font-size: 16px;
    font-weight: 700;
    letter-spacing: 0.03em;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: #42e695;
    box-shadow: 0 0 12px #42e695;
  }
  .right {
    width: 508px;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 16px;
    transform: rotate(-1.5deg);
  }
  .fighter-card {
    position: relative;
    border-radius: 16px;
    overflow: hidden;
    background: #101833;
    border: 2.5px solid var(--ring, #38f5ff);
    box-shadow: 0 14px 30px rgba(0, 0, 0, 0.55), 0 0 18px rgba(56, 245, 255, 0.14);
  }
  .fighter-card:nth-child(2),
  .fighter-card:nth-child(5) {
    transform: translateY(-10px);
  }
  .fighter-card canvas {
    display: block;
    width: 100%;
    aspect-ratio: 1 / 1;
  }
  .fighter-label {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    padding: 18px 8px 7px;
    background: linear-gradient(180deg, transparent, rgba(8, 6, 22, 0.92) 68%);
    color: #ffffff;
    font-size: 11px;
    font-weight: 900;
    letter-spacing: 0.08em;
    text-align: center;
    text-transform: uppercase;
    text-shadow: 0 1px 4px rgba(0, 0, 0, 0.9);
  }
</style>
</head>
<body>
  <div class="card">
    ${backdropDataUrl ? `<img class="backdrop" src="${backdropDataUrl}" alt="">` : ''}
    <div class="scrim"></div>
    <div class="slash-1"></div>
    <div class="slash-2"></div>
    <div class="frame-border"></div>
    <div class="layout">
      <div class="left">
        <div class="eyebrow">
          <img src="${iconDataUrl}" alt="">
          <span>Free Browser Platform Fighter</span>
        </div>
        <div class="title-wrap">
          <span class="title-top">BIZARRO</span>
          <span class="title-main">MELEE</span>
        </div>
        <p class="tagline">Melee-style physics, 3D WebGL arenas, wavedashing, L-canceling &amp; 4-player chaos. Play instantly in your browser.</p>
        <div class="chips">
          <span class="chip gold">28 Fighters</span>
          <span class="chip">29 Stages</span>
          <span class="chip hot">Up to 4P</span>
          <span class="chip">Keyboard &bull; Pad &bull; Touch</span>
        </div>
        <div class="footer-url">
          <span class="dot"></span>
          <span>bizarro-melee.vercel.app</span>
        </div>
      </div>
      <div class="right" id="showcase"></div>
    </div>
  </div>
</body>
</html>`, { waitUntil: 'load' });

    await cardPage.evaluate(async ({ sheetUrls, featured }) => {
      const loaded = {};
      await Promise.all(
        Object.entries(sheetUrls).map(([num, src]) => new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => { loaded[num] = img; resolve(); };
          img.onerror = reject;
          img.src = src;
        }))
      );

      const showcase = document.getElementById('showcase');
      for (const f of featured) {
        const card = document.createElement('div');
        card.className = 'fighter-card';
        card.style.setProperty('--ring', f.ring);

        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 320;
        const ctx = canvas.getContext('2d');
        const img = loaded[f.sheet];
        const cellW = img.naturalWidth / 3;
        const cellH = img.naturalHeight / 3;
        const padX = cellW * 0.036;
        const padY = cellH * 0.036;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(
          img,
          f.col * cellW + padX,
          f.row * cellH + padY,
          cellW - padX * 2,
          cellH - padY * 2,
          0,
          0,
          320,
          320
        );

        const label = document.createElement('div');
        label.className = 'fighter-label';
        label.textContent = f.name;

        card.appendChild(canvas);
        card.appendChild(label);
        showcase.appendChild(card);
      }
    }, { sheetUrls, featured });

    await cardPage.waitForTimeout(80);
    await cardPage.screenshot({ path: OUT_FILE, type: 'png', animations: 'allow' });
    await cardPage.close();

    const sizeKb = (fs.statSync(OUT_FILE).size / 1024).toFixed(1);
    console.log(`Wrote ${OUT_FILE} (1200x630 PNG, ${sizeKb} KB)`);
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
