// Core Flow actions. Shared by the MCP server and any batch runner so there is
// exactly one submit/wait/download path.
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const run = promisify(execFile);
const log = (...a) => console.error('[flow]', ...a);

export const RATIO = { '16:9': '16:9', '9:16': '9:16', '1:1': '1:1' };

// The project's media grid holds images AND videos in one virtualised window,
// so every grid query must span both custom elements.
export const GRID = 'flow-video-tile,flow-image-tile';

export async function submitPrompt(page, text, clear = true) {
  const box = page.locator('.ProseMirror').first();
  await box.waitFor({ state: 'visible', timeout: 60000 });
  await box.click();
  // Control+A + Backspace wipes the WHOLE composer, including attached character
  // chips. Clearing must therefore happen BEFORE attaching, never after.
  if (clear) {
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
  }
  // insertText, not type(): a 900-char prompt at delay 5 blows the 30s action
  // timeout and kills the batch mid-run.
  await page.keyboard.insertText(text);
  await page.waitForTimeout(900);

  // The send button moves around between builds, and with chips in the composer
  // Enter sometimes just adds a newline. Try each route and confirm by the
  // composer actually emptying — that is the only honest signal it was sent.
  const routes = [
    () => page.locator('[aria-label="Start generation"]').first().click({ timeout: 4000 }),
    () => page.locator('[aria-label*="Generate"], [aria-label*="Send"], [aria-label*="Create"]').first().click({ timeout: 4000 }),
    () => page.keyboard.press('Enter'),
  ];
  for (const route of routes) {
    await route().catch(() => {});
    await page.waitForTimeout(2500);
    const left = await page.evaluate(() =>
      ((document.querySelector('.ProseMirror') || {}).innerText || '').trim().length);
    if (left < 5) return true;
  }
  log('  submit: composer still holds the prompt');
  return false;
}

// Empty the composer without touching anything else. Used before attaching.
export async function clearComposer(page) {
  const box = page.locator('.ProseMirror').first();
  if (!(await box.count().catch(() => 0))) return;
  await box.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(600);
}

export const tileCount = page => page.locator(GRID).count();

// The media grid is a virtualised window: it holds a fixed number of tiles
// (~18 at 1600x1000) no matter how many exist, and new tiles are INSERTED AT
// INDEX 0 — the oldest silently falls out of the DOM. Counting tiles can
// therefore never detect a new one. Track the top tile's identity instead.
export async function topTileId(page) {
  return await page.evaluate((sel) => {
    // The first tile in DOM order is often a still-rendering or failed tile with
    // no <img class=thumbnail>, which made this return null and every "did a new
    // clip appear?" check report fresh=false forever.
    for (const t of document.querySelectorAll(sel)) {
      const img = t.querySelector('img.thumbnail');
      const src = img ? (img.getAttribute('src') || '') : '';
      if (src) return src.slice(-24);
    }
    return null;
  }, GRID).catch(() => null);
}

// Flow asks for credit approval seconds after submit unless the project's
// "Confirm before generating" toggle is set to Never (once per project).
// The buttons' accessible names carry the icon ligature ("check Approve"), so
// exact role-name matching misses them — use :has-text.
export async function approveCredits(page) {
  for (const name of ['Always approve in project', 'Approve']) {
    const b = page.locator(`button:has-text("${name}")`).first();
    if (await b.isVisible().catch(() => false)) {
      await b.click({ force: true }).catch(() => {});
      log(`credits: ${name}`);
      return true;
    }
  }
  return false;
}

// After an approval timeout the turn shows "Try again" and refuses new prompts
// until it is dismissed.
export async function clearStalledThread(page) {
  const retry = page.getByText('Try again', { exact: true }).first();
  if (await retry.isVisible().catch(() => false)) {
    await retry.click({ force: true }).catch(() => {});
    await page.waitForTimeout(4000);
    log('thread: cleared stalled turn');
    return true;
  }
  return false;
}

// Download a grid tile at the best resolution it offers, for free.
// Verified ladder: a 360p generation offers "270p GIF / 360p Original / 720p
// Upscaled"; a 720p generation adds 1080p and 4K rows. Upscales cost no
// credits, so generating 360p and downloading the 720p row is the cheap path.
export async function downloadTile(page, index, destFile, res = 'best') {
  const tile = page.locator(GRID).nth(index);
  await tile.hover();
  await page.waitForTimeout(1200);
  const more = tile.locator('[aria-label="More options"]').first();
  if (!(await more.count())) return null;
  await more.click({ force: true }).catch(() => {});
  await page.waitForTimeout(1800);
  const dlBtn = page.getByText('Download', { exact: true }).first();
  if (!(await dlBtn.isVisible().catch(() => false))) {
    await page.keyboard.press('Escape').catch(() => {});
    return null;
  }
  await dlBtn.click({ force: true });
  await page.waitForTimeout(2500);

  let pattern;
  if (res === 'original') pattern = /original size/i;
  else if (res === 'best') pattern = /^1080p\b|^720p\b|original size/i;
  else pattern = new RegExp(`^${res}\\b`, 'i');

  const row = page.getByText(pattern).first();
  if (!(await row.isVisible().catch(() => false))) {
    await page.keyboard.press('Escape').catch(() => {});
    return null;
  }
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 240000 }).catch(() => null),
    row.click({ force: true }).catch(() => {}),
  ]);
  await page.keyboard.press('Escape').catch(() => {});
  if (!dl) return null;
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  await dl.saveAs(destFile);
  // Images arrive as .png/.jpg; a caller that guessed .mp4 would otherwise get
  // a mislabelled file. Trust the browser's suggested name for the extension.
  const realExt = path.extname(dl.suggestedFilename() || '').toLowerCase();
  if (realExt && realExt !== path.extname(destFile).toLowerCase()) {
    const renamed = destFile.replace(/\.[^.]+$/, '') + realExt;
    fs.renameSync(destFile, renamed);
    destFile = renamed;
  }
  await page.waitForTimeout(600);
  return destFile;
}

// Attach saved project characters to the prompt composer.
//
// Flow's characters are reference assets, not text. Typing "Nandini" in the
// prompt only describes a stranger; attaching the asset is what keeps the face
// consistent across clips.
//
// Verified click path (probe-pickerdump.js):
//   [aria-label="Add ingredients to the prompt box"]  (icon-only, no text)
//   -> "Characters" rail item inside the picker
//   -> click the asset row  ==  ATTACH. The pane closes itself. There is no
//      "Add to prompt" confirmation in this build; waiting for one just burned
//      30s per character and reported 0/2 attached when both were attached.
// The asset list is virtualised, so use the picker's own "Search assets" box
// to bring the wanted row into the render window instead of scrolling.
// Success is proven by counting chips: img[alt="Character ingredient image"].
export const chipCount = (page) =>
  page.evaluate(() => {
    // Scope to the prompt box: "Character ingredient image" also appears on
    // chips inside old chat messages, so a page-wide count returned 19-20 for
    // two attachments and made the "all cast attached?" guard meaningless.
    const box = document.querySelector('flow-base-prompt-box, flow-creative-agent-prompt-box');
    const scope = box || document;
    return scope.querySelectorAll('img[alt="Character ingredient image"]').length;
  });

export async function attachCharacters(page, names) {
  if (!names || !names.length) return 0;

  for (const name of names) {
    const before = await chipCount(page);

    await page.locator('[aria-label="Add ingredients to the prompt box"]').first()
      .evaluate(el => el.click()).catch(() => {});
    await page.waitForTimeout(2800);
    await page.locator('text=Characters').last().click({ force: true }).catch(() => {});
    await page.waitForTimeout(3000);

    const search = page.locator('input[aria-label="Search assets"]').first();
    if (await search.isVisible().catch(() => false)) {
      await search.click().catch(() => {});
      await search.type(name, { delay: 40 }).catch(() => {});
      await page.waitForTimeout(2200);
    }

    const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exact = page.locator('button.asset-item')
      .filter({ hasText: new RegExp(`^\\s*${safe}\\s*$`) }).first();
    const loose = page.locator('button.asset-item', { hasText: name }).first();
    const target = (await exact.count().catch(() => 0)) ? exact : loose;

    if (!(await target.count().catch(() => 0))) {
      log(`  attach: "${name}" not in picker`);
      await page.keyboard.press('Escape').catch(() => {});
      continue;
    }

    await target.click({ force: true });
    await page.waitForTimeout(2600);
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(1200);

    const after = await chipCount(page);
    if (after > before) log(`  attached: ${name} (${after} chip${after > 1 ? 's' : ''})`);
    else log(`  attach: "${name}" clicked but no chip appeared (${after})`);
  }

  return chipCount(page);
}

// Read the project's saved cast without spending anything.
export async function listCharacters(page) {
  await page.locator('[aria-label="Add ingredients to the prompt box"]').first()
    .evaluate(el => el.click()).catch(() => {});
  await page.waitForTimeout(3500);
  await page.locator('text=Characters').last().click({ force: true }).catch(() => {});
  await page.waitForTimeout(3500);
  const names = await page.evaluate(() => {
    const pane = [...document.querySelectorAll('[role=dialog],.cdk-overlay-pane,mat-dialog-container')]
      .find(e => e.getBoundingClientRect().width > 400);
    if (!pane) return [];
    return [...pane.querySelectorAll('button.asset-item')]
      .map(b => (b.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  });
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(1000);
  return names;
}

// One shot end-to-end. Completion is proven by a real download event, never by
// DOM state: the poster thumbnail renders the instant generation starts, so
// "tile present" is true seconds before the clip is actually finished.
export async function generateOne(page, text, destFile, characters = [], timeoutMs = 900000, res = 'best') {
  // Fresh page before every submit — a finished-but-unacknowledged turn leaves
  // the agent thread busy, and a prompt typed into it never starts anything.
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
  await page.waitForTimeout(10000);

  // Attach the cast BEFORE typing, and never clear the composer afterwards:
  // Control+A + Backspace removes the character chips along with the text.
  // Empty it first, attach second, type third.
  await clearComposer(page);
  if (characters.length) {
    const n = await attachCharacters(page, characters);
    log(`characters attached: ${n}/${characters.length}`);
    // An unattached character is a stranger in the final clip. Refuse rather
    // than burn credits on a shot with the wrong face.
    if (n < characters.length) {
      log(`abort: only ${n}/${characters.length} cast attached`);
      return null;
    }
  }

  const beforeId = await topTileId(page);
  log(`submit (top ${beforeId ? beforeId.slice(-8) : 'none'})`);
  const sent = await submitPrompt(page, text, false);
  if (!sent) { log('abort: composer rejected the prompt'); return null; }

  const start = Date.now();
  let approved = false;
  let attempts = 0;
  let started = false;

  while (Date.now() - start < timeoutMs) {
    await page.waitForTimeout(6000);
    const elapsed = Date.now() - start;
    if (!approved) approved = await approveCredits(page);
    await clearStalledThread(page);

    const nowId = await topTileId(page);
    const fresh = !!(nowId && nowId !== beforeId);
    if (fresh) started = true;

    // Two minutes with no new tile means the turn never began — the agent asked
    // a question, or the composer lost the prompt. Waiting longer only burns
    // wall-clock: fail loudly so the caller can retry the shot.
    if (!started && elapsed > 120000) {
      const why = await page.evaluate(() =>
        (document.body.innerText.match(/[^\n]*(?:I'll generate|question|choose|select|clarify)[^\n]*/i) || [''])[0].slice(0, 200));
      log(`never started (${elapsed / 1000}s) — ${why || 'no tile appeared'}`);
      return null;
    }

    if (fresh && elapsed > 25000) {
      // space attempts out — an early attempt only hits a half-rendered clip
      const due = attempts === 0 ? 40000 : 30000 + attempts * 20000;
      if (elapsed > due) {
        attempts++;
        const f = await downloadTile(page, 0, destFile, res).catch(() => null);
        if (f) { log(`saved ${path.basename(f)} (attempt ${attempts})`); return f; }
        log(`  attempt ${attempts}: still rendering`);
      }
    }

    const el = Math.round(elapsed / 1000);
    if (el % 60 < 7) log(`  waiting ${el}s (fresh=${!!fresh})`);
  }
  log('timed out');
  return null;
}

export async function probeClip(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,r_frame_rate:format=duration,size',
    '-of', 'default=nw=1', file]);
  return stdout.trim();
}

// Account credits. Read-only, spends nothing. The header avatar is covered by
// an overlay div, so a normal click does not land — force it. The header is
// present on every Flow page, so this must NOT navigate: a navigation here
// would throw the caller out of the project it just opened.
export async function getCredits(page) {
  await page.waitForTimeout(1500);

  // The account popover takes a variable time to render, and a null balance is
  // dangerous: the pre-flight credit guard treats "unknown" as "fine" and lets a
  // run start it cannot finish. Retry, and close the popover between tries.
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.locator('.header-user-button').first().click({ force: true })
      .catch(() => page.locator('[aria-label*="Account details"]').first().evaluate(el => el.click()).catch(() => {}));
    await page.waitForTimeout(3500);

    const text = await page.evaluate(() => document.body.innerText);
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(800);

    const credits = (text.match(/(\d[\d,]*)\s*Google Flow credits?/i) || [])[1];
    const account = (text.match(/Google Account:\s*([^\n]+)/i) || [])[1];
    if (credits !== undefined) {
      return {
        credits: Number(credits.replace(/,/g, '')),
        account: account ? account.trim() : null,
      };
    }
  }
  return { credits: null, account: null };
}

// Project list, newest first. Card text carries the "edit delete" action
// labels, so strip them.
export async function listProjects(page) {
  // Don't re-navigate when we're already on the projects page — the caller may
  // have just come from getCredits() on the same page.
  if (!/flow\.google\.com\/?$|\/projects/.test(page.url())) {
    await page.goto('https://flow.google.com/', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
    await page.waitForTimeout(9000);
  }
  return await page.evaluate(() => {
    const out = [], seen = new Set();
    document.querySelectorAll('a[href*="/project/"]').forEach(a => {
      const id = (a.getAttribute('href') || '').split('/project/')[1];
      if (!id || seen.has(id)) return;
      seen.add(id);
      let card = a;
      for (let i = 0; i < 5 && card.parentElement; i++) {
        card = card.parentElement;
        if ((card.innerText || '').trim().length > 22) break;
      }
      const name = (card.innerText || '').replace(/\s+/g, ' ').replace(/\b(edit|delete)\b/gi, '').trim();
      out.push({ id, name: name.slice(0, 80), url: a.href });
    });
    return out;
  });
}

// Open a project by id or by a case-insensitive slice of its name. Defaults to
// the newest one, which is what you want when there is only one.
export async function openProject(page, idOrName) {
  const list = await listProjects(page);
  if (!list.length) throw new Error('No projects found on the Flow account.');
  let target = list[0];
  if (idOrName) {
    const q = String(idOrName).toLowerCase();
    target = list.find(p => p.id === idOrName) || list.find(p => p.name.toLowerCase().includes(q));
    if (!target) throw new Error(`No project matching "${idOrName}". Available: ${list.map(p => p.name).join(' | ')}`);
  }
  await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForTimeout(12000);
  return { ...target, opened: page.url().includes(target.id) };
}
