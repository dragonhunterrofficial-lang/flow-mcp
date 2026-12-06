// Browser discovery and connection.
//
// A user should not have to know that this tool drives a browser. So:
//   1. look for a browser that can be driven AND already has a Flow session
//   2. if one exists, use it — the default browser first
//   3. if none, say exactly which browser to install and how to sign in
//
// Playwright can only drive its own patched Firefox, plus any Chromium/Chrome
// build and the bundled WebKit. A stock Firefox profile from the distro cannot
// be attached to directly, which is why the "copy the session" path exists.
import { firefox, chromium, webkit } from 'playwright';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

const log = (...a) => console.error('[flow-browser]', ...a);

export const HOME = os.homedir();

// Where a browser keeps its real, signed-in profile.
const CHROMIUM_BRANDS = [
  { id: 'chrome', label: 'Google Chrome', engine: chromium,
    bin: ['google-chrome', 'google-chrome-stable'],
    profile: ['~/.config/google-chrome'],
    install: { linux: 'sudo apt install google-chrome-stable (or download from google.com/chrome)' } },
  { id: 'chromium', label: 'Chromium', engine: chromium,
    bin: ['chromium', 'chromium-browser'],
    profile: ['~/.config/chromium'],
    install: { linux: 'sudo apt install chromium' } },
  { id: 'brave', label: 'Brave', engine: chromium,
    bin: ['brave-browser', 'brave'],
    profile: ['~/.config/BraveSoftware/Brave-Browser'],
    install: { linux: 'sudo apt install brave-browser' } },
  { id: 'edge', label: 'Microsoft Edge', engine: chromium,
    bin: ['microsoft-edge', 'microsoft-edge-stable'],
    profile: ['~/.config/microsoft-edge'],
    install: { linux: 'download from microsoft.com/edge' } },
  { id: 'vivaldi', label: 'Vivaldi', engine: chromium,
    bin: ['vivaldi', 'vivaldi-stable'],
    profile: ['~/.config/vivaldi'],
    install: { linux: 'download from vivaldi.com' } },
];

const FIREFOX_PROFILES = ['~/.mozilla/firefox', '~/snap/firefox/common/.mozilla/firefox'];

const expand = p => p.replace(/^~/, HOME);
const exists = p => { try { return fs.existsSync(expand(p)); } catch { return false; } };
const which = bin => {
  for (const b of bin) {
    try { return execFileSync('command', ['-v', b], { shell: '/bin/bash', encoding: 'utf8' }).trim() || null; }
    catch { /* next */ }
  }
  return null;
};
const dirSize = p => {
  try {
    const st = fs.statSync(expand(p));
    if (!st.isDirectory()) return 0;
    return fs.readdirSync(expand(p)).length;
  } catch { return 0; }
};

// The Firefox profile Playwright can actually launch. Playwright's patched build
// reads a normal profile directory, so the session only needs copying in.
export function firefoxState() {
  const bundled = firefox.executablePath?.() || null;
  const hasBundled = !!(bundled && fs.existsSync(bundled));
  // our working copy, created by sync-cookies.sh or by signing in directly
  const work = process.env.FLOW_PROFILE || path.join(HOME, '.flow-firefox-profile');
  const workReady = exists(work) && fs.existsSync(path.join(expand(work), 'cookies.sqlite'));

  const sources = FIREFOX_PROFILES.filter(exists).map(p => ({ path: expand(p), size: dirSize(p) }));
  const systemBin = which(['firefox', 'firefox-esr']);
  return {
    id: 'firefox', label: 'Firefox',
    systemBinary: systemBin,
    playwrightReady: hasBundled,
    profile: expand(work),
    profileReady: workReady,
    sourceProfiles: sources,
    usable: hasBundled && workReady,
  };
}

export function chromiumStates() {
  return CHROMIUM_BRANDS.map(b => {
    const bin = which(b.bin);
    const prof = b.profile.map(p => expand(p)).find(exists) || null;
    return {
      id: b.id, label: b.label, engine: b.engine,
      binary: bin, profile: prof,
      playwrightReady: !!(bin && !/snap/.test(bin)),
      profileReady: !!prof,
      usable: !!(bin && !/snap/.test(bin) && prof),
      install: b.install.linux,
    };
  });
}

// What is on this machine, and what the user has to do about it.
export function detect() {
  const ff = firefoxState();
  const cr = chromiumStates();
  const usable = [
    ...(ff.usable ? [{ id: 'firefox', label: 'Firefox', profile: ff.profile }] : []),
    ...cr.filter(c => c.usable).map(c => ({ id: c.id, label: c.label, profile: c.profile })),
  ];

  let xdg = null;
  try { xdg = execFileSync('xdg-settings', ['get', 'default-web-browser'], { encoding: 'utf8' }).trim(); } catch { /* none */ }

  return {
    usable,
    defaultBrowser: xdg,
    preferred: usable.find(u => xdg && xdg.includes(u.id)) || usable[0] || null,
    firefox: ff,
    chromium: cr,
    webkit: { playwrightReady: !!fs.existsSync(webkit.executablePath?.() || '') },
  };
}

// The instruction block a caller turns into a message for the user. Written to be
// shown verbatim — no jargon, no "Playwright", just what to click.
export function setupGuide() {
  const d = detect();
  if (d.preferred) {
    return {
      ready: true,
      browser: d.preferred.label,
      profile: d.preferred.profile,
      message:
        `Connected through ${d.preferred.label}. ` +
        `If Flow asks you to sign in, sign in inside the window that opens — once is enough, ` +
        `the session is remembered in ${d.preferred.profile}.`,
    };
  }

  const have = [];
  if (d.firefox.systemBinary) have.push('Firefox is installed');
  for (const c of d.chromium) if (c.binary) have.push(`${c.label} is installed`);

  const steps = [];
  // Firefox is installed but no usable profile yet — cheapest path, no new install.
  if (d.firefox.playwrightReady && d.firefox.systemBinary) {
    steps.push({
      do: 'sign in once with the Flow profile',
      cmd: `firefox --profile ${d.firefox.profile} https://flow.google.com/`,
      why: 'Sign in with the Google account that owns your Flow credits, then close the window. ' +
           'The MCP reuses that session from then on.',
    });
    steps.push({
      do: 'or reuse your existing signed-in Firefox',
      cmd: 'cd ~/flow-mcp && ./sync-cookies.sh',
      why: 'Copies the session out of your normal Firefox profile so you do not sign in twice.',
    });
  } else {
    steps.push({
      do: 'install a browser this tool can drive',
      cmd: d.firefox.playwrightReady
        ? 'sudo apt install firefox'
        : 'npx playwright install chromium',
      why: 'Firefox is not installed, or the installed build cannot be automated. ' +
           'Chromium is the smallest reliable option; Firefox works too with `npx playwright install firefox`.',
    });
    steps.push({
      do: 'sign in to Google Flow once',
      cmd: 'firefox --profile ~/.flow-firefox-profile https://flow.google.com/',
      why: 'Use the Google account that owns the Flow credits. One sign-in is enough.',
    });
  }

  return {
    ready: false,
    detected: have,
    steps,
    message:
      'No browser with a Flow session was found. ' +
      (have.length ? `${have.join(', ')}, ` : '') +
      'but nothing is signed in to Flow yet. Pick one path below — it takes about a minute.',
  };
}

// Launch the best available browser and hand back a page on flow.google.com.
// Chromium brands reuse the user's own profile directory directly, so an
// already-signed-in Chrome needs no copying at all.
export async function launch(browserId) {
  const d = detect();
  const choice = browserId ? d.usable.find(u => u.id === browserId) : d.preferred;
  if (!choice) throw new Error(setupGuide().message);

  const opts = {
    headless: process.env.FLOW_HEADLESS !== '0',
    timeout: 60000,
    acceptDownloads: true,
    viewport: { width: 1600, height: 1000 },
  };

  let ctx;
  try {
    if (choice.id === 'firefox') {
      ctx = await firefox.launchPersistentContext(choice.profile, opts);
    } else {
      const brand = d.chromium.find(c => c.id === choice.id);
      // `channel` makes Playwright prefer the real branded Chrome over Chromium.
      ctx = await brand.engine.launchPersistentContext(choice.profile, {
        ...opts,
        channel: choice.id === 'chrome' ? 'chrome' : undefined,
        args: ['--no-first-run', '--no-default-browser-check'],
      });
    }
  } catch (e) {
    // A crashed or SIGKILLed run leaves profile lock files behind, and every
    // later launch then dies with "Firefox is already running" — the single most
    // common way this tool appeared broken. Clear the stale locks and retry once.
    if (!/already running|Failed to launch|SingletonLock|ProcessSingleton/i.test(e.message)) throw e;
    log('stale profile lock detected — clearing and retrying');
    for (const f of ['lock', '.parentlock', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      fs.rmSync(path.join(expand(choice.profile), f), { force: true });
    }
    if (choice.id === 'firefox') {
      ctx = await firefox.launchPersistentContext(choice.profile, opts);
    } else {
      const brand = d.chromium.find(c => c.id === choice.id);
      ctx = await brand.engine.launchPersistentContext(choice.profile, {
        ...opts,
        channel: choice.id === 'chrome' ? 'chrome' : undefined,
        args: ['--no-first-run', '--no-default-browser-check'],
      });
    }
  }

  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto('https://flow.google.com/', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForTimeout(5000);
  return { ctx, page, browser: choice, signedIn: !page.url().includes('/about') };
}
