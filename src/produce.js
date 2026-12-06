// The production line: cast -> shots -> clips -> one film, in a folder named
// after the story.
//
// Each stage is resumable and each stage re-checks the disk before doing work,
// because the expensive failure mode here is paying twice for the same clip.
import fs from 'fs';
import path from 'path';
import {
  workspace, loadManifest, saveManifest, clipDone, probe,
  assemble, progress, slug,
} from './project.js';
import { ensureCast, listCast } from './characters.js';
import { compileShot, validateBlueprint, portraitPrompt, orderShots, styleBlock } from './storyboard.js';
import { generateOne, openProject, listCharacters, getCredits } from './flow.js';

const log = (...a) => console.error('[flow-produce]', ...a);

// Write the human-readable artefacts next to the clips. A user who opens the
// folder should be able to read what was made and why, without this tool.
function writeScript(dir, { title, logline, blueprint, style, cast }) {
  const lines = [
    `# ${title}`, '',
    logline ? `> ${logline}` : '', '',
    `Style: ${style}`, '',
    `Cast: ${cast.map(c => c.name).join(', ') || '(none)'}`, '',
    '---', '',
    ...orderShots(blueprint.shots).map((s, i) => [
      `## ${i + 1}. ${s.id} — ${s.beat || ''}`,
      s.location ? `**Place:** ${s.location}` : null,
      s.camera ? `**Camera:** ${s.camera}` : null,
      s.lighting ? `**Light:** ${s.lighting}` : null,
      s.characters?.length ? `**Cast:** ${s.characters.join(', ')}` : null,
      s.action ? `\n${s.action}` : null,
      s.dialogue?.length ? `\n${s.dialogue.map(d => `- **${d.speaker}:** "${d.line}"`).join('\n')}` : null,
      '',
    ].filter(Boolean).join('\n')),
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'SCRIPT.md'), lines);
  fs.writeFileSync(path.join(dir, 'blueprint.json'), JSON.stringify(blueprint, null, 2));
}

// Run the whole thing. `dryRun` stops right before the first credit is spent and
// returns the full plan, which is what a cautious caller wants.
export async function produce(page, opts, onProgress = () => {}) {
  const {
    title, logline = '', cast = [], blueprint,
    style: styleOpts = {}, ratio = '16:9', tier = '360p',
    resume = true, dryRun = false, targetMinutes,
  } = opts;

  if (!title) throw new Error('"title" is required — it becomes the output folder name.');
  if (!blueprint?.shots?.length) throw new Error('"blueprint.shots" is required.');

  const dir = workspace(title);
  const style = styleOpts.text || styleBlock(styleOpts);
  const shots = orderShots(blueprint.shots);

  const manifest = resume ? loadManifest(dir) : { title, shots: [], final: null };
  manifest.title = title;
  manifest.logline = logline;
  manifest.style = style;
  manifest.ratio = ratio;
  manifest.tier = tier;
  manifest.cast = cast.map(c => c.name);

  // ---- stage 0: validate against the current cast
  onProgress('validating');
  // One source of truth for "who already exists": the Characters page. Mixing
  // in the composer picker's list meant a re-run thought every character was
  // missing and paid for the same portrait twice.
  let currentCast = [];
  try { currentCast = await listCast(page); } catch { /* page may still be loading */ }
  if (!currentCast.length) {
    currentCast = await listCharacters(page).catch(() => []);
  }

  // Characters that will exist by the time shooting starts: what is already
  // saved, plus everything this run is about to create. Validating against only
  // the saved list falsely flagged every new cast member as missing.
  const willExist = [...new Set([...currentCast, ...cast.map(c => c.name)])];

  const check = validateBlueprint(blueprint, { cast: willExist });
  writeScript(dir, { title, logline, blueprint, style, cast });

  if (!check.ok && !dryRun) {
    // A missing character is fixable, a broken shot is not. Fix what we can.
    const missing = cast.filter(c => !currentCast.map(n => n.toLowerCase()).includes(c.name.toLowerCase()));
    if (missing.length) log(`creating ${missing.length} missing character(s) first`);
  }

  const plan = {
    title, folder: dir, style, ratio, tier,
    ...planOf(shots), validation: check,
  };

  if (dryRun) return { status: 'plan', ...plan };

  // ---- stage 1: cast
  let castResult = { created: [], skipped: [], all: currentCast };
  if (cast.length) {
    onProgress(`cast (${cast.length})`);
    castResult = await ensureCast(page, cast, onProgress);
    manifest.cast = castResult.all;
  }

  // ---- stage 2: clips
  const freshCast = castResult.all.length ? castResult.all : currentCast;
  const byId = new Map(manifest.shots.map(s => [s.id, s]));

  // Refuse to start a run we cannot finish. Half a film is worse than no film:
  // the user has paid for clips that will never assemble.
  const perClip = tier === '720p' ? 30 : 10;
  let needed = 0;
  let creditWarning = null;
  for (const [i, shot] of shots.entries()) {
    const existing = byId.get(shot.id);
    if (resume && clipDone(existing)) continue;
    needed += perClip;
  }
  if (needed) {
    const bal = await getCredits(page).catch(() => ({ credits: null }));
    if (bal.credits !== null && bal.credits < needed) {
      return {
        status: 'insufficient_credits',
        title, folder: dir,
        credits: bal.credits, needed,
        clips: Math.floor(bal.credits / perClip),
        message: `Need ${needed} credits for the remaining shots, balance is ${bal.credits} ` +
                 `(enough for ${Math.floor(bal.credits / perClip)} clips). Nothing was generated.`,
      };
    }
    // Balance unreadable is not the same as sufficient. Say so rather than
    // implying a paid run is affordable — Flow will hard-stop mid-film and the
    // caller needs to know that happened.
    if (bal.credits === null) {
      log(`WARNING: credit balance unreadable — cannot pre-check ${needed} credits for this run`);
    }
    creditWarning = bal.credits === null
      ? `Credit balance could not be read; ${needed} credits are needed and the run may stop early. Clips already downloaded are kept and resume works.`
      : null;
  }

  for (const [i, shot] of shots.entries()) {
    const existing = byId.get(shot.id);
    if (resume && clipDone(existing)) { log(`[${i + 1}/${shots.length}] skip ${shot.id}`); continue; }

    onProgress(`clip ${i + 1}/${shots.length} ${shot.id}`);
    const dest = path.join(dir, `${String(i + 1).padStart(3, '0')}_${slug(shot.id)}.mp4`);
    const prompt = compileShot(shot, { style, ratio, tier, cast: freshCast });

    // One retry. A single dropped download leaves a hole in the middle of a
    // paid film, and the hole is invisible until assembly.
    let rec = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const file = await generateOne(page, prompt, dest, shot.characters || []);
        rec = file
          ? { id: shot.id, ok: true, file, beat: shot.beat, dialogue: shot.dialogue || [], probe: await probe(file) }
          : { id: shot.id, ok: false, file: null, error: 'no download' };
      } catch (e) {
        rec = { id: shot.id, ok: false, file: null, error: e.message.split('\n')[0] };
      }
      if (rec.ok) break;
      if (attempt === 1) log(`  retrying ${shot.id} (${rec.error})`);
    }
    byId.set(shot.id, rec);
    manifest.shots = [...byId.values()];
    saveManifest(dir, manifest);
    log(rec.ok ? `  ok ${shot.id}` : `  FAILED ${shot.id}: ${rec.error}`);
  }

  // ---- stage 3: assemble
  const ordered = shots.map(s => byId.get(s.id)).filter(Boolean);
  manifest.shots = ordered;
  saveManifest(dir, manifest);

  onProgress('assembling');
  let final = null;
  try {
    final = await assemble(dir, ordered, 'FULL.mp4');
    manifest.final = final.file;
    saveManifest(dir, manifest);
  } catch (e) {
    log(`assemble failed: ${e.message.split('\n')[0]}`);
  }

  const prog = await progress(dir, ordered);
  return {
    status: final ? 'done' : 'partial',
    title, folder: dir,
    final: final?.file || null,
    assembleMode: final?.mode || null,
    duration: final?.duration ? Math.round(final.duration) : null,
    minutes: final?.duration ? +(final.duration / 60).toFixed(2) : null,
    clips: { done: prog.done, total: prog.total, missing: prog.missing },
    cast: { created: castResult.created, skipped: castResult.skipped, all: castResult.all },
    script: path.join(dir, 'SCRIPT.md'),
    validation: check,
    ...(creditWarning ? { creditWarning } : {}),
  };
}

function planOf(shots) {
  return { shots: shots.length, seconds: shots.length * 10, minutes: +(shots.length * 10 / 60).toFixed(2) };
}
