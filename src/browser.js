import path from 'path';
import fs from 'fs';
import { launch, detect, setupGuide } from './browsers.js';

// Same rule as project.js: resolve next to the package, never to one machine's
// home directory.
const OUT = process.env.FLOW_OUTPUT ||
  path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'output');
fs.mkdirSync(OUT, { recursive: true });

let ctx = null, page = null, active = null;

export async function connect(browserId) {
  if (page && !page.isClosed()) return page;
  const r = await launch(browserId || process.env.FLOW_BROWSER);
  ctx = r.ctx; page = r.page; active = r.browser;
  if (!r.signedIn) {
    // Don't throw: the caller may want to drive the sign-in themselves. Say what
    // to do instead of dying with a stack trace.
    throw new Error(
      `${r.browser.label} opened but is not signed in to Google Flow. ` +
      `Sign in inside the browser window (it stays open), then call this again. ` +
      `Session is remembered in ${r.browser.profile}.`
    );
  }
  return page;
}

export function currentBrowser() {
  return active ? { id: active.id, label: active.label, profile: active.profile } : null;
}

export function browserReport() {
  return { ...detect(), guide: setupGuide() };
}

// Flow's generator lives inside a project. Open the newest one, or create one.
export async function ensureProject(page) {
  if (page.url().includes('/project/')) return page.url();
  const existing = page.locator('a[href*="/project/"]').first();
  if (await existing.count().catch(() => 0)) {
    await existing.click();
  } else {
    await page.getByText('New project', { exact: false }).first().click();
  }
  await page.waitForURL(/\/project\//, { timeout: 60000 });
  await page.waitForTimeout(6000);
  return page.url();
}

export function getPage() {
  if (!page) throw new Error('Not connected. Call flow_connect first.');
  return page;
}

// A throwaway tab in the same authenticated context. Keeps the Flow tab's
// state intact while we scrape something else.
export async function withTempPage(fn) {
  if (!ctx) throw new Error('Not connected. Call flow_connect first.');
  const p = await ctx.newPage();
  try { return await fn(p); } finally { await p.close().catch(() => {}); }
}

export async function close() {
  if (ctx) await ctx.close();
  ctx = null; page = null; active = null;
}

export function outputDir() { return OUT; }
