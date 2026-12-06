// Character creation + management.
//
// Flow's characters are the ONLY way to keep a face consistent across clips.
// Typing a name in a prompt describes a stranger; a saved character is a
// reference asset that gets attached per shot.
//
// Path (all verified against the live UI):
//   sidebar "Characters" -> `button.custom-tile-container` (the "+ New character"
//   tile in the grid) -> editor opens with style presets + a prompt box ->
//   type the look -> Start generation -> portrait renders -> Done.
// The editor also exposes Character info (optional), Create body, Upload and
// Add from project; we only drive the prompt path because that is the one that
// works without the user having reference art.
import { attachCharacters, GRID } from './flow.js';
import { portraitPrompt } from './storyboard.js';

const log = (...a) => console.error('[flow-char]', ...a);

// The editor's prompt box. Flow reuses ProseMirror for every composer, but the
// character editor mounts its own — take the one inside the editor view.
const EDITOR_BOX = '.ProseMirror';
const START = '[aria-label="Start generation"]';

export async function openCharactersPage(page) {
  // Any open overlay (the composer's ingredient picker is the usual one) eats
  // the sidebar click, so the page never changes and every tile query returns
  // nothing — which made callers think the project had no characters at all.
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(800);

  const side = page.locator('button:has-text("Characters"), a:has-text("Characters")').first();
  await side.click({ force: true }).catch(() => {});
  await page.waitForTimeout(5000);

  // Confirm the grid is actually mounted; retry once if the click did nothing.
  const mounted = await page.locator('[class*=character-tile-container], button.custom-tile-container')
    .first().count().catch(() => 0);
  if (!mounted) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(1000);
    await side.click({ force: true }).catch(() => {});
    await page.waitForTimeout(5000);
  }
  return page.url();
}

// The "+ New character" tile. It is the only button in the grid that carries
// the literal "New character" label; the sidebar has a "Characters" row that
// matches a looser selector and does nothing useful here.
export async function openCharacterEditor(page) {
  await openCharactersPage(page);
  const tile = page.locator('button.custom-tile-container').first();
  if (!(await tile.count().catch(() => 0))) throw new Error('No "New character" tile on the Characters page.');
  await tile.click({ force: true });
  await page.waitForTimeout(7000);
  return true;
}

// Create one character and wait for its portrait to render.
//
// The real sequence (verified live) is:
//   New character tile -> a STYLE PICKER screen ("The Eccentric", "The
//   Professional", "The Wicked", ...) with a "Describe your character…"
//   composer -> submit -> portrait renders -> only THEN does the editor appear
//   with the `.name-input` field -> name it -> Done.
// Trying to name before generating fails: the name field does not exist yet.
export async function createCharacter(page, { name, description, personality, voice, style, timeoutMs = 300000 }) {
  if (!name || !description) throw new Error('createCharacter needs a name and a description.');

  await openCharacterEditor(page);

  // Style preset biases the look. Optional — most presets add wardrobe and mood
  // language, and a specific description overrides most of it anyway.
  if (style) {
    const preset = page.locator('button', { hasText: style }).first();
    if (await preset.isVisible().catch(() => false)) {
      await preset.click({ force: true });
      await page.waitForTimeout(2500);
      log(`style preset: ${style}`);
    }
  }

  // Describe the look on the style screen.
  const box = page.locator('.ProseMirror').first();
  await box.waitFor({ state: 'visible', timeout: 30000 });
  await box.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText(description);
  await page.waitForTimeout(1200);
  log(`prompt typed (${description.length} chars)`);

  const start = page.locator('[aria-label="Start generation"]').first();
  if (await start.isVisible().catch(() => false)) await start.click({ force: true });
  else await page.keyboard.press('Enter');
  log('portrait generation submitted');

  // Wait for the editor to mount its name field — that is the signal the
  // portrait landed. Waiting on images alone fires on the style-picker art.
  const began = Date.now();
  let ready = false;
  while (Date.now() - began < timeoutMs) {
    await page.waitForTimeout(5000);
    ready = await page.locator('input.name-input').count().then(n => n > 0).catch(() => false);
    if (ready) break;
    const s = Math.round((Date.now() - began) / 1000);
    if (s % 30 < 7) log(`  waiting for portrait/editor ${s}s`);
  }
  if (!ready) throw new Error(`Character editor never appeared for "${name}". Check the browser tab.`);
  log('portrait rendered, editor open');

  // Name it. An unnamed character saves as "Untitled character" and can never be
  // attached to a shot, which silently wastes the portrait credits.
  await page.locator('input.name-input').first().fill(name);
  await page.waitForTimeout(1000);

  // How they act — the agent reads this when deciding blocking and delivery.
  if (personality) {
    await page.locator('textarea.personality-textarea').first().fill(personality).catch(() => {});
    await page.waitForTimeout(600);
  }

  // A persistent voice keeps the same character sounding the same across clips.
  if (voice) {
    const pick = page.locator('button:has-text("Select a voice"), [aria-label*="voice" i]').first();
    if (await pick.isVisible().catch(() => false)) {
      await pick.click({ force: true });
      await page.waitForTimeout(2500);
      const row = page.locator(`text="${voice}"`).first();
      if (await row.isVisible().catch(() => false)) {
        await row.click({ force: true });
        await page.waitForTimeout(2000);
        log(`voice: ${voice}`);
      } else {
        await page.keyboard.press('Escape').catch(() => {});
      }
    }
  }

  const done = page.getByRole('button', { name: 'Done', exact: true }).first();
  if (await done.isVisible().catch(() => false)) {
    await done.click({ force: true });
    await page.waitForTimeout(7000);
  }

  // Verify the name stuck. A silent "Untitled character" is worse than an error:
  // the caller would reference a name that does not exist and every shot would
  // come back with a stranger.
  const saved = await listCast(page).catch(() => []);
  if (!saved.some(n => n.toLowerCase() === name.toLowerCase())) {
    throw new Error(`Character saved but not named "${name}" (grid shows: ${saved.join(', ') || 'nothing'}).`);
  }

  log(`character saved: ${name}`);
  return { name, description, personality: personality || null, voice: voice || null, style: style || null };
}

// Create every character in a cast list, skipping ones the project already has.
// Idempotent on purpose: a re-run must never pay for portraits it already owns.
export async function ensureCast(page, cast, onProgress) {
  const existing = await listCast(page);
  const have = new Set(existing.map(n => n.toLowerCase()));
  const created = [];
  const skipped = [];
  for (const member of cast) {
    if (have.has(String(member.name).toLowerCase())) { skipped.push(member.name); continue; }
    // A cast member described only by structured fields (age/wardrobe/hair) has
    // no `description`, and createCharacter refuses without one. Build the
    // portrait prompt here — the same master-reference text flow_cast_create
    // uses — so both paths produce an identical character.
    const c = member.description ? member : { ...member, description: portraitPrompt(member) };
    if (onProgress) onProgress(`creating ${c.name}`);
    await createCharacter(page, c);
    created.push(c.name);
    have.add(String(c.name).toLowerCase());
  }
  return { existing, created, skipped, all: [...existing, ...created] };
}

// Read the saved cast off the Characters page (not the composer picker — this
// works even when the composer is not mounted). Each card is a
// `.character-tile-container` whose text is "<name> accessibility_new"; anything
// else on the page (suggestion chips, buttons) must never leak into the list or
// the caller will "create" a character that already exists and pay twice.
export async function listCast(page) {
  await openCharactersPage(page);

  const read = () => page.evaluate(() => {
    const out = new Set();
    document.querySelectorAll('[class*=character-tile-container]').forEach(e => {
      const t = (e.innerText || '')
        .replace(/accessibility_new/g, ' ')
        .replace(/\s+/g, ' ').trim();
      if (!t) return;
      if (/^untitled character$/i.test(t)) return;   // never referenceable
      if (/^(new character|create my avatar)$/i.test(t)) return;
      out.add(t);
    });
    return [...out];
  });

  // The tile grid renders a beat after the page opens. Reading once returned []
  // on a slow load, which made ensureCast think the whole cast was missing and
  // pay for portraits the project already owned. Wait for tiles, but stop as
  // soon as one appears. A project genuinely without characters pays 12s here.
  for (let i = 0; i < 6; i++) {
    const names = await read();
    if (names.length) return names;
    await page.waitForTimeout(2000);
  }
  return [];
}

export { attachCharacters, GRID };
