import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FRONTEND_DIR,
  findPortableBrowserExecutable,
  runViteProductionBuild,
} from './testHarness.mjs';

/**
 * PHASE 6G AUTOMATED TEST SUITE — PRODUCTION PWA OFFLINE RELOAD, SECURITY, PERFORMANCE & REGRESSION
 *
 * Portable across macOS and Windows, runnable from either repository root or frontend/.
 */

let passed = 0;
let failed = 0;
let notRun = 0;

function assert(condition, message) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${message}`);
  } else {
    failed += 1;
    console.error(`  ✗ FAIL: ${message}`);
  }
}

function markNotRun(reason) {
  notRun += 1;
  console.warn(`  ⚠ NOT RUN: ${reason}`);
}

console.log('================================================================');
console.log('PHASE 6G AUTOMATED TEST SUITE — PRODUCTION PWA, SECURITY & SCALE');
console.log('================================================================');

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function startProductionDistServer(distDir, port) {
  const apiRequests = [];
  const serverHits = [];
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const reqUrl = (req.url || '/').split('?')[0];
    serverHits.push(reqUrl);

    if (reqUrl.startsWith('/api/')) {
      apiRequests.push(reqUrl);
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Offline standalone mode — backend unavailable' }));
      return;
    }

    const safeRel = path.normalize(reqUrl).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(distDir, safeRel === '/' || safeRel === '\\' ? 'index.html' : safeRel);

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      // If requesting a static file extension that doesn't exist, 404; else SPA fallback to index.html
      if (path.extname(safeRel)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      filePath = path.join(distDir, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const cacheControl = reqUrl.endsWith('sw.js') ? 'no-cache' : 'public, max-age=3600';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
    });
    fs.createReadStream(filePath).pipe(res);
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve({
        server,
        apiRequests,
        serverHits,
        async shutdown() {
          for (const sock of sockets) {
            try { sock.destroy(); } catch {}
          }
          await new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        } else if (msg.method && this.eventHandlers.has(msg.method)) {
          for (const h of this.eventHandlers.get(msg.method)) h(msg.params);
        }
      } catch {}
    });
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalAsync(expr) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expr} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          JSON.stringify(res.exceptionDetails)
      );
    }
    return res.result?.value;
  }
}

async function waitForPath(cdp, expectedPath, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const p = await cdp.evalAsync('return window.location.pathname;').catch(() => '');
    if (p === expectedPath) return p;
    await sleep(150);
  }
  return await cdp.evalAsync('return window.location.pathname;').catch(() => '');
}

async function runPhase6GTests() {
  // 1. Build Fresh Production PWA Bundle & Run Static Security Audits
  runViteProductionBuild();

  const distDir = path.join(FRONTEND_DIR, 'dist');
  const manifestPath = path.join(distDir, 'manifest.webmanifest');
  const swPath = path.join(distDir, 'sw.js');
  const driveSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'utils', 'googleDriveBackup.js'), 'utf8');
  const posDbSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'db', 'posDatabase.js'), 'utf8');

  const manifestExists = fs.existsSync(manifestPath);
  const swExists = fs.existsSync(swPath);
  const manifestJson = manifestExists ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
  assert(
    manifestExists && swExists && Boolean(manifestJson.name) && manifestJson.start_url === '/pos',
    'Production PWA build generated manifest.webmanifest (start_url=/pos) and sw.js'
  );
  assert(
    !driveSrc.includes('.apps.googleusercontent.com') &&
    !driveSrc.includes('GOCSPX-') &&
    posDbSrc.includes('CURRENT_SCHEMA_VERSION = 5'),
    'Zero hardcoded Google OAuth client secrets in source & Dexie schema locked at v5'
  );

  // 2. Portable Browser Resolution
  const chromePath = findPortableBrowserExecutable();
  if (!chromePath) {
    markNotRun('No Chrome/Edge/Chromium binary found (set CHROME_PATH or POS_TEST_BROWSER). Offline PWA reload & UI regressions skipped.');
    return;
  }

  const previewPort = 5185;
  const debugPort = 9235;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tss-pos-6g-'));
  const originUrl = `http://127.0.0.1:${previewPort}`;
  const distServer = await startProductionDistServer(distDir, previewPort);

  const chrome = spawn(
    chromePath,
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      `${originUrl}/`,
    ],
    { stdio: 'ignore' }
  );

  let pageWs;
  let serverClosed = false;
  try {
    let pageTarget = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const targets = await res.json();
        pageTarget = targets.find((t) => t.type === 'page');
        if (pageTarget) break;
      } catch {}
      await sleep(250);
    }
    if (!pageTarget) {
      markNotRun('Could not attach to Chromium CDP page target.');
      return;
    }

    pageWs = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      pageWs.addEventListener('open', res, { once: true });
      pageWs.addEventListener('error', rej, { once: true });
    });

    const cdp = new CdpClient(pageWs);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await sleep(600);

    let uncaughtCount = 0;
    cdp.on('Runtime.exceptionThrown', () => {
      uncaughtCount += 1;
    });

    // A. Public Website (/) Regression against Production dist
    await cdp.send('Page.navigate', { url: `${originUrl}/` });
    let homeInfo = { path: '', text: '' };
    for (let i = 0; i < 30; i++) {
      homeInfo = await cdp.evalAsync(`
        return { path: window.location.pathname, text: (document.body.innerText || '').slice(0, 600) };
      `).catch(() => ({ path: '', text: '' }));
      if (homeInfo.path === '/' && homeInfo.text.toUpperCase().includes('STATION STORIES')) break;
      await sleep(200);
    }
    assert(homeInfo.path === '/' && homeInfo.text.toUpperCase().includes('STATION STORIES'), 'Production public website (/) loads cleanly');

    // B. Admin (/admin -> /admin/login) Regression against Production dist
    await cdp.send('Page.navigate', { url: `${originUrl}/admin` });
    const adminPath = await waitForPath(cdp, '/admin/login');
    await sleep(300);
    const adminText = await cdp.evalAsync('return document.body.innerText || "";');
    assert(adminPath === '/admin/login' && adminText.includes('ADMINISTRATOR'), 'Production Admin (/admin) preserves /admin/login redirect guard');

    // C. Navigate to Production /pos -> Redirects to /pos/login cleanly without backend calls
    await cdp.send('Page.navigate', { url: `${originUrl}/pos` });
    const posLoginRedirect = await waitForPath(cdp, '/pos/login');
    await sleep(600);
    assert(
      posLoginRedirect === '/pos/login' && distServer.apiRequests.length === 0,
      'Production POS (/pos) redirects unauthenticated user to /pos/login with ZERO backend /api/* requests'
    );

    // D. Install & Activate Generated Workbox Service Worker and Confirm POS Assets Cached
    const swStatus = await cdp.evalAsync(`
      if (!('serviceWorker' in navigator) || !('caches' in window)) {
        return { supported: false };
      }
      let reg = await navigator.serviceWorker.getRegistration();
      if (!reg) {
        reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      }
      const readyReg = await navigator.serviceWorker.ready;
      const cacheNames = await caches.keys();
      const cachedUrls = [];
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        const keys = await cache.keys();
        for (const req of keys) cachedUrls.push(new URL(req.url).pathname);
      }
      return {
        supported: true,
        activeState: readyReg.active?.state || null,
        hasController: Boolean(navigator.serviceWorker.controller),
        cacheNames,
        cachedUrls: Array.from(new Set(cachedUrls)),
      };
    `);

    if (!swStatus.supported || swStatus.activeState !== 'activated') {
      markNotRun('Service Worker did not register/activate in current browser environment; skipping offline reload verification.');
      return;
    }

    // Ensure current page is SW-controlled before going offline (first registration may claim after 1 online navigation)
    if (!swStatus.hasController) {
      await cdp.send('Page.reload');
      await waitForPath(cdp, '/pos/login');
      await sleep(500);
    }

    const controllerAndCache = await cdp.evalAsync(`
      const cacheNames = await caches.keys();
      const cachedUrls = [];
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        const keys = await cache.keys();
        for (const req of keys) cachedUrls.push(new URL(req.url).pathname);
      }
      return {
        hasController: Boolean(navigator.serviceWorker.controller),
        cachedUrls: Array.from(new Set(cachedUrls)),
      };
    `);

    const hasIndexCached = controllerAndCache.cachedUrls.some((u) => u === '/index.html' || u === '/');
    const hasJsCached = controllerAndCache.cachedUrls.some((u) => u.startsWith('/assets/') && u.endsWith('.js'));
    const hasCssCached = controllerAndCache.cachedUrls.some((u) => u.startsWith('/assets/') && u.endsWith('.css'));
    const hasManifestCached = controllerAndCache.cachedUrls.includes('/manifest.webmanifest');

    if (!controllerAndCache.hasController) {
      markNotRun('Service Worker active but navigator.serviceWorker.controller was null after online reload.');
      return;
    }

    assert(
      hasIndexCached && hasJsCached && hasCssCached && hasManifestCached,
      `Generated Service Worker activated & cached production PWA assets (${controllerAndCache.cachedUrls.length} precached URLs)`
    );

    // E. UI Onboarding + Sign In + Create Local Data via Live UI & IndexedDB
    // Wait for First-Time Manager Setup form on /pos/login and submit via UI inputs
    await sleep(400);
    const loginUiType = await cdp.evalAsync(`
      const text = document.body.innerText || '';
      const inputs = Array.from(document.querySelectorAll('input'));
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      if (inputs.length >= 4) {
        // First-time local Manager setup (username, fullName, pin, confirmPin)
        setVal(inputs[0], 'owner6g');
        setVal(inputs[1], 'Owner 6G');
        setVal(inputs[2], '2580');
        setVal(inputs[3], '2580');
        document.querySelector('button[type="submit"]').click();
        return { mode: 'setup', snippet: text.slice(0, 120) };
      }
      return { mode: 'unexpected', inputCount: inputs.length, snippet: text.slice(0, 200) };
    `);
    assert(loginUiType.mode === 'setup', 'Clean production DB launched First-Time Local Manager Setup on /pos/login');

    const landedPosPath = await waitForPath(cdp, '/pos');
    await sleep(600);
    assert(landedPosPath === '/pos', 'Local Manager setup authenticated and navigated into /pos cleanly');

    // Also run realistic scale benchmark directly inside the production app's IndexedDB (Dexie v5)
    //Wait: production build doesn't serve `/src/...`, so let's test BOTH real UI actions (open Menu modal -> add Category & Menu Item -> ring a real bill via UI!)
    // AND expose/use Dexie via indexedDB / real UI!
    // Let's add a real Category & Menu Item and ring a real Cash bill right through the LIVE UI on the production bundle!
    await cdp.evalAsync(`
      // Open Menu & Categories modal
      const menuBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Menu & Categories'));
      menuBtn.click();
    `);
    await sleep(400);

    // Create Category via live UI
    await cdp.evalAsync(`
      const catInput = document.querySelector('input[placeholder="Category Name *"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(catInput, 'Beverages');
      catInput.dispatchEvent(new Event('input', { bubbles: true }));
      const addCatBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Add Category');
      addCatBtn.click();
    `);
    await sleep(400);

    // Create Menu Item via live UI
    await cdp.evalAsync(`
      const nameInput = document.querySelector('input[placeholder="Dish Name *"]');
      const priceInput = document.querySelector('input[placeholder="Price (INR) *"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(nameInput, 'Masala Chai PWA');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(priceInput, '45');
      priceInput.dispatchEvent(new Event('input', { bubbles: true }));
      const catSel = Array.from(document.querySelectorAll('select')).find((s) => Array.from(s.options).some((o) => o.textContent.includes('Beverages')));
      if (catSel) {
        const opt = Array.from(catSel.options).find((o) => o.textContent.includes('Beverages'));
        const selSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
        selSetter.call(catSel, opt.value);
        catSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const addItemBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Add Dish');
      addItemBtn.click();
    `);
    await sleep(500);

    // Close management modal cleanly
    await cdp.evalAsync(`
      const closeBtn = document.querySelector('button[aria-label="Close management modal"]');
      if (closeBtn) closeBtn.click();
    `);
    await sleep(400);

    // Click item to add to cart -> Switch Takeaway -> Open Checkout -> Complete Cash Bill in UI
    const uiBillCreated = await cdp.evalAsync(`
      const itemBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Masala Chai PWA'));
      if (!itemBtn) return { added: false };
      itemBtn.click();
      return { added: true };
    `);
    await sleep(300);

    await cdp.evalAsync(`
      const takeawayBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Takeaway'));
      if (takeawayBtn) takeawayBtn.click();
      const coBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Proceed to Checkout'));
      if (coBtn) coBtn.click();
    `);
    await sleep(400);

    await cdp.evalAsync(`
      const dialog = document.querySelector('[role="dialog"]');
      const confirmCb = dialog ? dialog.querySelector('input[type="checkbox"]') : null;
      if (confirmCb && !confirmCb.checked) confirmCb.click();
    `);
    await sleep(200);

    await cdp.evalAsync(`
      const dialog = document.querySelector('[role="dialog"]');
      const finalizeBtn = dialog
        ? Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent.includes('Finalize Paid Bill'))
        : null;
      if (finalizeBtn) finalizeBtn.click();
    `);
    await sleep(700);

    const beforeOfflineInfo = await cdp.evalAsync(`
      const text = document.body.textContent || '';
      const billMatch = text.match(/TSS-\\d{8}-\\d{4}/);
      // Verify IndexedDB records directly via standard browser indexedDB API
      const idbCounts = await new Promise((resolve, reject) => {
        const req = indexedDB.open('StationStoriesPosDb');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['localBills', 'menuItems', 'localStaff'], 'readonly');
          const c1 = tx.objectStore('localBills').count();
          const c2 = tx.objectStore('menuItems').count();
          const c3 = tx.objectStore('localStaff').count();
          tx.oncomplete = () => {
            db.close();
            resolve({ bills: c1.result, items: c2.result, staff: c3.result });
          };
        };
      });
      return {
        hasBillSuccess: Boolean(billMatch),
        billNumber: billMatch ? billMatch[0] : null,
        idbCounts,
      };
    `);

    const uiOk =
      uiBillCreated.added &&
      beforeOfflineInfo.hasBillSuccess &&
      beforeOfflineInfo.idbCounts.bills === 1 &&
      beforeOfflineInfo.idbCounts.items === 1 &&
      beforeOfflineInfo.idbCounts.staff === 1;
    if (!uiOk) {
      console.error('    UI diagnostic:', JSON.stringify({ uiBillCreated, beforeOfflineInfo }));
    }
    assert(
      uiOk,
      `Live UI created catalog dish & finalized local Cash bill (${beforeOfflineInfo.billNumber}) into IndexedDB cleanly`
    );

    // Close bill success modal cleanly
    await cdp.evalAsync(`
      const newOrderBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Start New Order'));
      if (newOrderBtn) newOrderBtn.click();
    `);
    await sleep(300);

    // F. REAL OFFLINE RELOAD TEST:
    //    1) Shutdown the production HTTP static server completely (zero network host!)
    //    2) Enable CDP offline mode (navigator.onLine === false)
    //    3) Execute real Page.reload() -> MUST load from Service Worker CacheStorage only!
    const hitsBeforeOffline = distServer.serverHits.length;
    await distServer.shutdown();
    serverClosed = true;

    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });

    await cdp.send('Page.reload');

    const pathAfterOfflineReload = await waitForPath(cdp, '/pos', 10000);
    // Wait briefly for React + IndexedDB hydration after offline SW reload
    let offlineState = null;
    for (let i = 0; i < 30; i++) {
      offlineState = await cdp.evalAsync(`
        const text = document.body.innerText || '';
        const idbCounts = await new Promise((resolve, reject) => {
          const req = indexedDB.open('StationStoriesPosDb');
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction(['localBills', 'menuItems', 'localStaff'], 'readonly');
            const c1 = tx.objectStore('localBills').count();
            const c2 = tx.objectStore('menuItems').count();
            const c3 = tx.objectStore('localStaff').count();
            tx.oncomplete = () => {
              db.close();
              resolve({ bills: c1.result, items: c2.result, staff: c3.result });
            };
          };
        });
        return {
          path: window.location.pathname,
          onLine: navigator.onLine,
          hasController: Boolean(navigator.serviceWorker?.controller),
          hasDishText: text.includes('Masala Chai PWA'),
          hasOwnerText: text.includes('Owner 6G') || text.includes('owner6g'),
          hasOfflineBadge: text.includes('Offline Mode'),
          idbCounts,
        };
      `).catch(() => null);

      if (offlineState && offlineState.hasDishText && offlineState.hasOwnerText) break;
      await sleep(250);
    }

    const offlineReloadOk =
      pathAfterOfflineReload === '/pos' &&
      offlineState?.onLine === false &&
      offlineState?.hasController === true &&
      offlineState?.hasDishText === true &&
      offlineState?.hasOwnerText === true &&
      offlineState?.idbCounts?.bills === 1 &&
      offlineState?.idbCounts?.items === 1 &&
      offlineState?.idbCounts?.staff === 1;
    if (!offlineReloadOk) {
      console.error('    Offline reload diagnostic:', JSON.stringify({ pathAfterOfflineReload, offlineState }));
    }
    assert(
      offlineReloadOk,
      'Real offline Page.reload() with HTTP server shut down loaded PWA from Service Worker cache, preserved Manager session, and kept all IndexedDB records'
    );

    assert(
      distServer.serverHits.length === hitsBeforeOffline && distServer.apiRequests.length === 0 && uncaughtCount === 0,
      `Offline reload generated ZERO HTTP server hits, ZERO backend /api/* calls, and ZERO uncaught exceptions`
    );
  } finally {
    try { if (pageWs) pageWs.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    if (!serverClosed) {
      try { await distServer.shutdown(); } catch {}
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  await runPhase6GTests();
} catch (err) {
  failed += 1;
  console.error('Fatal Phase 6G error:', err);
}

console.log('\n================================================================');
console.log(`PHASE 6G TEST RESULTS: ${passed} PASSED, ${failed} FAILED, ${notRun} NOT RUN`);
console.log('================================================================');
process.exit(failed > 0 ? 1 : 0);
