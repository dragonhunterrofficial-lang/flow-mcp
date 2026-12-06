// Smoke test: offline director-layer checks. No browser, no credits.
// Run: node tests/smoke.js
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { compileShot, validateBlueprint, planLength, portraitPrompt, styleBlock, orderShots, CLIP } from '../src/storyboard.js';
import { workspace, slug, clipDone, saveManifest, loadManifest } from '../src/project.js';

// --- length math
const p20 = planLength(20);
assert.equal(p20.clips, 120, '20 min = 120 ten-second clips');
assert.equal(p20.exactMinutes, 20);
const p59 = planLength(59 / 60);
assert.equal(p59.clips, 6, '59s needs 6 clips to cover it');
assert.equal(p59.format, 'horizontal');
assert.equal(planLength(1, '9:16').format, 'vertical');

// --- prompt compile carries every field the renderer obeys
const style = styleBlock({ look: 'dark fantasy epic', palette: 'teal and amber' });
const shot = {
  id: 's001', action: 'Aarav grips the plinth as lightning splits the sky',
  camera: 'slow push-in, medium close-up', lighting: 'lightning key, torch fill',
  location: 'courtyard of the haveli', characters: ['Aarav'],
  dialogue: [{ speaker: 'Aarav', line: 'Main is ghar ka waaris hoon.' }],
};
const prompt = compileShot(shot, { style, ratio: '16:9', tier: '360p' });
for (const must of ['Omni Flash 1.2', '16:9', '360p', shot.action, shot.camera, shot.lighting, shot.location,
                    'Aarav', 'Main is ghar ka waaris hoon', style, 'no modern objects']) {
  assert(prompt.includes(must), `prompt missing: ${must}`);
}
assert(prompt.length < 1200, 'prompt under the 1200 cap');

// --- no dialogue => explicit silence, so the model does not invent speech
const silent = compileShot({ id: 's002', action: 'Empty courtyard, wind moves the torches' }, { style });
assert(silent.includes('No dialogue'), 'silent shots state no dialogue');

// --- validation catches the expensive mistakes
const bad = validateBlueprint({
  shots: [
    { id: 's1', action: 'x', characters: ['Ghost'] },                       // unknown cast
    { id: 's1', action: 'x' },                                             // duplicate id
    { id: 's2', action: 'x', characters: ['A', 'B', 'C', 'D'] },            // 4 in frame
    { id: 's3', action: 'x', dialogue: [{ speaker: 'A', line: 'one two three four five six seven eight nine ten eleven twelve thirteen' }] },
  ],
}, { cast: ['Aarav'] });
assert.equal(bad.ok, false);
assert(bad.issues.some(i => /Ghost/.test(i)), 'unknown character flagged');
assert(bad.issues.some(i => /duplicate id/.test(i)), 'duplicate id flagged');
assert(bad.issues.some(i => /4 characters/.test(i)), 'overcrowded frame flagged');
assert(bad.warnings.some(w => /thirteen/.test(w) || /words/.test(w)), 'long line warned');

const good = validateBlueprint({ shots: [shot, { id: 's002', action: 'Reaction', characters: ['Aarav'] }] }, { cast: ['Aarav'] });
assert.equal(good.ok, true, JSON.stringify(good.issues));
assert.equal(good.stats.seconds, 20);

// --- portrait prompt is a master reference, not a mood board
const pp = portraitPrompt({ name: 'Aarav', description: 'Young heir', age: '24', wardrobe: 'maroon sherwani', signature: 'lightning scar' });
for (const m of ['Young heir', 'appears 24', 'maroon sherwani', 'lightning scar', 'neutral expression', 'photoreal']) {
  assert(pp.includes(m), `portrait prompt missing ${m}`);
}

// --- ordering
assert.deepEqual(orderShots([{ id: 's10' }, { id: 's2' }]).map(s => s.id), ['s2', 's10']);

// --- workspace folder is named after the story
assert.equal(slug('Rudravanshi: The Twin Moons'), 'rudravanshi-the-twin-moons');
const dir = workspace('_test_story');
assert(fs.existsSync(dir));
assert(dir.endsWith('/_test_story'));
saveManifest(dir, { title: 't', shots: [{ id: 'a', ok: true, file: import.meta.filename }] });
assert.equal(loadManifest(dir).title, 't');
// Legacy projects wrote a bare shot array; resume must not crash on them or
// their paid-for clips become unreachable.
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([{ id: 'old', ok: true }]));
assert.equal(loadManifest(dir).shots.length, 1, 'legacy array manifest normalised');
assert.equal(loadManifest(dir).shots[0].id, 'old');
// a 40KB stub is a dead download, not a clip
assert.equal(clipDone({ ok: true, file: import.meta.filename }), false, 'small file rejected');
// a real clip on disk is accepted; skipped when the user has none yet
const realClip = process.env.FLOW_SAMPLE_CLIP;
if (realClip && fs.existsSync(realClip)) {
  assert.equal(clipDone({ ok: true, file: realClip }), true, 'real clip accepted');
}
fs.rmSync(dir, { recursive: true, force: true });

assert.equal(CLIP, 10);
console.log('ALL CHECKS PASSED');
