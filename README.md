# flow-mcp

Drive Google Flow from any MCP client (Claude Desktop, Cursor, Hermes, custom agents).
No API key: it uses the Flow session already signed in inside your Firefox profile, so it
spends **your own** Flow credits and nothing else.

Turns a written story into: characters → per-shot clips with dialogue → one stitched
film, in a folder named after the story.

> **This package contains no account, no session and no cookies.** Every user signs in
> with their own Google account on first run. Nothing here can spend someone else's
> credits.

---

## Requirements

| Need | Why |
|---|---|
| **Node 18+** | runs the server |
| **Firefox** | the profile Playwright drives |
| **ffmpeg + ffprobe** | stitching and verifying clips |
| **A Google account with Flow access** | the clips are generated on your credits |

```bash
# Debian/Ubuntu
sudo apt install nodejs firefox ffmpeg
npx playwright install firefox
```

---

## Install

```bash
tar -xzf flow-mcp-share.tar.gz
cd flow-mcp
npm install
```

**Sign in once.** This is the only setup step, and it is yours alone — the session stays
in `~/.flow-firefox-profile` on your machine and is never written into the package:

```bash
firefox --profile ~/.flow-firefox-profile https://flow.google.com/
# sign in with the Google account that owns the Flow credits, then close Firefox
```

Already signed in to Flow in your normal Firefox? Copy the session instead of signing in
twice:

```bash
./sync-cookies.sh          # copies cookies.sqlite from your main profile into ~/.flow-firefox-profile
```

Optional paths:

```bash
export FLOW_PROFILE=/path/to/profile      # default ~/.flow-firefox-profile
export FLOW_OUTPUT=/path/to/output        # default <package>/output
```

Verify before spending anything:

```bash
node -e "import('./src/browsers.js').then(m=>console.log(m.setupGuide()))"
```

Register with a client — use the absolute path on **your** machine:

```bash
hermes mcp add flow --command node --args "$PWD/src/index.js"
```

MCP client JSON:

```json
{ "mcpServers": { "flow": { "command": "node", "args": ["/absolute/path/to/flow-mcp/src/index.js"] } } }
```

Give the tool a long timeout — a single clip can take 3-5 minutes, a film takes hours:

```bash
hermes config set mcp_servers.flow.timeout 14400     # 4h
hermes config set mcp_servers.flow.connect_timeout 120
```

Requires `ffmpeg` and `ffprobe` on PATH (assembly + verification).

---

## The five calls that make a film

### 1. Plan (free)

```
flow_plan { targetMinutes: 20 }
```

Returns clip count, cost at both quality tiers, the shot schema to fill, and the
cinematography rules. 20 min = 120 clips = 1200 credits at 360p. A 59s short = 6 clips.

### 2. Create the cast (image credits, one portrait each)

```
flow_cast_create {
  cast: [
    { name: "Aarav",  description: "Young heir, lean, haunted eyes",
      age: "24", build: "lean, wiry", wardrobe: "deep maroon and gold sherwani",
      hair: "short black hair, centre part", signature: "jagged lightning scar on the left temple" },
    { name: "Meera",  description: "Childhood companion turned rival",
      age: "22", wardrobe: "teal silk saree, gold kamarbandh" }
  ],
  style: "The Familiar"
}
```

**This is the step people skip, and it is the whole ballgame.** Typing "Aarav" in a prompt
describes a stranger; a saved character is a reference asset attached to every shot. Skip
it and every clip casts a different actor.

Idempotent: existing characters are skipped, so a re-run never pays twice.
`auto_confirm: false` lists what would be created without spending.

### 3. Produce

```
flow_produce {
  title: "Rudravanshi",
  logline: "An heir discovers his bloodline is a cage.",
  cast: [ ...same cast... ],
  style: { look: "cinematic Indian dark-fantasy epic", palette: "teal and amber" },
  ratio: "16:9",
  quality: "360p",
  blueprint: {
    shots: [
      { id: "s001", beat: "The courtyard wakes",
        action: "Aarav stands alone as lightning splits the sky, rain-slick stone underfoot",
        camera: "slow push-in, medium close-up",
        lighting: "lightning key, torch fill from frame left",
        location: "courtyard of the haveli",
        characters: ["Aarav"],
        dialogue: [{ speaker: "Aarav", line: "Yeh raaj mujhe nahi chahiye." }] },

      { id: "s002", beat: "Meera watches",
        action: "Meera watches from the shadow of the arch, unreadable",
        camera: "static medium, long lens",
        lighting: "torch rim, face half in shadow",
        location: "courtyard of the haveli",
        characters: ["Meera"] }
    ]
  },
  auto_confirm: true
}
```

`auto_confirm: false` returns the validated plan and cost with **zero spend**. Always do
that once on a long film.

What it does, in order, resumably:

1. writes `SCRIPT.md` + `blueprint.json` into the output folder
2. validates the blueprint against the real cast (errors before any credit burns)
3. creates missing characters
4. renders each shot with its dialogue, attaches the named characters, downloads at the
   free 720p row (a 360p generation upscales for free — 10 credits/clip, not 30)
5. stitches `FULL.mp4` and refreshes `contact.jpg`

### 4. Check progress

```
flow_project_status { title: "Rudravanshi" }
```

Finished clips, runtime so far, exactly which shot ids are missing, and whether `FULL.mp4`
already exists.

### 5. Re-stitch after filling gaps

```
flow_project_assemble { title: "Rudravanshi" }
```

Free. Use it after any re-run; assembling is not a paid operation. It also refreshes
`contact.jpg` and records the film in `manifest.json`, so `flow_project_status` reports it.

---

## What protects your credits

These run automatically. There is nothing to configure.

| Guard | Behaviour |
|---|---|
| **Pre-flight balance** | Before the first clip, the remaining shot count × 10 is checked against your balance. If you cannot finish, `status: "insufficient_credits"` and **nothing is generated**. |
| **Unreadable balance** | Reported as `creditWarning` — it never silently assumes you can afford the run. |
| **One retry per shot** | A dropped download is retried once instead of leaving a hole in the film. |
| **Never pay twice** | Every landing clip is recorded immediately; a re-run skips what is on disk. |
| **Cast is read before creating** | Existing characters are matched by name first, so a re-run does not re-buy portraits. |
| **Abort on partial cast** | If a named character cannot be attached, the shot is not generated at all — a stranger's face is worse than no clip. |

---

## Output layout

```
~/flow-mcp/output/<story-slug>/
  001_s001.mp4 …           clips, numbered in cut order
  manifest.json            what is done, what failed and why
  SCRIPT.md                the film, readable, with every line of dialogue
  blueprint.json           the shot list as data
  FULL.mp4                 the film
  contact.jpg              one frame per clip, for eyeballing consistency
```

---

## Other tools

| Tool | Purpose |
|---|---|
| `flow_connect` | open the profile, verify sign-in, enter a project, report balance |
| `flow_status` | connection + current project, no browser work if already up |
| `flow_projects` | every project, newest first |
| `flow_credits` | balance and account, read-only |
| `flow_cast_list` | saved characters — use these exact names in shots |
| `flow_generate_clip` | one clip, ad-hoc |
| `flow_make_long_video` | ordered shots → stitched mp4, no cast management |
| `flow_generate_image` | one still (Nano Banana), far cheaper than video |
| `flow_download` | re-download an existing tile by position; costs nothing |

---

## Credits — what actually costs money

| Action | Cost |
|---|---|
| 10s clip at **360p** | **10 credits** |
| 10s clip at **720p** | 30 credits |
| 720p download of a 360p clip | **free** |
| 1080p / 4K | only offered on 720p generations |
| character portrait | image credits (small) |
| download / assemble / status | free |

So a 20-minute film is **1200 credits**, not 3600. Generate cheap, download the free
upscale.

---

## Why it is built this way

- **One implementation.** Browser logic lives in `src/flow.js` only; the MCP server, the
  batch runner and the producer all route through it. Two copies of this logic is how the
  first version shipped the same bug five times.
- **Download is the completion proof.** A tile's poster renders the instant generation
  starts, so "tile present" is true minutes before the clip is finished. Anything that
  waits on DOM state instead of a real download event hangs.
- **Identity, not counting.** The media grid is virtualised — it holds ~18 tiles no matter
  how many exist, and new clips are inserted at index 0. Counting tiles can never detect a
  new one; the top tile's id is the signal.
- **`insertText`, not `type()`.** A 900-character prompt at a per-key delay blows the
  action timeout and kills the run mid-shot.
- **Never pay twice.** Every clip is recorded the moment it lands; a re-run skips what is
  already on disk.

---

## Troubleshooting

**`Not signed in to Flow`** — cookies expired. Re-run `./sync-cookies.sh` from a profile
that is currently signed in, or sign in with `firefox --profile ~/.flow-firefox-profile`.
Google rotates session cookies when the same account is used elsewhere.

**`Firefox is already running, but is not responding`** — a killed run left a lock.
The MCP now clears stale locks itself and retries once. If it still happens:
```bash
pkill -9 -f flow-firefox-profile
rm -f ~/.flow-firefox-profile/lock ~/.flow-firefox-profile/.parentlock
```

**A clip says `no download`** — the render exists in the project but the save failed.
Recover it free with `flow_download { index: 0 }`. Do **not** regenerate; that pays twice.

**Everything fails at the same shot** — check the flow tab. A "Try again" button in the
agent thread means the turn died (usually a credit approval timeout); setting
`Confirm before generating` to **Never** in the project's Agent settings prevents it.

**Faces drift between clips** — the shot's `characters` array was empty or a name does not
match the saved reference exactly. `flow_cast_list` gives the exact strings.

---

## Tests

```bash
node test-director.js      # offline: length math, prompt compile, validation, workspace, legacy manifest
node verify3.js            # live: 16 tools, dry-run plan, zero credits
node test-ready.js         # live: MCP stdio client, tool list, free calls
node test-live-mcp.js      # live: connect, cast list, credits through the server
node test-credit-guard.js  # live: refuses an unaffordable run, proves credits unchanged
node test-assemble-mcp.js  # live: assemble writes FULL.mp4 and status sees it
node test-multi-clip.js    # live: 2-character shot, dialogue, verified download (costs 10 credits)
```
