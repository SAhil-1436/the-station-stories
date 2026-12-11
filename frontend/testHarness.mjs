import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const FRONTEND_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(FRONTEND_DIR, '..');
export const VITE_CLI_PATH = path.join(FRONTEND_DIR, 'node_modules', 'vite', 'bin', 'vite.js');

/**
 * Resolves a Chromium-based browser executable cleanly across macOS, Windows, and Linux.
 * Supports explicit overrides via POS_TEST_BROWSER or CHROME_PATH environment variables.
 * Returns null if no executable is available so callers can report NOT RUN cleanly.
 */
export function findPortableBrowserExecutable() {
  const envOverride = process.env.POS_TEST_BROWSER || process.env.CHROME_PATH;
  if (envOverride) {
    const cleaned = envOverride.trim().replace(/^"(.*)"$/, '$1');
    if (cleaned && fs.existsSync(cleaned)) {
      return cleaned;
    }
    return null;
  }

  const candidates = [];

  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      path.join(os.homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
    );
  } else if (process.platform === 'win32') {
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Chromium', 'Application', 'chrome.exe')
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium'
    );
  }

  const direct = candidates.find((p) => p && fs.existsSync(p));
  if (direct) return direct;

  // Fallback PATH lookup across macOS/Linux/Windows
  const cmds = process.platform === 'win32'
    ? ['chrome.exe', 'msedge.exe']
    : ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge'];
  const locator = process.platform === 'win32' ? 'where' : 'which';

  for (const bin of cmds) {
    try {
      const out = execFileSync(locator, [bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
      if (first) return first;
    } catch {
      // Ignore missing PATH candidate
    }
  }

  return null;
}

/**
 * Spawns Vite CLI directly using the current Node executable so it runs portably
 * from repository root or frontend/ on macOS, Windows, and Linux without npx/shell issues.
 */
export function spawnViteDevServer({ port, host = '127.0.0.1' }) {
  if (!fs.existsSync(VITE_CLI_PATH)) {
    throw new Error(`Vite CLI not found at ${VITE_CLI_PATH}. Run npm install inside frontend/ first.`);
  }
  return spawn(
    process.execPath,
    [VITE_CLI_PATH, '--port', String(port), '--host', host, '--strictPort'],
    {
      cwd: FRONTEND_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
}

/**
 * Runs Vite production build using current Node executable cleanly.
 */
export function runViteProductionBuild() {
  if (!fs.existsSync(VITE_CLI_PATH)) {
    throw new Error(`Vite CLI not found at ${VITE_CLI_PATH}. Run npm install inside frontend/ first.`);
  }
  execFileSync(process.execPath, [VITE_CLI_PATH, 'build'], {
    cwd: FRONTEND_DIR,
    stdio: 'pipe',
  });
}

export async function waitForHttpReady(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

export function reportBrowserUnavailableAndExit(suiteName, stats) {
  const hint = 'No Chrome/Edge/Chromium binary found (set CHROME_PATH or POS_TEST_BROWSER).';
  console.warn(`\n  ⚠ NOT RUN (browser-dependent checks): ${hint}`);
  console.log('\n================================================================');
  console.log(`${suiteName}: ${stats.passed} PASSED, ${stats.failed} FAILED, ${stats.notRun || 1} NOT RUN`);
  console.log('================================================================');
}
