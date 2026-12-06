// Production workspace: one folder per story, a resumable manifest, and the
// ffmpeg assembly at the end.
//
// The reason this exists: a 20-minute cut is ~120 clips. Losing the thread
// halfway through used to mean guessing which files were already paid for.
// Every clip is recorded the moment it lands, so a re-run skips what exists.
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const run = promisify(execFile);
const log = (...a) => console.error('[flow-project]', ...a);

// Default to <package>/output so the tool works from wherever it is unpacked.
// A hardcoded home path made the shared copy write into a folder that exists on
// one machine only.
export const OUTPUT_ROOT = process.env.FLOW_OUTPUT ||
  path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'output');

export const slug = s => String(s || 'untitled').trim().toLowerCase()
  .replace(/[^\w\s-]/g, '').replace(/\s+/g, '-').slice(0, 60) || 'untitled';

// Folder named after the story, not after a timestamp — the user opens this
// folder and expects to recognise it.
export function workspace(title) {
  const dir = path.join(OUTPUT_ROOT, slug(title));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const manifestPath = dir => path.join(dir, 'manifest.json');

export function loadManifest(dir) {
  const p = manifestPath(dir);
  if (!fs.existsSync(p)) return { title: null, shots: [], final: null };
  try {
    const m = JSON.parse(fs.readFileSync(p, 'utf8'));
    // Early runs wrote a bare array of shot records. Normalise so every caller
    // can assume { title, shots, final } and resume never crashes on old
    // projects — those folders hold paid-for clips that must not be orphaned.
    return Array.isArray(m) ? { title: path.basename(dir), shots: m, final: null } : m;
  } catch { return { title: null, shots: [], final: null }; }
}

export function saveManifest(dir, m) {
  m.updated = new Date().toISOString();
  fs.writeFileSync(manifestPath(dir), JSON.stringify(m, null, 2));
  return m;
}

// A clip counts as done only if the file is really there and non-trivial. A
// zero-byte or 40KB stub means the download died mid-flight.
export function clipDone(rec) {
  return !!(rec && rec.ok && rec.file && fs.existsSync(rec.file) && fs.statSync(rec.file).size > 50000);
}

export async function probe(file) {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,r_frame_rate:format=duration,size',
      '-of', 'default=nw=1', file]);
    const get = k => (stdout.match(new RegExp(`${k}=(.+)`)) || [])[1];
    return { width: +get('width'), height: +get('height'), fps: get('r_frame_rate'), duration: +get('duration'), size: +get('size') };
  } catch { return null; }
}

// Stitch in shot order. Stream-copy is the fast path; when clips come from
// different renders their codec params can differ, and `-c copy` then produces a
// file that stutters or ends early — so verify the duration and fall back to a
// re-encode that is guaranteed correct.
export async function assemble(dir, shots, outName = 'FULL.mp4') {
  const files = shots.filter(clipDone).map(s => s.file);
  if (!files.length) throw new Error('No finished clips to assemble.');

  const list = path.join(dir, '.concat.txt');
  fs.writeFileSync(list, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
  const out = path.join(dir, outName);

  const expected = (await Promise.all(files.map(probe)))
    .reduce((a, p) => a + (p?.duration || 0), 0);

  try {
    await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out], { timeout: 1800000 });
    const got = await probe(out);
    if (got && Math.abs(got.duration - expected) < files.length * 0.5) {
      fs.rmSync(list, { force: true });
      return { file: out, mode: 'copy', duration: got.duration, expected, clips: files.length };
    }
    log(`copy assemble drifted (${got?.duration}s vs ${expected.toFixed(1)}s) — re-encoding`);
  } catch (e) {
    log(`copy assemble failed (${e.message.split('\n')[0]}) — re-encoding`);
  }

  // Re-encode path. Same size/fps across clips keeps this predictable.
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-r', '24', '-c:a', 'aac', '-b:a', '192k', out], { timeout: 3600000 });
  fs.rmSync(list, { force: true });
  const got = await probe(out);
  return { file: out, mode: 'reencode', duration: got?.duration, expected, clips: files.length };
}

// Contact sheet for eyeballing consistency without opening 120 files.
export async function contactSheet(dir, shots, outName = 'contact.jpg') {
  const files = shots.filter(clipDone).map(s => s.file).slice(0, 60);
  if (!files.length) return null;
  const out = path.join(dir, outName);
  const list = path.join(dir, '.sheet.txt');
  fs.writeFileSync(list, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
  // one frame per clip at the 4s mark, tiled 6 wide
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list,
    '-vf', "select='eq(n\\,0)',scale=320:-1,tile=6x10", '-frames:v', '1', '-q:v', '3', out],
    { timeout: 900000 }).catch(() => null);
  fs.rmSync(list, { force: true });
  return fs.existsSync(out) ? out : null;
}

// Total runtime of everything finished, so the caller knows how much of the
// target length is actually on disk.
export async function progress(dir, shots) {
  const done = shots.filter(clipDone);
  const probes = await Promise.all(done.map(s => probe(s.file)));
  const seconds = probes.reduce((a, p) => a + (p?.duration || 0), 0);
  return {
    done: done.length, total: shots.length,
    seconds: Math.round(seconds), minutes: +(seconds / 60).toFixed(2),
    missing: shots.filter(s => !clipDone(s)).map(s => s.id),
  };
}
