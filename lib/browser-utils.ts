import type { Browser } from 'puppeteer';

const CLOSE_TIMEOUT_MS = 10000;

// Registry of every browser launched by the scrapers that has not been closed yet.
// Stored on globalThis so duplicate module instances (hot reload, separate
// bundles) share one registry with the single set of shutdown handlers.
const REGISTRY_KEY = '__browserUtilsLiveBrowsers';
const registryHost = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Set<Browser> };
const liveBrowsers: Set<Browser> = registryHost[REGISTRY_KEY] ?? (registryHost[REGISTRY_KEY] = new Set<Browser>());

/**
 * Track a freshly launched browser so it can be cleaned up on process shutdown.
 * Call right after each successful puppeteer.launch().
 */
export function registerBrowser(browser: Browser): void {
  liveBrowsers.add(browser);
  installShutdownHandlers();
}

/**
 * Close a Puppeteer browser reliably.
 *
 * Tries a graceful close first (which also lets Puppeteer delete its temporary
 * /tmp/puppeteer_dev_chrome_profile-* directory). If that throws or hangs, the
 * Chromium process is force-killed so no orphaned processes are left behind
 * in the container. Never throws.
 */
export async function closeBrowser(browser: Browser | null | undefined): Promise<void> {
  if (!browser) return;

  liveBrowsers.delete(browser);

  try {
    await Promise.race([
      browser.close(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('browser.close() timed out')), CLOSE_TIMEOUT_MS)
      ),
    ]);
  } catch (error) {
    console.error('[Browser] Graceful close failed, killing process:', error);
    try {
      browser.process()?.kill('SIGKILL');
    } catch (killError) {
      console.error('[Browser] Failed to kill browser process:', killError);
    }
  }
}

/**
 * Close every registered browser. Never throws.
 */
export async function closeAllBrowsers(): Promise<void> {
  const browsers = Array.from(liveBrowsers);
  await Promise.all(browsers.map(browser => closeBrowser(browser)));
}

const HANDLERS_FLAG = '__browserUtilsShutdownHandlersInstalled';

/**
 * Install process shutdown handlers once per process (guarded on globalThis so
 * hot reload or duplicate module instances don't stack handlers).
 */
function installShutdownHandlers(): void {
  const g = globalThis as typeof globalThis & { [HANDLERS_FLAG]?: boolean };
  if (g[HANDLERS_FLAG]) return;
  g[HANDLERS_FLAG] = true;

  const onSignal = (signal: NodeJS.Signals) => {
    console.log(`[Browser] Received ${signal}, closing ${liveBrowsers.size} browser(s)...`);
    closeAllBrowsers().finally(() => process.exit(0));
  };

  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  // Last resort: synchronously kill any browser still alive when the process exits
  process.once('exit', () => {
    for (const browser of liveBrowsers) {
      try {
        browser.process()?.kill('SIGKILL');
      } catch {
        // ignore - process is exiting
      }
    }
  });
}
