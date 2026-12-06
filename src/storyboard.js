// The director layer: turns a prose story into a shot list Flow can actually
// execute, and validates it before a single credit is spent.
//
// Why this is a contract and not code that "writes" the story: the MCP is
// called BY an agent, and the agent is the one that can read prose. What the
// MCP owns is the part an agent gets wrong every time — duration math, prompt
// shape, continuity, dialogue placement, cast reuse. So the schema below is
// returned to the caller as instruction, and every problem is caught here
// before generation.
import { slug } from './project.js';

// Omni 1.2: 3-15s per clip, audio/dialogue included in the render.
export const CLIP = 10;
export const MAX_PROMPT = 1200;

// A shot is the unit Flow renders. Everything a clip needs must be inside it.
export const SHOT_SCHEMA = {
  id: 'string  — unique, ordinal, e.g. "s014"',
  beat: 'string  — one line: what changes dramatically in this shot',
  camera: 'string — shot size + movement: "slow push-in, medium close-up"',
  lighting: 'string — motivated source: "torchlight from frame left, moonlight rim"',
  location: 'string — MUST repeat verbatim across a continuous scene',
  characters: 'array of saved character names present in frame, no more than 3',
  dialogue: 'array of {speaker, line} — 0-3 lines, each under 12 words, spoken in the clip',
  action: 'string  — physical business and what the audience learns',
};

// The style block is the only thing keeping 120 separate renders looking like
// one film. It is appended to every prompt, unchanged.
export function styleBlock({ look = 'cinematic Indian dark-fantasy epic', palette = 'teal and amber', extras = '' } = {}) {
  return `${look}, anamorphic widescreen, 24fps, shallow depth of field, ` +
    `volumetric light, practical firelight, ${palette} grade, fine film grain` +
    (extras ? `, ${extras}` : '') + '.';
}

// Compile one shot into the exact sentence Flow's agent needs. Everything the
// renderer must obey is stated as a constraint, because Flow asks clarifying
// questions otherwise instead of generating.
export function compileShot(shot, { style, ratio = '16:9', tier = '360p', cast = [] } = {}) {
  const castLine = (shot.characters || []).length
    ? `Featuring ${shot.characters.join(' and ')} exactly as their saved character references. `
    : '';

  const dialogue = (shot.dialogue || []).map(d => `${d.speaker}: "${d.line}"`).join(' ');
  const dialogueLine = dialogue
    ? `Spoken dialogue, lip-synced, delivered naturally with emotion — ${dialogue}`
    : 'No dialogue, no talking.';

  const prompt =
    `Generate a ${CLIP} second video now using Omni Flash 1.2, aspect ratio ${ratio}, ` +
    `${tier} quality tier, 1 output, no questions asked. Follow this exactly, add nothing extra.\n` +
    `SCENE: ${shot.action || shot.beat}\n` +
    `CAMERA: ${shot.camera || 'locked-off medium shot'}\n` +
    `LIGHT: ${shot.lighting || 'motivated practical light'}\n` +
    `PLACE: ${shot.location || 'the haveli interior'}\n` +
    castLine +
    dialogueLine + '\n' +
    `STYLE: ${style}\n` +
    `No on-screen text, no captions, no logos, no modern objects.`;

  return prompt;
}

// Pre-flight. Returns { ok, issues[], warnings[] }. Errors mean it would burn
// credits badly; warnings mean it will work but look generic.
export function validateBlueprint(bp, { cast = [] } = {}) {
  const issues = [];
  const warnings = [];
  const shots = bp?.shots || [];
  const knownCast = new Set(cast.map(n => n.toLowerCase()));

  if (!shots.length) issues.push('No shots. A blueprint needs at least one.');

  const ids = new Set();
  const locations = new Map();

  shots.forEach((s, i) => {
    const at = `shot ${i + 1}${s.id ? ` (${s.id})` : ''}`;
    if (!s.id) issues.push(`${at}: missing id`);
    else if (ids.has(s.id)) issues.push(`${at}: duplicate id "${s.id}"`);
    else ids.add(s.id);

    if (!s.action && !s.beat) issues.push(`${at}: needs an action or beat`);

    const len = compileShot(s, { style: '' }).length;
    if (len > MAX_PROMPT) issues.push(`${at}: compiled prompt is ${len} chars (max ${MAX_PROMPT}) — shorten the action`);

    const chars = s.characters || [];
    if (chars.length > 3) issues.push(`${at}: ${chars.length} characters in one frame — Flow loses identity past 3`);
    chars.forEach(c => {
      if (knownCast.size && !knownCast.has(String(c).toLowerCase())) {
        issues.push(`${at}: "${c}" is not a saved character — call flow_characters or create it first`);
      }
    });

    const lines = s.dialogue || [];
    if (lines.length > 3) issues.push(`${at}: ${lines.length} dialogue lines — a 10s clip fits 3 max`);
    lines.forEach(d => {
      if (!d.speaker || !d.line) issues.push(`${at}: dialogue needs speaker and line`);
      if (d.line && d.line.split(/\s+/).length > 12) warnings.push(`${at}: line for ${d.speaker} is ${d.line.split(/\s+/).length} words — will be rushed in 10s`);
      if (chars.length && !chars.map(x => String(x).toLowerCase()).includes(String(d.speaker).toLowerCase())) {
        warnings.push(`${at}: ${d.speaker} speaks but is not in the characters array`);
      }
    });

    if (s.location) {
      const key = String(s.location).toLowerCase();
      locations.set(key, (locations.get(key) || 0) + 1);
    }
  });

  const seconds = shots.length * CLIP;
  if (locations.size > 0 && shots.length > 6) {
    for (const [loc, n] of locations) {
      if (n === 1) warnings.push(`"${loc}" appears once in ${shots.length} shots — single-use sets read as a montage, not a scene`);
    }
  }

  return {
    ok: issues.length === 0,
    issues, warnings,
    stats: {
      shots: shots.length, seconds, minutes: +(seconds / 60).toFixed(2),
      withDialogue: shots.filter(s => (s.dialogue || []).length).length,
      cast: [...new Set(shots.flatMap(s => s.characters || []))],
      locations: locations.size,
    },
  };
}

// Convert the caller's description of a cast member into the portrait prompt
// Flow's image model needs. A portrait is the master reference, so it carries
// age, build, wardrobe, hair and a neutral expression — every later shot is
// matched to this frame.
export function portraitPrompt(c) {
  const bits = [
    c.description,
    c.age ? `appears ${c.age}` : null,
    c.build,
    c.wardrobe ? `wearing ${c.wardrobe}` : null,
    c.hair,
    c.signature ? `signature detail: ${c.signature}` : null,
    'full-body hero shot on a plain neutral background, even lighting, neutral expression, ' +
    'photoreal, sharp focus, no props, no text',
  ].filter(Boolean);
  return bits.join('. ').replace(/\.\./g, '.') + '.';
}

// Target-length arithmetic for the two formats the user asked about.
export function planLength(targetMinutes, ratio = '16:9') {
  const seconds = Math.round(targetMinutes * 60);
  return {
    format: ratio === '9:16' ? 'vertical' : 'horizontal',
    targetSeconds: seconds,
    clips: Math.ceil(seconds / CLIP),
    exactMinutes: +((Math.ceil(seconds / CLIP) * CLIP) / 60).toFixed(2),
    ratio,
  };
}

// Stable ordering for assembly: numeric ids sort correctly only if padded, so
// fall back to the array order the caller provided.
export function orderShots(shots) {
  const allNumeric = shots.every(s => /^\d+$/.test(String(s.id).replace(/\D/g, '') || 'x'));
  if (!allNumeric) return [...shots];
  return [...shots].sort((a, b) =>
    +String(a.id).replace(/\D/g, '') - +String(b.id).replace(/\D/g, ''));
}

export { slug };
