#!/usr/bin/env node
// Flow MCP — drives Google Flow (playwright + the user's own Firefox session)
// so an agent can do everything a person does in the UI: pick a project, see the
// cast and credits, attach characters, generate clips/images, download them at
// the free upscaled resolution, and stitch long videos with ffmpeg.
//
// All browser logic lives in src/flow.js. This file is only schema + dispatch.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import { connect, close, outputDir, browserReport, currentBrowser } from './browser.js';
import {
  RATIO, submitPrompt, downloadTile, generateOne, probeClip,
  getCredits, listProjects, openProject, listCharacters,
} from './flow.js';
import { createCharacter, ensureCast, listCast } from './characters.js';
import { produce } from './produce.js';
import { validateBlueprint, planLength, SHOT_SCHEMA, CLIP } from './storyboard.js';
import { workspace, progress as projectProgress, assemble, contactSheet, loadManifest, saveManifest } from './project.js';

const run = promisify(execFile);
const log = (...a) => console.error('[flow-mcp]', ...a);

// Latest model first. Omni Flash 1.2 = Google's current video model in Flow.
const MODELS = {
  omni: 'Omni Flash 1.2', 'omni-flash-1.2': 'Omni Flash 1.2', omni12: 'Omni Flash 1.2',
  lite: 'Veo 3.1 - Lite', veo: 'Veo 3.1 - Lite', 'veo-3.1-lite': 'Veo 3.1 - Lite',
};
const pickModel = m => (!m || m === 'auto') ? MODELS.omni : (MODELS[String(m).toLowerCase()] || null);

// Quality tier is what actually drives the bill: 360p = 10 credits per 10s clip
// and its 720p download row is free, 720p generation = 30 and only then do
// 1080p/4K rows appear. Default to the cheap tier.
const TIERS = { '360p': '360p', '720p': '720p' };
const tierOf = t => TIERS[String(t || '360p').toLowerCase()] || '360p';

// Flow is agent-first: the model, duration, aspect ratio and quality must be
// stated in the text or the agent asks questions instead of generating.
function shotPrompt(shot, model, ratio, tier) {
  const d = shot.duration || (model.includes('Omni') ? '10 second' : '8 second');
  const dur = /second|sec|s$/i.test(String(d)) ? d : `${d} second`;
  return `Generate a ${dur} video now using ${model}, aspect ratio ${ratio}, ${tier} quality tier, ` +
    `1 output, no questions asked. Follow this description exactly, add nothing extra. ` +
    `Scene: ${shot.prompt}`;
}

const CONCAT = (files, outFile) => {
  const list = outFile + '.txt';
  fs.writeFileSync(list, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
  return run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', outFile], { timeout: 900000 })
    .finally(() => fs.rmSync(list, { force: true }));
};

// Cost preview so nothing spends before the caller sees the number.
function estimate(shots, model, tier) {
  const perClip = tier === '720p' ? 30 : 10;
  const secs = shots.reduce((a, s) => a + (parseInt(s.duration) || 10), 0);
  return {
    model, quality: tier, clips: shots.length, seconds: secs,
    credits: shots.length * perClip,
    basis: `${tier} generation = ${perClip} credits per 10s clip; the 720p download of a 360p clip is free`,
  };
}

const SAFE = s => String(s || '').replace(/[^\w.-]/g, '_');

const shotSchema = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: 'Shot description: subject, action, camera, lighting. No dialogue needed.' },
    characters: {
      type: 'array', items: { type: 'string' },
      description: 'Saved project character names to attach as reference (keeps faces consistent). Call flow_characters to list them.',
    },
    duration: { type: 'string', description: '10 (default). Omni accepts 3-15; Veo Lite 4/6/8.' },
  },
  required: ['prompt'],
};

// Every tool that touches the project grid takes the same selector.
const PROJECT = {
  type: 'string',
  description: 'Project id, or a slice of its name (e.g. "Rudravanshi"). Omit to use the newest project.',
};

// ---- story -> film contract -------------------------------------------------
// The MCP cannot read prose, but the agent calling it can. What the MCP owns is
// everything an agent gets wrong by hand: duration math, prompt shape,
// continuity, dialogue placement, cast reuse. So the schema is serialised into
// the tool descriptions the agent reads, and validated before any credit burns.
const CAST_MEMBER = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Exact name used in shots — must match character references.' },
    description: { type: 'string', description: 'One rich sentence: who they are, age, build, wardrobe, hair, distinguishing detail.' },
    age: { type: 'string', description: 'e.g. "42"' },
    build: { type: 'string', description: 'e.g. "tall, broad-shouldered"' },
    wardrobe: { type: 'string', description: 'e.g. "deep maroon and gold embroidered sherwani"' },
    hair: { type: 'string', description: 'e.g. "long wavy dark hair, oiled centre part"' },
    signature: { type: 'string', description: 'A repeatable visual hook: scar, ring, staff, jewel.' },
  },
  required: ['name', 'description'],
};

const DIALOGUE = {
  type: 'array',
  description: '0-3 short spoken lines in this clip. Each under 12 words. Written to be acted, not explained.',
  items: {
    type: 'object',
    properties: {
      speaker: { type: 'string', description: 'Must be one of the characters present in this shot.' },
      line: { type: 'string' },
    },
    required: ['speaker', 'line'],
  },
};

const SHOT = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Unique, e.g. "s014". Order determines cut order.' },
    beat: { type: 'string', description: 'One line: what changes dramatically in this shot.' },
    action: { type: 'string', description: 'Physical business — what we see happen, and what the audience learns.' },
    camera: { type: 'string', description: '"slow push-in, medium close-up" — shot size + movement.' },
    lighting: { type: 'string', description: 'Motivated source, e.g. "torchlight frame-left, moonlight rim".' },
    location: { type: 'string', description: 'Repeat verbatim across a continuous scene so the set stays stable.' },
    characters: { type: 'array', items: { type: 'string' }, description: 'Saved character names in frame. Max 3 — Flow loses identity beyond that.' },
    dialogue: DIALOGUE,
  },
  required: ['id', 'action'],
};

const BLUEPRINT = {
  type: 'object',
  description:
    'Shot list. Aim for a master-workspace ratio: wide establishing, then coverage in 3-6 shot runs, ' +
    'a reaction shot after every big line, and a held beat before each cut to a new place.',
  properties: {
    shots: { type: 'array', items: SHOT },
  },
  required: ['shots'],
};

const TOOLS = [
  {
    name: 'flow_browser',
    description:
      'Which browser will be used, and what the user must do if none is ready. Detects installed browsers ' +
      '(Chrome, Chromium, Brave, Edge, Vivaldi, Firefox), prefers the user\'s default, and returns exact ' +
      'install and sign-in commands when nothing usable exists. Read-only. Call this first on a new machine.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'flow_connect',
    description:
      'Open the available browser with the Flow profile and verify sign-in. Picks the user\'s default ' +
      'browser automatically, or the one named in `browser`. Optionally open a project by id or name ' +
      '(defaults to the newest). Returns the account and current balance.',
    inputSchema: {
      type: 'object',
      properties: {
        browser: { type: 'string', description: 'Force a browser: firefox | chrome | chromium | brave | edge | vivaldi' },
        project: PROJECT,
      },
    },
  },
  {
    name: 'flow_status',
    description: 'Connection state, current project URL, output folder. No browser work if already connected.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'flow_projects',
    description: 'List every Flow project on the account, newest first, with ids. Read-only.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'flow_credits',
    description: 'Current Flow credit balance and signed-in account. Read-only, spends nothing.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'flow_plan',
    description:
      'Plan a film from a story BEFORE spending credits. Returns the clip count for a target length, ' +
      'the story->shot schema to fill, and the cinematography rules to follow. ' +
      'Call this first, then flow_produce with the blueprint it describes.',
    inputSchema: {
      type: 'object',
      properties: {
        targetMinutes: { type: 'number', description: 'Target runtime in minutes. 20 = a full episode, 0.983 = a 59s short.' },
        ratio: { type: 'string', description: '16:9 landscape (default) | 9:16 vertical' },
        story: { type: 'string', description: 'Optional prose story — returned back with the plan so the caller can draft shots from it.' },
      },
      required: ['targetMinutes'],
    },
  },
  {
    name: 'flow_cast_create',
    description:
      'Create the characters a story needs, as saved Flow reference assets — this is what keeps faces ' +
      'consistent across every clip. Idempotent: characters that already exist are skipped, so a re-run ' +
      'never pays twice. Consumes image credits, one portrait per new character.',
    inputSchema: {
      type: 'object',
      properties: {
        cast: { type: 'array', items: CAST_MEMBER, description: 'Every character in the film.' },
        style: { type: 'string', description: 'Preset bias: "The Eccentric" | "The Professional" | "The Wildcard" | "The Familiar".' },
        auto_confirm: { type: 'boolean', description: 'false = list what would be created, spend nothing.' },
        project: PROJECT,
      },
      required: ['cast'],
    },
  },
  {
    name: 'flow_cast_list',
    description: 'List the saved characters in the project. Read-only — use these exact names in shots.',
    inputSchema: { type: 'object', properties: { project: PROJECT } },
  },
  {
    name: 'flow_produce',
    description:
      'FULL PRODUCTION from one call: creates any missing characters, generates every shot with its ' +
      'dialogue, downloads them in order into a folder named after the story, and stitches the final ' +
      'mp4. Resumable — finished clips are skipped, so a failure costs nothing already paid for. ' +
      'Set auto_confirm=false to get the validated plan and cost with zero spend.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Story title — becomes the output folder name.' },
        logline: { type: 'string', description: 'One sentence premise, saved to SCRIPT.md.' },
        cast: { type: 'array', items: CAST_MEMBER, description: 'Characters to ensure exist before shooting.' },
        blueprint: BLUEPRINT,
        style: {
          type: 'object',
          description: 'Look of the film. Appended verbatim to every prompt — this is what makes 120 clips read as one film.',
          properties: {
            look: { type: 'string', description: 'e.g. "cinematic Indian dark-fantasy epic"' },
            palette: { type: 'string', description: 'e.g. "teal and amber"' },
            extras: { type: 'string', description: 'Anything else: "rain-slick stone, ember sparks"' },
            text: { type: 'string', description: 'Full override of the style sentence.' },
          },
        },
        ratio: { type: 'string', description: '16:9 landscape (default) | 9:16 vertical' },
        quality: { type: 'string', description: '360p (default, 10 credits/clip) | 720p (30)' },
        auto_confirm: { type: 'boolean', description: 'false = validated plan + cost, nothing spent.' },
        resume: { type: 'boolean', description: 'Skip clips already on disk. Default true.' },
        project: PROJECT,
      },
      required: ['title', 'blueprint'],
    },
  },
  {
    name: 'flow_project_status',
    description:
      'Progress of a production folder: how many clips are finished, runtime so far, what is missing, ' +
      'and whether the final cut exists. Read-only.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string', description: 'Story title used for the folder.' } },
      required: ['title'],
    },
  },
  {
    name: 'flow_project_assemble',
    description:
      'Re-stitch an existing production folder into FULL.mp4 and refresh the contact sheet. Use after ' +
      'filling in the missing clips. Spends nothing.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string', description: 'Story title used for the folder.' } },
      required: ['title'],
    },
  },
  {
    name: 'flow_characters',
    description:
      'List the saved characters in the current project. These are reference assets — pass their names ' +
      'in a shot\'s `characters` array to lock faces across clips. Read-only.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'flow_generate_clip',
    description:
      'Generate and download ONE clip (10s). Attach `characters` to keep a consistent cast. ' +
      'auto_confirm=false only returns the cost. Consumes credits.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        characters: { type: 'array', items: { type: 'string' }, description: 'Saved character names to attach.' },
        duration: { type: 'string' },
        model: { type: 'string', description: 'omni (default) | lite' },
        ratio: { type: 'string', description: '16:9 (default) | 9:16 | 1:1' },
        quality: { type: 'string', description: '360p (default, cheapest) | 720p' },
        name: { type: 'string', description: 'Output filename base.' },
        auto_confirm: { type: 'boolean', description: 'false = cost estimate only, nothing spent.' },
        project: PROJECT,
      },
      required: ['prompt'],
    },
  },
  {
    name: 'flow_make_long_video',
    description:
      'Build a LONG video from ordered shots: generates each clip, downloads it, and stitches with ffmpeg ' +
      'into one mp4. This is how you exceed Flow\'s per-clip limit. Resumable — finished clips are skipped. ' +
      'Consumes credits (see auto_confirm=false for the estimate).',
    inputSchema: {
      type: 'object',
      properties: {
        shots: { type: 'array', description: 'Ordered shots.', items: shotSchema },
        name: { type: 'string', description: 'Output filename base.' },
        model: { type: 'string', description: 'omni (default) | lite' },
        ratio: { type: 'string', description: '16:9 (default) | 9:16 | 1:1' },
        quality: { type: 'string', description: '360p (default, cheapest) | 720p' },
        auto_confirm: { type: 'boolean', description: 'false = estimate only, spend nothing.' },
        project: PROJECT,
      },
      required: ['shots'],
    },
  },
  {
    name: 'flow_generate_image',
    description:
      'Generate ONE image with Nano Banana (far cheaper than video). Downloads the image. Consumes credits.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        characters: { type: 'array', items: { type: 'string' }, description: 'Saved character names to attach.' },
        ratio: { type: 'string', description: '16:9 (default) | 9:16 | 1:1' },
        name: { type: 'string' },
        auto_confirm: { type: 'boolean', description: 'false = typed only, nothing spent.' },
        project: PROJECT,
      },
      required: ['prompt'],
    },
  },
  {
    name: 'flow_download',
    description:
      'Re-download an existing clip from the project grid by position (0 = newest). Costs nothing — ' +
      'the 720p upscale row is free for a 360p generation. Useful to recover a render whose save failed.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'number', description: 'Tile position, 0 = newest. Default 0.' },
        name: { type: 'string', description: 'Output filename base.' },
        resolution: { type: 'string', description: 'best (default) | original | 720p | 360p' },
        project: PROJECT,
      },
    },
  },
];

const server = new Server({ name: 'flow-mcp', version: '2.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const { name, arguments: args = {} } = params;
  const reply = o => ({ content: [{ type: 'text', text: JSON.stringify(o, null, 2) }] });

  try {
    if (name === 'flow_status') {
      try {
        const { getPage } = await import('./browser.js');
        const p = getPage();
        return reply({ connected: true, browser: currentBrowser(), url: p.url(), output: outputDir() });
      } catch { return reply({ connected: false, hint: 'call flow_connect' }); }
    }

    if (name === 'flow_browser') return reply(browserReport());

    const page = await connect(args.browser);
    const dir = outputDir();
    fs.mkdirSync(dir, { recursive: true });

    if (name === 'flow_projects') {
      const projects = await listProjects(page);
      return reply({ count: projects.length, projects });
    }
    if (name === 'flow_credits') return reply(await getCredits(page));

    // ---- planning and production (no browser needed for flow_plan) --------
    if (name === 'flow_plan') {
      const plan = planLength(args.targetMinutes, RATIO[args.ratio] || '16:9');
      return reply({
        ...plan,
        clipSeconds: CLIP,
        cost: { '360p': plan.clips * 10, '720p': plan.clips * 30 },
        shotSchema: SHOT_SCHEMA,
        rules: [
          'One beat per clip. If two things happen, it is two shots.',
          'Open a scene wide, then cover it: wide -> medium -> close, 3-6 shots per location.',
          'After every big line of dialogue, cut to the listener\'s reaction.',
          'Repeat the location string verbatim across a continuous scene so the set does not drift.',
          'Max 3 characters per shot; Flow loses facial identity beyond that.',
          'Max 3 dialogue lines per 10s clip, each under 12 words.',
          'Hold one silent beat before cutting to a new place — it reads as a scene break.',
          'Name every character exactly as their saved reference, or the face will not match.',
        ],
        ...(args.story ? { story: args.story } : {}),
      });
    }

    if (name === 'flow_project_status') {
      const dir = workspace(args.title);
      const m = loadManifest(dir);
      const prog = await projectProgress(dir, m.shots || []);
      return reply({ title: args.title, folder: dir, final: m.final || null, ...prog });
    }

    if (name === 'flow_project_assemble') {
      const dir = workspace(args.title);
      const m = loadManifest(dir);
      if (!m.shots?.length) return reply({ error: `No manifest in ${dir}` });
      const final = await assemble(dir, m.shots, 'FULL.mp4');
      m.final = final.file;
      // Persist it. Without this save the assembled film is invisible to every
      // later flow_project_status call — it re-reports final: null.
      saveManifest(dir, m);
      const sheet = await contactSheet(dir, m.shots);
      return reply({ status: 'done', folder: dir, ...final, contactSheet: sheet });
    }

    if (name === 'flow_cast_list') {
      await openProject(page, args.project);
      const characters = await listCharacters(page).catch(() => listCast(page));
      return reply({ count: characters.length, characters, project: page.url() });
    }

    if (name === 'flow_cast_create') {
      const existing = await listCharacters(page).catch(() => listCast(page));
      const have = new Set(existing.map(n => n.toLowerCase()));
      const todo = args.cast.filter(c => !have.has(c.name.toLowerCase()));
      const plan = {
        existing, creating: todo.map(c => c.name), skipped: args.cast.filter(c => have.has(c.name.toLowerCase())).map(c => c.name),
        portraitPrompts: todo.map(c => ({ name: c.name, prompt: portraitPrompt(c) })),
      };
      if (!args.auto_confirm) {
        return reply({ status: 'plan', ...plan, message: 'Nothing spent. Re-call with auto_confirm=true to render portraits.' });
      }
      await openProject(page, args.project);
      const created = [];
      for (const c of todo) {
        try {
          await createCharacter(page, { ...c, description: portraitPrompt(c), style: args.style });
          created.push(c.name);
        } catch (e) { log(`character ${c.name} failed: ${e.message.split('\n')[0]}`); }
      }
      const all = await listCharacters(page).catch(() => listCast(page));
      return reply({ status: 'done', created, skipped: plan.skipped, all });
    }

    if (name === 'flow_produce') {
      const dryRun = !args.auto_confirm;
      // Enter the target project first. produce() reads the cast off the
      // Characters page, and on the home page that grid does not exist — which
      // made every existing character look missing and re-paid for portraits.
      await openProject(page, args.project);
      const run = await produce(page, {
        title: args.title,
        logline: args.logline,
        cast: args.cast || [],
        blueprint: args.blueprint,
        style: args.style || {},
        ratio: RATIO[args.ratio] || '16:9',
        tier: tierOf(args.quality),
        resume: args.resume !== false,
        dryRun,
      }, stage => log(stage));
      return reply(run);
    }

    if (name === 'flow_connect') {
      // connect() already lands on the home page, so read credits first and
      // only then enter the project — one navigation instead of two out and in.
      const acct = await getCredits(page);
      const project = await openProject(page, args.project);
      return reply({ connected: true, project, account: acct.account, credits: acct.credits, output: dir });
    }

    if (name === 'flow_characters') {
      await openProject(page, args.project);
      const characters = await listCharacters(page).catch(() => listCast(page));
      return reply({ count: characters.length, characters, project: page.url() });
    }

    if (name === 'flow_download') {
      await openProject(page, args.project);
      const file = await downloadTile(page, args.index || 0,
        path.join(dir, `${SAFE(args.name || `clip_${Date.now()}`)}.mp4`), args.resolution || 'best');
      if (!file) return reply({ status: 'failed', message: 'Tile had no downloadable render. Check the Flow tab.' });
      return reply({ status: 'success', file, probe: await probeClip(file) });
    }

    const ratio = RATIO[args.ratio] || '16:9';
    const tier = tierOf(args.quality);
    const model = pickModel(args.model);
    if (!model) return reply({ error: `Unknown model "${args.model}". Use omni or lite.` });

    if (name === 'flow_generate_image') {
      const est = { model: 'Nano Banana Pro', ratio, credits: 'small (image credits)', clips: 1 };
      if (!args.auto_confirm) {
        return reply({ status: 'estimate', ...est, message: 'Nothing spent. Re-call with auto_confirm=true.' });
      }
      await openProject(page, args.project);
      const base = SAFE(args.name || `img_${Date.now()}`);
      const got = await generateOne(page,
        `Generate an image now using Nano Banana Pro, aspect ratio ${ratio}, no questions asked. ` +
        `Follow this description exactly: ${args.prompt}`,
        path.join(dir, `${base}.mp4`), args.characters || [], 600000, 'original');
      return reply(got ? { status: 'success', file: got }
                       : { status: 'failed', message: 'No image download appeared.' });
    }

    if (name === 'flow_generate_clip' || name === 'flow_make_long_video') {
      const shots = name === 'flow_generate_clip'
        ? [{ prompt: args.prompt, characters: args.characters, duration: args.duration }]
        : args.shots;
      if (!Array.isArray(shots) || !shots.length) return reply({ error: 'shots[] required' });

      const est = estimate(shots, model, tier);
      const base = SAFE(args.name || `flow_${Date.now()}`);

      if (!args.auto_confirm) {
        return reply({ status: 'estimate', ...est, ratio, message: 'Nothing generated. Re-call with auto_confirm=true.' });
      }

      await openProject(page, args.project);

      const files = [];
      for (const [i, shot] of shots.entries()) {
        const dest = path.join(dir, `${base}_shot${String(i + 1).padStart(2, '0')}.mp4`);
        log(`shot ${i + 1}/${shots.length} -> ${path.basename(dest)}`);
        const got = await generateOne(page, shotPrompt(shot, model, ratio, tier), dest, shot.characters || []);
        if (got) { files.push(got); log(`  saved ${path.basename(got)}`); }
        else log(`  shot ${i + 1} produced no downloadable render`);
      }

      if (!files.length) return reply({ status: 'failed', message: 'No clips downloaded. Check the Flow tab.', ...est });
      if (files.length === 1) return reply({ status: 'success', files, ...est });

      const out = path.join(dir, `${base}_final.mp4`);
      await CONCAT(files, out);
      const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=nw=1:nk=1', out]);
      return reply({
        status: 'success', final: out, duration_sec: Math.round(parseFloat(stdout.trim())),
        clips: files, ...est,
      });
    }

    return reply({ error: `Unknown tool ${name}` });
  } catch (e) {
    log('error', e.message);
    return reply({ error: e.message });
  }
});

process.on('SIGINT', async () => { await close(); process.exit(0); });
await server.connect(new StdioServerTransport());
log('ready');
