#!/usr/bin/env python3
"""Precompute the comic-panel plan for one book (P2 of the visual-audiobook feature).

For a book it: walks content chapters -> groups text segments into ~25s "scenes"
(by estimated spoken duration) -> for each scene asks a local LLM (gemma4:e4b via
llama-swap) to extract a STRUCTURED illustration intent (scene type, key
moment, who/where/lighting/camera, mood) -> deterministically composes the
final SDXL prompt from that extraction + the character/location bible. Writes
an incremental, RESUMABLE JSON plan to
  ~/audiobooks/data/panels/<bookId>.json
so the live layer (later) only has to render + cache images, never run the LLM.

v3 (2026-06-23): Two-job restructure. The LLM no longer composes the SDXL
prompt — it only extracts narrative intent. Python deterministically composes
the SDXL prompt from those structured fields + the bible. This is sharper on
two failure modes that v2 had:
  - The LLM used to pick the wrong moment to illustrate (the setup instead
    of the dramatic beat). v3 forces it to return a single "key_moment"
    sentence and a scene_type (establishing/dialogue/action/climax/etc).
  - The LLM used to either (a) dump full bible visuals into the prompt,
    which panels.ts then had to strip, or (b) forget character state
    mid-scene. v3 returns per-character action/emotion/position, and
    the composer only emits cast members the LLM said are on screen.

Other v3 changes:
  - Chapter summaries: one LLM call per chapter, 2-3 sentences covering
    setting / characters / key action / emotional tone. Cached to
    data/panels/<bookId>.chapter_summaries.json. Provides the per-scene
    LLM with the chapter's overall arc so it can choose camera scale
    (wide for chapter opening, close-up for climax).
  - Recent-scenes window: last 2-3 structured extractions threaded into
    the next prompt (replaces v2's single PREV=previous-prompt). The
    LLM gets narrative continuity, not just the prior panel's text.
  - Bible: passed in FULL (not filtered to present entities) so the LLM
    can decide who is on screen. The deterministic composer respects
    the LLM's choice and only emits cast it picked.
  - PLAN_VERSION bumped to 3. Old v2 plans auto-regenerate on resume.

v7 (2026-07-05): SCREENPLAY pass. Fixed ~25s buckets are now called FRAMES,
and a new Pass A segments each chapter into NARRATIVE SCENES first (like
scenes in a movie: one location, one cast, one lighting setup), producing a
scene header ("slugline") that is LOCKED for every frame inside it:
  - Pass A (screenplay): the LLM walks each chapter's frames in batches of 8
    and decides same-scene/new-scene per frame; new scenes get {where, time,
    lighting, cast, mood, synopsis}. Cached+resumable at
    data/panels/<bookId>.screenplay.json.
  - Pass B (frames): the per-frame LLM call now receives the locked scene
    header and returns ONLY the action beat (caption/who/camera). Location,
    lighting, time and mood are stamped deterministically from the scene
    header, so they cannot drift between frames of the same scene.
  - Plan format: plan_version 7; panels gain scene_id / scene_frame /
    scene_first_idx, and the plan gains a top-level "scenes" array. The
    renderer uses these for per-scene seeds + establishing-frame img2img.
  - --priority-chapter N processes chapter N first (then wraps around) so
    panels are ready where the user is currently listening.
  - --nonfiction keeps the v6 documentary flow (no screenplay pass; every
    frame is its own scene).

Usage:
  python3 precompute_panels.py <bookId> [--count] [--max N] [--model M] [--force]
    --count   just segment + report frame count/runtime, no LLM calls
    --max N   stop after N frames (smoke test)
    --force   ignore resume cache; regenerate all prompts from scratch
    --priority-chapter N     process chapter idx N first, then following
                             chapters, then wrap to earlier ones
    --no-chapter-summaries   skip the chapter-summary precompute pass
                             (re-uses cached summaries if present)
"""
import argparse, json, os, re, sys, time, urllib.error, urllib.request

API = os.environ.get("AUDIOBOOKS_API", "http://127.0.0.1:3002")
LLAMASWAP = os.environ.get("LLAMASWAP_URL", "http://127.0.0.1:9292/v1/chat/completions")
OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "panels")

WORDS_PER_SEC = 2.5          # ~150 wpm TTS
SCENE_TARGET_SEC = 25        # image changes ~every 25s
SCENE_MIN_WORDS = int(SCENE_TARGET_SEC * WORDS_PER_SEC * 0.7)   # ~43
SCENE_MAX_WORDS = int(SCENE_TARGET_SEC * WORDS_PER_SEC * 1.8)   # ~112

PLAN_VERSION = 7  # v7: screenplay pass — chapters segmented into narrative
                  # scenes with locked sluglines; frames inherit scene
                  # location/lighting/cast/mood; per-scene seeds + img2img
                  # chaining in the renderer (see 2026-07-05)

# Pass A batch size: how many consecutive frames the screenplay LLM call
# judges at once. Bigger = more context for boundary decisions but harder
# JSON; 8 frames ≈ 800 words, comfortable inside an 8192-token ctx.
SCREENPLAY_BATCH = 8

# Soft cap on scene length (frames). Single-location chapters legitimately
# segment into one huge scene, but every non-establishing frame renders as an
# img2img variation of the scene's establishing frame — 12 frames (~5 min of
# audio) is the ceiling before we cut a CONTINUATION scene: same locked
# header, new id → new seed + fresh establishing composition.
SCENE_MAX_FRAMES = 12

# Abort the run if this many scenes in a row fail extraction — that means
# the LLM backend is down (e.g. the LLM OOM next to FLUX on GPU1) and
# continuing would fill the plan with junk fallback panels.
MAX_CONSECUTIVE_FAILURES = 8

# How many prior scene extractions to thread into the next prompt's "RECENT
# SCENES" block. 3 is enough for mood arc + camera continuity, small enough
# to stay in token budget.
RECENT_SCENES_WINDOW = 3

FRONTMATTER = re.compile(r"^(copyright|title page|dedication|epigraph|contents|"
                         r"table of contents|about the|acknowledg|also by|"
                         r"cover|map|part [ivx]+|colophon)\b", re.I)

# mood -> SDXL style suffix. A consistent anchor keeps the whole book cohesive
# while the per-scene mood tints the art toward the current act's tone.
STYLE_ANCHOR = "comic book art, clean confident linework, dynamic paneling, detailed"
STYLE_BY_MOOD = {
    "grim":     "gritty dark comic art, heavy ink shadows, desaturated cold palette",
    "tense":    "high-contrast comic art, sharp shadows, noir lighting, dramatic tension",
    "action":   "dynamic action comic art, bold motion lines, vivid saturated colors, explosive energy",
    "eerie":    "eerie horror comic art, sickly green-and-purple palette, deep shadows, unsettling",
    "comedic":  "lively cartoon comic art, exaggerated expressions, bright bold colors",
    "tender":   "soft warm comic illustration, gentle rim lighting, muted warm palette",
    "wondrous": "epic fantasy comic art, luminous magical lighting, rich vivid colors, sense of awe",
}
DEFAULT_MOOD = "tense"

# Valid enumeration values for structured extraction. Used to validate
# the LLM's response and fall back to safe defaults on bad/missing fields.
SCENE_TYPES = {"establishing", "dialogue", "action", "transition", "climax", "reflection", "comedy"}
CAMERA_SHOTS = {"wide", "medium_wide", "medium", "medium_close", "close", "extreme_close"}
CHAR_POSITIONS = {"left", "right", "center", "foreground", "background", "foreground_left",
                  "foreground_right", "background_left", "background_right"}

# v5: no style anchor — user confirmed photoreal is fine. The word budget
# goes entirely to scene-specific content: passage details, character
# action/emotion, and setting specificity.
PROMPT_WORD_BUDGET = 150  # bumped from 100 — need room for passage text + structured fields

# Valid enumeration values for structured extraction. Used to validate
# the LLM's response and fall back to safe defaults on bad/missing fields.
SCENE_TYPES = {"establishing", "dialogue", "action", "transition", "climax", "reflection", "comedy"}
CAMERA_SHOTS = {"wide", "medium_wide", "medium", "medium_close", "close", "extreme_close"}
CHAR_POSITIONS = {"left", "right", "center", "foreground", "background", "foreground_left",
                  "foreground_right", "background_left", "background_right"}

SCREENPLAY_SYS_PROMPT = """\
You are a screenwriter adapting a novel into a movie. You are segmenting a \
chapter into SCENES: a scene is a continuous stretch of story in ONE location \
with ONE cast and one consistent lighting setup. A new scene starts only when \
the story CUTS — to a different location, a jump in time, or a different set \
of characters.

You are given the CURRENT SCENE (if one is open) and a numbered list of \
consecutive story FRAMES (~25 seconds of narration each). For EACH frame \
decide: does it CONTINUE the current scene, or START a new one?

Respond with ONLY a compact JSON object. No prose, no markdown fences:

{"frames": [
  {"i": <frame number>, "scene": "same"},
  {"i": <frame number>, "scene": "new",
   "where": "<name of the immediate setting, e.g. 'round chamber'. Use a bible location name ONLY when the scene is actually set at that exact place>",
   "setting": "<10-18 words: what the place LOOKS like — architecture, key objects, colors. From the passage, not invented>",
   "time": "<time of day / light context, e.g. 'night', 'dawn', 'torchlit interior'>",
   "lighting": "<short lighting description that fits the WHOLE scene>",
   "cast": ["<bible character names physically present in this scene>"],
   "mood": "<one of: grim|tense|action|eerie|comedic|tender|wondrous>",
   "synopsis": "<1-2 sentences: what happens in this scene>"}
]}

RULES:
- Scenes should be LONG — typically 3 to 15 frames. Do NOT start a new scene \
for dialogue turns, action escalation, or dramatic beats inside the same \
place and time. Only cut for real location / time / cast changes.
- If a frame stays in the same place and time as the frame before it, it is \
"scene": "same" — even when the action, speaker, or topic shifts. Most \
frames are "same".
- If no CURRENT SCENE is given, the first frame MUST be "scene": "new".
- Use bible character and location names VERBATIM when they match.
- cast = characters physically present in the scene, max 4 names.
- Output exactly one entry for EVERY frame number given, in order.
- Output ONLY the JSON object.
"""

FRAME_SYS_PROMPT = """\
You are a film director's assistant converting a novel into a shot list. \
The screenplay pass has already LOCKED the current scene: its location, time \
of day, lighting, cast and mood are fixed and will be appended to the image \
prompt automatically. Your job is to describe THIS frame — the single most \
important visual beat of the passage — as ONE cinematic shot INSIDE that \
locked scene.

Respond with ONLY a compact JSON object. No prose, no explanation, no \
markdown fences. The JSON must match this shape exactly:

{
  "scene_type": "<one of: establishing|dialogue|action|transition|climax|reflection|comedy>",
  "key_moment": "<ONE sentence — the single most narratively important visual in this passage>",
  "who": [
    {
      "name": "<SCENE CAST name (bible name verbatim)>",
      "action": "<short verb phrase — what they are doing RIGHT NOW>",
      "emotion": "<one word: e.g. angry, terrified, tender, determined, haughty>",
      "position": "<one of: left|right|center|foreground|background>"
    }
  ],
  "camera": "<one of: wide|medium_wide|medium|medium_close|close|extreme_close>",
  "foreground": "<concrete visual detail in the foreground of THIS shot, from the passage>",
  "background": "<concrete visual detail in the background of THIS shot, from the passage>",
  "caption": "<30-55 words. Fluent THIRD-PERSON, PRESENT-TENSE description of \
the shot: who is doing what, with what objects, in what pose. Do NOT \
re-describe the location, the lighting, or any character's appearance — \
those are locked and appended automatically. Refer to characters by NAME \
ONLY. No dialogue quotes, no inner thoughts, never first person.>"
}

RULES:
- Choose THE single most narratively important moment in the passage. If \
the passage has a fight, draw the punch — not the setup. If it has a \
reveal, draw the reaction — not the explanation.
- who[] = only characters ON SCREEN in this exact shot; use SCENE CAST \
names verbatim (a bible character outside the cast may be added if the \
passage clearly puts them on screen). Cap at 3.
- `key_moment` is a complete sentence, 10-20 words, describing what we SEE \
— not what a character feels.
- Camera: 'wide'/'medium_wide' for action and establishing beats; \
'close'/'extreme_close' for emotional beats; 'medium' for dialogue.
- `caption` is the most important field: it becomes the image prompt core. \
Concrete nouns, visible actions and poses only — the set dressing is \
already handled. If the NARRATOR note names who "I" is, always use that \
name, never "I" or "the narrator".
- Output ONLY the JSON object. No prose, no markdown.
"""

# Nonfiction books (no character bible): the fiction schema hunts for cast
# members and dramatic beats that don't exist, so use a documentary framing
# instead. Same JSON shape so parse_extraction() works unchanged; who[] takes
# free-form people/groups from the passage (e.g. "Arawak villagers",
# "British soldiers").
EXTRACTION_SYS_PROMPT_NONFICTION = """\
You are an art director's assistant illustrating a NONFICTION book (history, \
essay, memoir, science). Given a passage and recent scene summaries, extract \
structured information for ONE documentary-style photorealistic illustration \
of what the passage describes.

Respond with ONLY a compact JSON object. No prose, no explanation, no \
markdown fences. The JSON must match this shape exactly:

{
  "scene_type": "<one of: establishing|dialogue|action|transition|climax|reflection|comedy>",
  "key_moment": "<ONE sentence — the single most visually concrete event or place in this passage>",
  "who": [
    {
      "name": "<person or group described in the passage, e.g. 'Arawak villagers', 'British soldiers'>",
      "action": "<short verb phrase — what they are doing>",
      "emotion": "<one word>",
      "position": "<one of: left|right|center|foreground|background>"
    }
  ],
  "where": "<concrete place and era, e.g. 'Boston harbor, 1770s' — or 'unknown'>",
  "when": "<time of day or lighting context>",
  "lighting": "<short lighting description>",
  "camera": "<one of: wide|medium_wide|medium|medium_close|close|extreme_close>",
  "foreground": "<concrete visual detail in the foreground of THIS scene>",
  "background": "<concrete visual detail in the background of THIS scene>",
  "mood": "<one of: grim|tense|action|eerie|comedic|tender|wondrous>",
  "caption": "<40-60 words. Fluent THIRD-PERSON, PRESENT-TENSE description of \
the single image, like a caption on a documentary photograph: who is doing \
what, where, era-accurate clothing/architecture/technology, foreground and \
background detail, lighting. No dialogue quotes, never first person.>"
}

RULES:
- Depict the ERA faithfully: clothing, buildings, tools, and setting must \
match the time and place the passage describes.
- If the passage is abstract argument with no concrete scene, illustrate the \
most concrete example, event, place, or document it mentions.
- `caption` is the most important field: it becomes the image prompt. \
Concrete nouns and visible actions only.
- Output ONLY the JSON object. No prose, no markdown.
"""

CHAPTER_SUMMARY_SYS_PROMPT = """\
You are a visual scene analyst. Given a chapter of a novel, extract the \
concrete visual details that an illustrator would need to draw each major \
scene. Focus on:

1. SETTING: What does the environment look like? Architecture, lighting, \
weather, time of day, colors, objects, props.
2. CHARACTERS: Who is present? What are they wearing? What are they doing? \
What is their emotional state?
3. KEY VISUAL MOMENTS: What is the single most visually striking moment in \
the chapter? Describe it as if directing a film shot.
4. MOOD: What is the dominant visual tone? (e.g. warm torchlit, cold blue, \
chaotic action, quiet tension)

Be CONCRETE and SPECIFIC. Use sensory language. Avoid plot summary — focus \
on what you would SEE and HEAR. 3-4 sentences maximum. No preamble, no \
"this chapter" or "in this chapter" — just the description.
"""

# ── Bible loading ─────────────────────────────────────────────────────────

def load_bible(book_id):
    """Load per-book character/location bible. Manual file always wins."""
    bible_path = os.path.join(OUT_DIR, f"{book_id}.bible.json")
    if not os.path.exists(bible_path):
        return None
    with open(bible_path) as f:
        bible = json.load(f)
    # Build alias->entry index for fast lookup (used for hinting the LLM
    # about which cast members are mentioned in the passage, and for
    # resolving the LLM's who[] -> bible visuals)
    idx = {}
    for c in bible.get("characters", []):
        for alias in c.get("aliases", [c["name"]]):
            idx[alias.lower()] = ("char", c)
    for l in bible.get("locations", []):
        for alias in l.get("aliases", [l["name"]]):
            idx[alias.lower()] = ("loc", l)
    return {"bible": bible, "index": idx}

def lookup_char(bible, name):
    """Look up a character by name. Accepts either the inner bible dict
    ({"characters": [...], "locations": [...]}) or the wrapper from
    load_bible() ({"bible": {...}, "index": {...}})."""
    if not bible: return None
    if "bible" in bible: bible = bible["bible"]
    for c in bible.get("characters", []):
        if c["name"].lower() == name.lower(): return c
    return None

def lookup_loc(bible, name):
    """Look up a location by name. Accepts either dict shape (see lookup_char)."""
    if not bible: return None
    if "bible" in bible: bible = bible["bible"]
    for l in bible.get("locations", []):
        if l["name"].lower() == name.lower(): return l
    return None

def detect_hint_entities(scene_text, bible):
    """Quick alias string-match. Returns (present_char_names, present_loc_names)
    detected from the scene text. Used as a HINT for the LLM, not a
    hard filter — the LLM still decides who's actually on screen."""
    if not bible: return [], []
    text_lower = scene_text.lower()
    chars, locs = set(), set()
    for alias_lower, (etype, entry) in bible["index"].items():
        if alias_lower in text_lower:
            (chars if etype == "char" else locs).add(entry["name"])
    return sorted(chars), sorted(locs)

# ── API helpers ───────────────────────────────────────────────────────────

def api_get(path):
    return json.load(urllib.request.urlopen(API + path, timeout=60))

def llm(model, sys_prompt, user_message, max_tokens=300, temperature=0.4):
    body = {"model": model, "chat_template_kwargs": {"enable_thinking": False}, "temperature": temperature, "max_tokens": max_tokens,
            "messages": [{"role": "system", "content": sys_prompt},
                         {"role": "user", "content": user_message}]}
    r = urllib.request.Request(LLAMASWAP, data=json.dumps(body).encode(),
                               headers={"Content-Type": "application/json"})
    d = json.load(urllib.request.urlopen(r, timeout=180))
    return d["choices"][0]["message"]["content"].strip()

# GPU-yield handshake with the live renderer (panels.ts): the app touches
# this flag while panels are queued/rendering for a listener. While the flag
# is fresh we pause ALL LLM calls — the LLM goes idle, llama-swap TTL (300s)
# unloads it, and FLUX gets GPU1 to itself (~13s/panel instead of the
# 2.5-minute thrash when both share the card). We resume ~2 min after the
# last render activity; the plan checkpoint/resume machinery makes the pause
# free.
RENDER_FLAG = os.path.join(OUT_DIR, ".render_active")
RENDER_FLAG_FRESH_SEC = 120

def _wait_render_idle():
    waited = False
    while True:
        try:
            age = time.time() - os.path.getmtime(RENDER_FLAG)
        except OSError:
            break  # no flag — nobody is watching panels
        if age > RENDER_FLAG_FRESH_SEC:
            break
        if not waited:
            print("  [yield] live renders active — pausing LLM calls", flush=True)
            waited = True
        time.sleep(15)
    if waited:
        print("  [yield] renders idle — resuming", flush=True)

# Reciprocal yield to the JOB PIPELINE's cover-letter generator: llm_guard.py
# (OpenClawCoding/automation) touches this flag when gemma4:12b can't load
# because GPU1 is occupied. Pause our LLM calls while it's fresh so
# llama-swap's single swap slot (and GPU1) go to the letters; the checkpoint/
# resume machinery makes the pause free, same as the render-flag yield above.
JOBS_FLAG = os.path.join(OUT_DIR, ".jobs_llm_active")
JOBS_FLAG_FRESH_SEC = 180

def _wait_jobs_idle():
    waited = False
    while True:
        try:
            age = time.time() - os.path.getmtime(JOBS_FLAG)
        except OSError:
            break  # no flag — no letters being generated
        if age > JOBS_FLAG_FRESH_SEC:
            break
        if not waited:
            print("  [yield] job-pipeline LLM active — pausing our LLM calls", flush=True)
            waited = True
        time.sleep(15)
    if waited:
        print("  [yield] job pipeline idle — resuming", flush=True)

def llm_with_retry(model, sys_prompt, user_message, max_tokens=300, temperature=0.4,
                   max_retries=3, base_delay=2.0):
    """Same as llm() but retries on transient llama-swap errors (HTTP 500
    during model hot-load, evictions, etc.). Used by the chapter-summary
    phase where each failed request burns ~30s of model-load time and we
    don't want to give up on a chapter just because the LLM wasn't warm.
    Also the single choke point for the GPU-yield pause — every pass calls
    the LLM through here."""
    _wait_render_idle()
    _wait_jobs_idle()
    last_err = None
    for attempt in range(max_retries):
        try:
            return llm(model, sys_prompt, user_message, max_tokens, temperature)
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code not in (500, 502, 503, 504):
                raise
        except Exception as e:
            last_err = e
        if attempt < max_retries - 1:
            time.sleep(base_delay * (2 ** attempt))
    raise last_err

# ── Robust JSON extraction ───────────────────────────────────────────────

def _find_json_object(text):
    """Locate the outermost JSON object in a string, tolerating prose
    wrapping and stray braces. Returns the substring or None."""
    # First try a balanced-brace scan
    start = text.find("{")
    while start != -1:
        depth = 0
        for i in range(start, len(text)):
            ch = text[i]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return text[start:i+1]
        # Unbalanced — try next "{"
        start = text.find("{", start + 1)
    return None

def _fix_unquoted_enums(raw, enum_map):
    """Fix common small-LLM JSON errors (seen with granite4): unquoted enum values like
    "mood": grim  or  "scene_type": climax. Returns the patched string."""
    for field, allowed in enum_map.items():
        for val in allowed:
            # Match  "field": val  (not quoted) and insert quotes
            raw = re.sub(rf'("{field}"\s*:\s*){val}\b',
                         rf'\1"{val}"', raw, flags=re.IGNORECASE)
    return raw

def parse_extraction(text):
    """Parse the LLM's structured extraction. Returns a dict with all
    expected fields populated (using safe defaults for missing/invalid
    values). Never raises."""
    defaults = {
        "scene_type": "transition", "key_moment": "", "who": [],
        "where": "unknown", "when": "", "lighting": "", "camera": "medium",
        "foreground": "", "background": "", "mood": DEFAULT_MOOD,
        "caption": "",
    }
    enum_map = {
        "scene_type": SCENE_TYPES,
        "camera": CAMERA_SHOTS,
        "mood": set(STYLE_BY_MOOD.keys()),
    }

    raw = _find_json_object(text)
    if raw:
        raw = _fix_unquoted_enums(raw, enum_map)
        try:
            o = json.loads(raw)
        except Exception:
            o = None
        if isinstance(o, dict):
            return _normalise_extraction(o, defaults, enum_map)

    # Fallback: regex extract individual fields, then default the rest.
    o = {}

    def _extract(field, default=""):
        m = re.search(rf'"{field}"\s*:\s*"((?:[^"\\]|\\.)*)"', raw or text, re.S)
        if m: return m.group(1).strip()
        # unquoted form
        m = re.search(rf'"{field}"\s*:\s*([^",\}}\n]+)', raw or text)
        if m: return m.group(1).strip().strip('"')
        return default

    o["scene_type"] = _extract("scene_type", defaults["scene_type"])
    o["key_moment"] = _extract("key_moment", defaults["key_moment"])
    o["where"]      = _extract("where", defaults["where"])
    o["when"]       = _extract("when", defaults["when"])
    o["lighting"]   = _extract("lighting", defaults["lighting"])
    o["camera"]     = _extract("camera", defaults["camera"])
    o["foreground"] = _extract("foreground", defaults["foreground"])
    o["background"] = _extract("background", defaults["background"])
    o["mood"]       = _extract("mood", defaults["mood"])
    o["caption"]    = _extract("caption", defaults["caption"])
    o["who"]        = []  # too complex to regex-recover reliably
    return _normalise_extraction(o, defaults, enum_map)

def _normalise_extraction(o, defaults, enum_map):
    """Validate types/enums and fill missing fields with defaults."""
    out = dict(defaults)

    if o.get("scene_type") in SCENE_TYPES:
        out["scene_type"] = o["scene_type"]
    if o.get("camera") in CAMERA_SHOTS:
        out["camera"] = o["camera"]
    if o.get("mood") in STYLE_BY_MOOD:
        out["mood"] = o["mood"]

    for f in ("key_moment", "where", "when", "lighting", "foreground", "background", "caption"):
        v = o.get(f)
        if isinstance(v, str):
            out[f] = v.strip()

    # who: list of {name, action, emotion, position}
    who_in = o.get("who")
    if isinstance(who_in, list):
        out["who"] = []
        for entry in who_in:
            if not isinstance(entry, dict): continue
            name = entry.get("name")
            if not isinstance(name, str) or not name.strip(): continue
            who_entry = {"name": name.strip(),
                         "action":   str(entry.get("action",   "")).strip(),
                         "emotion":  str(entry.get("emotion",  "")).strip(),
                         "position": str(entry.get("position", "")).strip()}
            if who_entry["position"] not in CHAR_POSITIONS:
                who_entry["position"] = ""
            out["who"].append(who_entry)
            if len(out["who"]) >= 4:  # cap to 4 — keeps token budget sane
                break
    return out

def parse_chapter_summary(text):
    """Return a 2-3 sentence summary, or None on failure."""
    if not text: return None
    # Strip stray markdown or "Summary:" preambles
    text = re.sub(r"^\s*(Summary|Here is a summary|Here's a summary)[:\s]*",
                  "", text, flags=re.I).strip()
    text = re.sub(r"```.*?```", "", text, flags=re.S).strip()
    if not text: return None
    return text[:600]

# ── Pass A: screenplay segmentation ──────────────────────────────────────

def build_screenplay_user_message(bible, chapter_summary, current_scene, batch):
    """User message for one screenplay batch. `batch` = [(global_idx, frame)]."""
    parts = []
    if bible:
        char_lines = [f"  {c['name']}: {_trim_visual(c.get('visual', ''), 8)}"
                      for c in bible["bible"].get("characters", [])]
        loc_lines = [f"  {l['name']}" for l in bible["bible"].get("locations", [])]
        block = "BIBLE CAST:\n" + "\n".join(char_lines)
        if loc_lines:
            block += "\n\nBIBLE LOCATIONS:\n" + "\n".join(loc_lines)
        parts.append(block)
    if chapter_summary:
        parts.append("CHAPTER CONTEXT:\n" + chapter_summary)
    if current_scene:
        parts.append("CURRENT SCENE (open — frames continue it unless the story cuts):\n"
                     f"  WHERE: {current_scene.get('where', 'unknown')}"
                     f" | TIME: {current_scene.get('time', '')}"
                     f" | CAST: {', '.join(current_scene.get('cast', [])) or '—'}\n"
                     f"  SYNOPSIS: {current_scene.get('synopsis', '')}")
    else:
        parts.append("CURRENT SCENE: none — the chapter is just starting, so the "
                     "first frame must be \"scene\": \"new\".")
    frame_lines = [f"FRAME {gi}:\n{fr['text']}" for gi, fr in batch]
    parts.append("\n\n".join(frame_lines))
    return "\n\n".join(parts)

def parse_screenplay_batch(text, frame_ids):
    """Parse the screenplay LLM response into {global_frame_idx: decision}.
    Missing/broken entries default to {"scene": "same"} (safe: continues
    the open scene). Never raises."""
    out = {}
    raw = _find_json_object(text)
    entries = []
    if raw:
        try:
            o = json.loads(raw)
            if isinstance(o, dict) and isinstance(o.get("frames"), list):
                entries = o["frames"]
            elif isinstance(o, list):
                entries = o
        except Exception:
            pass
    for e in entries:
        if not isinstance(e, dict):
            continue
        try:
            i = int(e.get("i"))
        except (TypeError, ValueError):
            continue
        if i not in frame_ids:
            continue
        if str(e.get("scene", "same")).strip().lower() != "new":
            out[i] = {"scene": "same"}
            continue
        cast = e.get("cast")
        cast = [str(c).strip() for c in cast if str(c).strip()] if isinstance(cast, list) else []
        out[i] = {
            "scene": "new",
            "where": str(e.get("where") or "unknown").strip() or "unknown",
            "setting": str(e.get("setting") or "").strip()[:200],
            "time": str(e.get("time") or "").strip(),
            "lighting": str(e.get("lighting") or "").strip(),
            "cast": cast[:4],
            "mood": e.get("mood") if e.get("mood") in STYLE_BY_MOOD else DEFAULT_MOOD,
            "synopsis": str(e.get("synopsis") or "").strip()[:400],
        }
    for i in frame_ids:
        out.setdefault(i, {"scene": "same"})
    return out

def load_screenplay(book_id, n_frames, force=False):
    """Load the Pass A cache. Returns (screenplay_dict, path). The cache is
    invalidated when the book's frame segmentation changes (n_frames)."""
    path = os.path.join(OUT_DIR, f"{book_id}.screenplay.json")
    sp = {"book_id": book_id, "version": 1, "n_frames": n_frames,
          "scenes": [], "done_chapters": []}
    if not force and os.path.exists(path):
        try:
            prev = json.load(open(path))
            if prev.get("version") == 1 and prev.get("n_frames") == n_frames:
                sp = prev
                print(f"screenplay: resuming — {len(sp['scenes'])} scenes across "
                      f"{len(sp['done_chapters'])} chapters cached")
            else:
                print("screenplay cache stale (segmentation changed) — rebuilding")
        except Exception:
            pass
    return sp, path

def screenplay_chapter(sp, path, ch, chfr, bible, ch_summary, model):
    """Pass A for ONE chapter — segment its frames into narrative scenes,
    append them to sp["scenes"], mark the chapter done, checkpoint. Scenes
    never span chapters. Each scene is {id, chapter_idx, frame_start,
    frame_end, where, time, lighting, cast, mood, synopsis} with frame_*
    as GLOBAL frame indices. Returns the new scenes."""
    cur = None
    first_new = len(sp["scenes"])
    consecutive_failures = 0
    for b0 in range(0, len(chfr), SCREENPLAY_BATCH):
        batch = chfr[b0:b0 + SCREENPLAY_BATCH]
        batch_ids = [gi for gi, _ in batch]
        user_msg = build_screenplay_user_message(bible, ch_summary, cur, batch)
        try:
            # Worst case (all 8 frames "new") is ~1000+ tokens of JSON — a
            # tight budget truncates the object and every frame silently
            # falls back to "same", producing one giant unknown scene.
            raw = llm_with_retry(model, SCREENPLAY_SYS_PROMPT, user_msg,
                                 max_tokens=1600, temperature=0.3)
            decisions = parse_screenplay_batch(raw, batch_ids)
            consecutive_failures = 0
        except Exception as e:
            print(f"  screenplay ch {ch} @frame {batch_ids[0]}: LLM error "
                  f"after retries: {e}; continuing current scene")
            decisions = {i: {"scene": "same"} for i in batch_ids}
            consecutive_failures += 1
            if consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                json.dump(sp, open(path, "w"), indent=1)
                sys.exit("ABORT: screenplay pass — consecutive LLM failures; "
                         "the LLM backend looks down. Progress checkpointed "
                         f"to {path}; re-run to resume.")
        for gi, fr in batch:
            d = decisions[gi]
            # Over-segmentation guard: granite4 tends to mark every frame
            # "new" even when nothing moved. A "new" scene whose WHERE and
            # TIME match the open scene is a continuation — merge it (union
            # the casts so late arrivals still get identity anchors).
            if (d.get("scene") == "new" and cur is not None and
                    (d.get("where") or "unknown").strip().lower() ==
                    (cur.get("where") or "unknown").strip().lower() and
                    (d.get("time") or "").strip().lower() ==
                    (cur.get("time") or "").strip().lower()):
                for name in d.get("cast", []):
                    if name not in cur["cast"] and len(cur["cast"]) < 5:
                        cur["cast"].append(name)
                d = {"scene": "same"}
            if d.get("scene") == "new" or cur is None:
                if d.get("scene") != "new":
                    # LLM said "same" but no scene is open — synthesize one
                    hint_chars, hint_locs = detect_hint_entities(fr["text"], bible)
                    d = {"where": hint_locs[0] if hint_locs else "unknown",
                         "time": "", "lighting": "", "cast": hint_chars[:4],
                         "mood": DEFAULT_MOOD, "synopsis": ""}
                # granite4 loves to force-fit a bible location name onto any
                # scene. Trust the claim only when one of the location's
                # aliases literally appears near the scene start (this batch's
                # text) — otherwise it's just a label and the composer anchors
                # with `setting` instead of the bible visual.
                where_bible = False
                loc = lookup_loc(bible, d.get("where", ""))
                if loc:
                    batch_text = " ".join(f["text"] for _, f in batch).lower()
                    aliases = [a.lower() for a in loc.get("aliases", [loc["name"]])]
                    where_bible = any(a in batch_text for a in aliases)
                cur = {"id": len(sp["scenes"]), "chapter_idx": ch,
                       "frame_start": gi, "frame_end": gi,
                       "where": d.get("where", "unknown"),
                       "where_bible": where_bible,
                       "setting": d.get("setting", ""),
                       "time": d.get("time", ""),
                       "lighting": d.get("lighting", ""),
                       "cast": d.get("cast", []),
                       "mood": d.get("mood", DEFAULT_MOOD),
                       "synopsis": d.get("synopsis", "")}
                sp["scenes"].append(cur)
            elif gi - cur["frame_start"] >= SCENE_MAX_FRAMES:
                # Soft cut: continuation scene with the same locked header
                cur = dict(cur, id=len(sp["scenes"]), frame_start=gi,
                           frame_end=gi, cont=True)
                sp["scenes"].append(cur)
            else:
                cur["frame_end"] = gi
    sp["done_chapters"].append(ch)
    json.dump(sp, open(path, "w"), indent=1)
    new_scenes = sp["scenes"][first_new:]
    n_fr = sum(s["frame_end"] - s["frame_start"] + 1 for s in new_scenes)
    print(f"  screenplay ch {ch}: {len(new_scenes)} scenes, "
          f"{n_fr/max(len(new_scenes),1):.1f} frames/scene "
          f"— {'; '.join((s['where'] or 'unknown')[:32] for s in new_scenes[:5])}"
          f"{'…' if len(new_scenes) > 5 else ''}")
    return new_scenes

# ── Prompt composers ─────────────────────────────────────────────────────

def build_extraction_user_message(passage, bible, hint_chars, hint_locs,
                                   chapter_summary, recent_scenes):
    """Build the user message for the structured-extraction LLM call.

    Stack (top-down, most important first):
      1. CHAPTER CONTEXT — overall arc of this chapter (2-3 sentences)
      2. BIBLE — full cast + locations (LLM picks who's on screen)
      3. RECENT SCENES — last 2-3 structured extractions, one line each
      4. Passage — the actual scene text
    """
    parts = []

    if chapter_summary:
        parts.append("CHAPTER CONTEXT (overall arc of this chapter):\n" +
                     chapter_summary)

    if bible:
        char_lines = [f"  {c['name']}: {c['visual']}"
                      for c in bible["bible"].get("characters", [])]
        loc_lines = [f"  {l['name']}: {l['visual']}"
                     for l in bible["bible"].get("locations", [])]
        cast_block = "CAST (use these visual descriptions verbatim):\n" + "\n".join(char_lines)
        if loc_lines:
            cast_block += "\n\nLOCATIONS (use these visual descriptions verbatim):\n" + "\n".join(loc_lines)
        narrator = bible["bible"].get("narrator")
        if narrator:
            cast_block += (f"\n\nNARRATOR: the passage is first-person; \"I\" is "
                           f"{narrator}. Always call them {narrator}, never \"I\".")
        # Hint the LLM about which cast are mentioned, but don't filter
        if hint_chars or hint_locs:
            hints = []
            if hint_chars: hints.append("mentioned chars: " + ", ".join(hint_chars))
            if hint_locs:  hints.append("mentioned locations: " + ", ".join(hint_locs))
            cast_block += "\n\n" + " | ".join(hints)
        parts.append(cast_block)

    if recent_scenes:
        lines = []
        for s in recent_scenes:
            who_names = ", ".join(w["name"] for w in s.get("who", [])) or "—"
            # Include character state for continuity
            char_states = []
            for w in s.get("who", []):
                state = w.get("name", "")
                if w.get("emotion"):
                    state += f" ({w['emotion']})"
                if w.get("action"):
                    state += f" {w['action']}"
                char_states.append(state)
            char_state_str = "; ".join(char_states) if char_states else ""
            km = s.get("key_moment") or ""
            km = km.strip() if isinstance(km, str) else ""
            if not km:
                prompt_fb = s.get("prompt")
                km = (prompt_fb or "")[:100]
            lines.append(f"  [{s.get('scene_type', '?')}/{s.get('mood', '?')}] "
                         f"({who_names}) {km}")
            if char_state_str:
                lines[-1] += f" | state: {char_state_str}"
        parts.append("RECENT SCENES (continuity, do not repeat):\n" + "\n".join(lines))

    parts.append("Passage:\n" + passage)
    return "\n\n".join(parts)

def _strip_dialogue(text):
    """Remove quoted dialogue spans — FLUX either tries to render the words
    as text or wastes attention on them. Straight single quotes are left
    alone (apostrophes)."""
    if not text:
        return text
    text = re.sub(r'“[^”]*”', '', text)
    text = re.sub(r'"[^"]*"', '', text)
    text = re.sub(r"‘[^’]*’", '', text)
    return re.sub(r'\s{2,}', ' ', text).strip(' ,;')


def _fix_first_person(text, narrator):
    """Map first-person narration onto the named POV character so the prompt
    reads in third person ('I turned' -> 'Carl turned'). Rough but far
    better than 'I' reaching the image model."""
    if not text or not narrator:
        return text
    text = re.sub(r"\bI\b", narrator, text)
    text = re.sub(r"\b[Mm]y\b", narrator + "'s", text)
    text = re.sub(r"\bme\b", narrator, text)
    return text


def _trim_visual(visual, max_words=16):
    """Trim a bible visual to a word budget at CLAUSE boundaries — always
    keeps at least the first clause, never chops mid-clause (v5 took only
    the first clause, producing fragments like 'Mordecai, a tall,')."""
    clauses = [c.strip() for c in (visual or "").split(",") if c.strip()]
    out, n = [], 0
    for c in clauses:
        w = len(c.split())
        if out and n + w > max_words:
            break
        out.append(c)
        n += w
    trimmed = ", ".join(out)
    # Strip dangling function words left by a mid-phrase comma in the bible
    # text ("...dungeon in an iconic," -> "...dungeon")
    words = trimmed.split()
    while words and words[-1].lower() in ("a", "an", "the", "with", "in", "of",
                                          "and", "or", "his", "her", "their",
                                          "wearing", "only"):
        words.pop()
    return " ".join(words).rstrip(",")


def compose_flux_prompt(extraction, bible, passage_text=None):
    """Deterministic FLUX prompt composition — v6.

    The LLM's fluent `caption` is the core of the prompt; deterministic
    anchors are layered around it:
    1. Caption — 40-60 word third-person present-tense description of the
       image (dialogue stripped, first person mapped to the bible narrator).
       Fallback when missing: foreground + background + key_moment.
    2. Character identity anchors — bible visual (clause-trimmed) + action +
       emotion for up to 2 on-screen characters. The caption is instructed
       NOT to describe appearance, so identity lives here.
    3. Lighting — only if the caption doesn't already cover it.
    4. Bible location anchor — only when `where` is known AND the location
       isn't already mentioned in the caption (v5 stamped the anchor on
       every scene, dragging e.g. 'golden-brick streets' into indoor shots).
    5. Camera direction.
    Raw passage text is NO LONGER injected — v5's keyword-filtered excerpt
    polluted prompts with first-person narration, dialogue quotes, and
    mid-sentence truncations.
    """
    b = bible["bible"] if bible and "bible" in bible else bible
    narrator = (b or {}).get("narrator")

    parts = []

    # 1. Caption core (or fg/bg/key_moment fallback)
    caption = _fix_first_person(_strip_dialogue(_clean_setting(extraction.get("caption"))), narrator)
    if caption:
        parts.append(caption.rstrip("."))
    else:
        for f in ("foreground", "background"):
            v = _fix_first_person(_strip_dialogue(_clean_setting(extraction.get(f))), narrator)
            if v:
                parts.append(v)
        km = _fix_first_person(_strip_dialogue(_clean_setting(extraction.get("key_moment"))), narrator)
        if km:
            parts.append(km.rstrip("."))

    # 2. Character identity anchors — filter to usable names BEFORE capping
    # at 2, so a hallucinated name can't push a bible character off the prompt
    n_anchored = 0
    for w in extraction.get("who", []):
        if n_anchored >= 2:
            break
        char = lookup_char(bible, w.get("name", ""))
        if char:
            name, visual = char["name"], _trim_visual(char.get("visual", ""))
        elif not bible:
            # Nonfiction / no bible: keep the LLM's free-form group or person
            name, visual = (w.get("name") or "").strip(), ""
            if not name:
                continue
        else:
            continue  # hallucinated name — not in the bible, skip
        n_anchored += 1
        char_parts = [name]
        # Skip the appearance anchor when the caption already describes this
        # character (granite4 often copies the bible visual into the caption
        # despite instructions — appending it again just burns budget).
        if visual and _is_similar(visual, caption or "", 0.45):
            visual = ""
        if visual:
            char_parts.append(visual)
        if w.get("action"):
            char_parts.append(_fix_first_person(_strip_dialogue(w["action"]), narrator))
        if w.get("emotion"):
            char_parts.append(w["emotion"] + " expression")
        parts.append(", ".join(p for p in char_parts if p))

    # 3. Lighting, unless the caption already says it
    lighting = _clean_setting(extraction.get("lighting"))
    if lighting and not _is_similar(lighting, caption or ""):
        parts.append(lighting)

    # 4. Conditional bible location anchor
    where_val = (extraction.get("where") or "").strip()
    if where_val and where_val.lower() != "unknown":
        loc = lookup_loc(bible, where_val)
        mentioned = (caption or "").lower()
        aliases = [where_val.lower()]
        if loc:
            aliases += [a.lower() for a in loc.get("aliases", [loc["name"]])]
        if not any(a in mentioned for a in aliases):
            if loc and loc.get("visual"):
                parts.append(_trim_visual(loc["visual"], 12))
            else:
                parts.append(where_val)

    # 5. Camera direction
    camera = extraction.get("camera", "")
    if camera:
        cam_phrase = {
            "wide": "wide shot",
            "medium_wide": "medium wide shot",
            "medium": "medium shot",
            "medium_close": "medium close-up",
            "close": "close-up",
            "extreme_close": "extreme close-up",
        }.get(camera, camera + " shot")
        parts.append(cam_phrase)

    prompt = ", ".join(parts)

    # Truncate to word budget
    words = prompt.split()
    if len(words) > PROMPT_WORD_BUDGET:
        words = words[:PROMPT_WORD_BUDGET]
        prompt = " ".join(words)
    return prompt


def _is_similar(a, b, threshold=0.5):
    """Quick-and-dirty similarity check. Returns True if `a` and `b`
    share >= threshold of their words (case-insensitive)."""
    aw = set(a.lower().split())
    bw = set(b.lower().split())
    if not aw or not bw:
        return False
    intersection = aw & bw
    smaller = min(len(aw), len(bw))
    return len(intersection) / smaller >= threshold


def _clean_setting(v):
    """Clean a string setting field, dropping 'unknown' / 'n/a' / empty."""
    v = (v or "").strip()
    return "" if v.lower() in ("unknown", "n/a", "none", "empty", "null") else v


# Backwards-compat alias — the renderer code still calls compose_sdxl_prompt
# in some places; the new function is the source of truth.
def compose_sdxl_prompt(extraction, bible, passage_text=None):
    """Alias for compose_flux_prompt — same composer works for both."""
    return compose_flux_prompt(extraction, bible, passage_text=passage_text)

# ── v7 frame prompt (fiction, inside a locked scene) ─────────────────────

def build_frame_user_message(passage, bible, scene, chapter_summary, recent):
    """User message for the per-frame extraction call. The locked scene
    header leads; the LLM only has to pick the action beat."""
    parts = []

    cast_lines = []
    for name in scene.get("cast", []):
        char = lookup_char(bible, name)
        vis = _trim_visual(char.get("visual", ""), 10) if char else ""
        cast_lines.append(f"    {name}" + (f" — {vis}" if vis else ""))
    parts.append("SCENE (LOCKED — where/lighting/cast are appended to the prompt "
                 "automatically, do not re-describe them):\n"
                 f"  WHERE: {scene.get('where', 'unknown')}\n"
                 f"  TIME: {scene.get('time', '')} | LIGHTING: {scene.get('lighting', '')}"
                 f" | MOOD: {scene.get('mood', DEFAULT_MOOD)}\n"
                 "  CAST:\n" + ("\n".join(cast_lines) if cast_lines else "    (none listed)") +
                 (f"\n  SYNOPSIS: {scene['synopsis']}" if scene.get("synopsis") else ""))

    if chapter_summary:
        parts.append("CHAPTER CONTEXT:\n" + chapter_summary)

    narrator = (bible["bible"].get("narrator") if bible else None)
    if narrator:
        parts.append(f"NARRATOR: the passage is first-person; \"I\" is {narrator}. "
                     f"Always call them {narrator}, never \"I\".")

    if recent:
        lines = []
        for s in recent:
            who_names = ", ".join(w["name"] for w in s.get("who", [])) or "—"
            km = (s.get("key_moment") or "").strip()
            lines.append(f"  [{s.get('scene_type', '?')}] ({who_names}) {km}")
        parts.append("PREVIOUS FRAMES OF THIS SCENE (continuity, do not repeat):\n"
                     + "\n".join(lines))

    parts.append("Passage:\n" + passage)
    return "\n\n".join(parts)

def compose_frame_prompt(extraction, scene, bible, frame_in_scene):
    """Deterministic FLUX prompt composition — v7.

    Like the v6 composer, but the setting anchors come from the LOCKED
    scene header instead of the per-frame extraction, so they are literally
    identical for every frame of a scene:
    1. Caption — the LLM's action beat (scrubbed like v6).
    2. Character identity anchors — bible visuals for up to 2 on-screen cast.
    3. Scene lighting + time (verbatim from the scene header).
    4. Scene location anchor (bible visual, verbatim from the scene header).
    5. Camera — frame 0 of a scene is the ESTABLISHING frame the renderer
       chains img2img from, so tight shots are widened to medium_wide there.
    """
    b = bible["bible"] if bible and "bible" in bible else bible
    narrator = (b or {}).get("narrator")

    parts = []

    caption = _fix_first_person(_strip_dialogue(_clean_setting(extraction.get("caption"))), narrator)
    if caption:
        parts.append(caption.rstrip("."))
    else:
        for f in ("foreground", "background"):
            v = _fix_first_person(_strip_dialogue(_clean_setting(extraction.get(f))), narrator)
            if v:
                parts.append(v)
        km = _fix_first_person(_strip_dialogue(_clean_setting(extraction.get("key_moment"))), narrator)
        if km:
            parts.append(km.rstrip("."))

    # Identity anchors: up to 2 BIBLE-matched characters. Filter before
    # capping — a non-bible walk-on (e.g. "Victory") must not burn an anchor
    # slot and push a bible character (whose look FLUX can't know) off the
    # prompt; that's how Donut ended up rendered as a dog.
    anchored = []
    for w in extraction.get("who", []):
        if len(anchored) >= 2:
            break
        char = lookup_char(bible, w.get("name", ""))
        if not char or char["name"] in anchored:
            continue
        visual = _trim_visual(char.get("visual", ""))
        if visual and _is_similar(visual, caption or "", 0.45):
            visual = ""
        char_parts = [char["name"]]
        if visual:
            char_parts.append(visual)
        if w.get("action"):
            char_parts.append(_fix_first_person(_strip_dialogue(w["action"]), narrator))
        if w.get("emotion"):
            char_parts.append(w["emotion"] + " expression")
        parts.append(", ".join(p for p in char_parts if p))
        anchored.append(char["name"])
    # Free slot left? Anchor scene-cast members the caption puts on screen
    # but the LLM left out of who[] — they'd otherwise render as strangers.
    if len(anchored) < 2:
        cap_lower = (caption or "").lower()
        for name in scene.get("cast", []):
            if len(anchored) >= 2:
                break
            char = lookup_char(bible, name)
            if not char or char["name"] in anchored:
                continue
            if char["name"].lower() not in cap_lower:
                continue
            visual = _trim_visual(char.get("visual", ""))
            if visual and not _is_similar(visual, caption or "", 0.45):
                parts.append(f"{char['name']}, {visual}")
                anchored.append(char["name"])

    # Scene lighting + time, stamped verbatim from the scene header
    lighting = _clean_setting(scene.get("lighting"))
    t = _clean_setting(scene.get("time"))
    if t and t.lower() not in (lighting or "").lower() and t.lower() not in (caption or "").lower():
        lighting = f"{lighting}, {t}" if lighting else t
    if lighting and not _is_similar(lighting, caption or ""):
        parts.append(lighting)

    # Scene location anchor, stamped verbatim from the scene header. The
    # bible visual is used only when Pass A verified the location claim
    # (where_bible); otherwise the scene's own `setting` description anchors
    # the environment — granite4 force-fits bible names onto scenes that are
    # somewhere else entirely.
    where_val = _clean_setting(scene.get("where"))
    setting = _clean_setting(scene.get("setting"))
    if where_val or setting:
        loc = lookup_loc(bible, where_val) if scene.get("where_bible") else None
        mentioned = (caption or "").lower()
        aliases = [where_val.lower()] if where_val else []
        if loc:
            aliases += [a.lower() for a in loc.get("aliases", [loc["name"]])]
        if loc and loc.get("visual"):
            if not any(a in mentioned for a in aliases):
                parts.append(_trim_visual(loc["visual"], 12))
        elif setting and not _is_similar(setting, caption or "", 0.45):
            parts.append(_trim_visual(setting, 14))
        elif where_val and not any(a in mentioned for a in aliases):
            parts.append(where_val)

    camera = extraction.get("camera", "")
    if frame_in_scene == 0 and camera in ("medium", "medium_close", "close", "extreme_close"):
        camera = "medium_wide"
    if camera:
        cam_phrase = {
            "wide": "wide shot",
            "medium_wide": "medium wide shot",
            "medium": "medium shot",
            "medium_close": "medium close-up",
            "close": "close-up",
            "extreme_close": "extreme close-up",
        }.get(camera, camera + " shot")
        parts.append(cam_phrase)

    prompt = ", ".join(parts)
    words = prompt.split()
    if len(words) > PROMPT_WORD_BUDGET:
        prompt = " ".join(words[:PROMPT_WORD_BUDGET])
    return prompt, camera

# ── Scene building ────────────────────────────────────────────────────────

def build_scenes(book_id):
    """Group every content chapter's segments into ~25s scenes."""
    book = api_get(f"/api/books/{book_id}")
    scenes = []
    for ch in book["chapters"]:
        title = ch.get("title", "") or ""
        if FRONTMATTER.match(title.strip()):
            continue
        try:
            data = api_get(f"/api/books/{book_id}/chapter/{ch['idx']}")
        except Exception:
            continue
        segs = data.get("segments", [])
        if sum(len(s.split()) for s in segs) < SCENE_MIN_WORDS:
            continue
        cur, words, start = [], 0, 0
        for i, s in enumerate(segs):
            if not cur:
                start = i
            cur.append(s)
            words += len(s.split())
            if words >= SCENE_MIN_WORDS and (words >= SCENE_TARGET_SEC * WORDS_PER_SEC
                                             or words >= SCENE_MAX_WORDS):
                scenes.append({"chapter_idx": ch["idx"], "chapter_title": title,
                               "seg_start": start, "seg_end": i, "words": words,
                               "est_sec": round(words / WORDS_PER_SEC, 1),
                               "text": " ".join(cur).strip()})
                cur, words = [], 0
        if cur and words >= SCENE_MIN_WORDS // 2:
            scenes.append({"chapter_idx": ch["idx"], "chapter_title": title,
                           "seg_start": start, "seg_end": len(segs) - 1, "words": words,
                           "est_sec": round(words / WORDS_PER_SEC, 1),
                           "text": " ".join(cur).strip()})
    return book, scenes

def build_chapter_segments(book, scenes):
    """Return {chapter_idx: [scenes_in_chapter]} for chapter-summarisation."""
    by_ch = {}
    for sc in scenes:
        by_ch.setdefault(sc["chapter_idx"], []).append(sc)
    return by_ch

def get_chapter_text_for_summary(book_id, chapter_idx):
    """Fetch a chapter's full text for the summary LLM call. Uses the
    /chapter endpoint and joins all segments. Falls back to None on error."""
    try:
        data = api_get(f"/api/books/{book_id}/chapter/{chapter_idx}")
    except Exception:
        return None
    segs = data.get("segments", [])
    text = " ".join(s.strip() for s in segs if s and s.strip())
    return text or None

# ── Chapter-summary precompute ───────────────────────────────────────────

def precompute_chapter_summaries(book_id, chapter_indices, model, book,
                                 force=False, max_chars=4000):
    """Generate a 2-3 sentence summary for each content chapter. Cached to
    data/panels/<bookId>.chapter_summaries.json. Idempotent — existing
    cached summaries are reused unless force=True.

    Truncates chapter text to max_chars before sending to the LLM — we want
    the ARC, not the full text. 4k chars is ~30-40 paragraphs, plenty for
    a 2-3 sentence summary. """
    cache_path = os.path.join(OUT_DIR, f"{book_id}.chapter_summaries.json")
    os.makedirs(OUT_DIR, exist_ok=True)

    summaries = {}
    if not force and os.path.exists(cache_path):
        try:
            summaries = json.load(open(cache_path))
        except Exception:
            summaries = {}

    # Drop empty entries — they're failed fetches from a prior run that we
    # want to retry. Also drop entries with the legacy "ch N: ..." prefix
    # that the old error logger produced.
    summaries = {k: v for k, v in summaries.items() if v and not v.startswith("ch ")}

    # Find which need computing
    todo = [c for c in chapter_indices if str(c) not in summaries]
    if not todo:
        print(f"chapter summaries: {len(summaries)} cached, nothing to do")
        return summaries

    # Chapter title lookup
    titles = {ch["idx"]: ch.get("title", f"Chapter {ch['idx']}")
              for ch in book.get("chapters", [])}

    print(f"chapter summaries: computing {len(todo)} (cached: {len(summaries)})")
    t0 = time.time()
    for i, cidx in enumerate(todo):
        text = get_chapter_text_for_summary(book_id, cidx)
        if not text:
            summaries[str(cidx)] = ""
            continue
        if len(text) > max_chars:
            text = text[:max_chars] + "..."
        user_msg = f"Chapter: {titles.get(cidx, f'Chapter {cidx}')}\n\n{text}"
        try:
            summary = parse_chapter_summary(llm_with_retry(model, CHAPTER_SUMMARY_SYS_PROMPT,
                                                            user_msg, max_tokens=180,
                                                            temperature=0.3))
            summaries[str(cidx)] = summary or ""
        except Exception as e:
            print(f"  ch {cidx}: summary error after retries: {e}; using empty")
            summaries[str(cidx)] = ""

        # Checkpoint every 5
        if (i + 1) % 5 == 0 or i == len(todo) - 1:
            json.dump(summaries, open(cache_path, "w"), indent=1)
            rate = (i + 1) / max(time.time() - t0, 1e-6)
            eta = (len(todo) - i - 1) / max(rate, 1e-6)
            print(f"  {i+1}/{len(todo)} summaries ({rate*60:.1f}/min, "
                  f"ETA {eta/60:.1f}m) — ch {cidx}: "
                  f"{(summaries[str(cidx)] or '')[:60]!r}")

    return summaries

# ── Main ──────────────────────────────────────────────────────────────────

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("book_id", type=int)
    ap.add_argument("--count", action="store_true")
    ap.add_argument("--max", type=int, default=0)
    ap.add_argument("--model", default="gemma4:e4b")
    ap.add_argument("--force", action="store_true",
                    help="Ignore resume cache; regenerate all prompts from scratch")
    ap.add_argument("--no-chapter-summaries", action="store_true",
                    help="Skip the chapter-summary precompute pass "
                         "(uses cached summaries if present, otherwise no "
                         "chapter context will be available to the LLM)")
    ap.add_argument("--priority-chapter", type=int, default=None,
                    help="Process this chapter idx FIRST, then later chapters, "
                         "then wrap around to earlier ones — panels become "
                         "available where the user is currently listening")
    ap.add_argument("--nonfiction", action="store_true",
                    help="Use the documentary-style extraction prompt (history/"
                         "essay/memoir); skips the screenplay pass — every "
                         "frame is its own scene")
    args = ap.parse_args()

    book, frames = build_scenes(args.book_id)
    total_sec = sum(f["est_sec"] for f in frames)
    print(f"book {args.book_id}: {book['title']}")
    print(f"frames: {len(frames)}  (~{total_sec/3600:.1f}h audio, ~{SCENE_TARGET_SEC}s/panel)")

    # Load bible
    bible = load_bible(args.book_id)
    if bible:
        chars = bible["bible"].get("characters", [])
        locs = bible["bible"].get("locations", [])
        print(f"bible loaded: {len(chars)} characters, {len(locs)} locations "
              f"({bible['bible'].get('author', 'unknown')})")
    else:
        print("no bible found — running without context enrichment")

    if args.count:
        return

    os.makedirs(OUT_DIR, exist_ok=True)
    out_path = os.path.join(OUT_DIR, f"{args.book_id}.json")

    # Chapter processing order: --priority-chapter rotates the order so the
    # chapter the user is listening to is segmented + captioned first.
    chapter_indices = sorted({fr["chapter_idx"] for fr in frames})
    if args.priority_chapter is not None:
        order = ([c for c in chapter_indices if c >= args.priority_chapter] +
                 [c for c in chapter_indices if c < args.priority_chapter])
        print(f"priority: processing starts at chapter idx {order[0]}"
              f" ({args.priority_chapter} requested), wraps to earlier chapters last")
    else:
        order = chapter_indices

    # Resume: keep already-computed frames (match by chapter+seg range).
    # Old plans (< v7) are discarded — the scene structure is new.
    done = {}
    if not args.force and os.path.exists(out_path):
        try:
            prev = json.load(open(out_path))
            prev_version = prev.get("plan_version", 1)
            if prev_version >= PLAN_VERSION:
                for p in prev.get("panels", []):
                    # Fallback panels from a failed LLM call are junk — don't
                    # treat them as done; retry their extraction this run.
                    if p.get("extraction_failed"):
                        continue
                    done[(p["chapter_idx"], p["seg_start"], p["seg_end"])] = p
                print(f"resuming: {len(done)} panels already computed (v{prev_version})")
            else:
                print(f"existing plan is v{prev_version} < v{PLAN_VERSION} — "
                      f"regenerating all prompts under the screenplay format")
        except Exception:
            pass

    # Chapter summaries (used by BOTH passes)
    if args.no_chapter_summaries:
        summaries = {}
        print("chapter summaries: SKIPPED (--no-chapter-summaries)")
    else:
        summaries = precompute_chapter_summaries(
            args.book_id, chapter_indices, args.model, book,
            force=args.force)

    # Pass A cache — screenplay segmentation (fiction only). Chapters are
    # segmented lazily INSIDE the main loop (right before their frames are
    # captioned) so --priority-chapter delivers early panels instead of
    # waiting for the whole book to be segmented first.
    screenplay = None
    scene_by_frame = {}
    sp_path = None
    if not args.nonfiction:
        screenplay, sp_path = load_screenplay(args.book_id, len(frames),
                                              force=args.force)
        for s in screenplay["scenes"]:
            for fi in range(s["frame_start"], s["frame_end"] + 1):
                scene_by_frame[fi] = s

    frames_by_ch = {}
    for gi, fr in enumerate(frames):
        frames_by_ch.setdefault(fr["chapter_idx"], []).append((gi, fr))

    sys_prompt = EXTRACTION_SYS_PROMPT_NONFICTION if args.nonfiction else FRAME_SYS_PROMPT

    # Panels keyed by global frame idx; saved sorted so partially-computed
    # plans stay position-ordered even with a rotated chapter order.
    panels_by_idx = {}

    def save_plan():
        plan = {"book_id": args.book_id, "title": book["title"],
                "model": args.model, "scene_target_sec": SCENE_TARGET_SEC,
                "plan_version": PLAN_VERSION, "generated_at": time.time(),
                "scenes": screenplay["scenes"] if screenplay else [],
                "panels": [panels_by_idx[k] for k in sorted(panels_by_idx)]}
        json.dump(plan, open(out_path, "w"), indent=1)

    t0, n = time.time(), 0
    limit = args.max or len(frames)
    consecutive_failures = 0
    stop = False

    for ch in order:
        if stop:
            break
        # Pass A for this chapter, if not yet segmented
        if not args.nonfiction and ch in frames_by_ch and \
                ch not in screenplay["done_chapters"]:
            new_scenes = screenplay_chapter(screenplay, sp_path, ch,
                                            frames_by_ch[ch], bible,
                                            summaries.get(str(ch), ""), args.model)
            for s in new_scenes:
                for fi in range(s["frame_start"], s["frame_end"] + 1):
                    scene_by_frame[fi] = s
        # Rolling window of recent frames — reset per scene (fiction) or
        # per chapter (nonfiction)
        recent = []
        current_scene_id = None
        for gi, fr in frames_by_ch.get(ch, []):
            key = (fr["chapter_idx"], fr["seg_start"], fr["seg_end"])
            if not args.nonfiction:
                sc = scene_by_frame.get(gi)
                if sc is None:
                    # Should not happen (Pass A covers every frame) — degrade
                    # to a single-frame scene rather than crash.
                    sc = {"id": -1, "chapter_idx": ch, "frame_start": gi,
                          "frame_end": gi, "where": "unknown", "time": "",
                          "lighting": "", "cast": [], "mood": DEFAULT_MOOD,
                          "synopsis": ""}
                if sc["id"] != current_scene_id:
                    recent = []
                    current_scene_id = sc["id"]
            else:
                sc = None

            if key in done:
                cached = done[key]
                panels_by_idx[gi] = cached
                if cached.get("scene_type"):
                    recent.append({k: cached.get(k) for k in
                                   ("scene_type", "mood", "key_moment", "prompt", "who")})
                    recent = recent[-RECENT_SCENES_WINDOW:]
                continue
            if n >= limit:
                stop = True
                break

            ch_summary = summaries.get(str(ch), "")
            if args.nonfiction:
                hint_chars, hint_locs = detect_hint_entities(fr["text"], bible)
                user_msg = build_extraction_user_message(
                    fr["text"], bible, hint_chars, hint_locs, ch_summary, recent)
            else:
                hint_locs = []
                user_msg = build_frame_user_message(
                    fr["text"], bible, sc, ch_summary, recent)

            # LLM call (structured extraction). Retries transient llama-swap
            # errors; a frame that still fails is MARKED failed (retried next
            # run), and a run of consecutive failures aborts loudly — the LLM
            # backend is down and continuing would fill the plan with junk.
            print(f"  [{gi}] calling LLM...", flush=True)
            extraction_failed = False
            try:
                raw = llm_with_retry(args.model, sys_prompt, user_msg,
                                     max_tokens=500, temperature=0.35)
                extraction = parse_extraction(raw)
                consecutive_failures = 0
            except Exception as e:
                print(f"  [{gi}] LLM error after retries: {e}; marking panel failed")
                extraction_failed = True
                consecutive_failures += 1
                extraction = {
                    "scene_type": "transition", "key_moment": "", "who": [],
                    "where": hint_locs[0] if hint_locs else "unknown",
                    "when": "", "lighting": "", "camera": "medium",
                    "foreground": "", "background": "", "mood": DEFAULT_MOOD,
                    "caption": "",
                }

            # Compose the FLUX prompt deterministically
            if args.nonfiction:
                prompt = compose_flux_prompt(extraction, bible, passage_text=fr["text"])
                camera = extraction["camera"]
                mood = extraction["mood"]
                where, when, lighting = (extraction["where"], extraction["when"],
                                         extraction["lighting"])
                scene_id, scene_frame, scene_first = gi, 0, gi
            else:
                scene_frame = gi - sc["frame_start"]
                prompt, camera = compose_frame_prompt(extraction, sc, bible, scene_frame)
                mood = sc["mood"] if sc.get("mood") in STYLE_BY_MOOD else DEFAULT_MOOD
                where, when, lighting = (sc.get("where", ""), sc.get("time", ""),
                                         sc.get("lighting", ""))
                scene_id, scene_first = sc["id"], sc["frame_start"]
            # Last-ditch fallback if composer returned nothing useful
            if not prompt.strip():
                prompt = re.sub(r"\s+", " ", fr["text"])[:300]

            # Build panel record — v2 fields kept for renderer compat,
            # v7 scene linkage fields drive per-scene seeds + img2img chaining
            panel = {
                "idx": gi, "chapter_idx": fr["chapter_idx"],
                "chapter_title": fr["chapter_title"], "seg_start": fr["seg_start"],
                "seg_end": fr["seg_end"], "words": fr["words"], "est_sec": fr["est_sec"],
                "mood": mood, "prompt": prompt,
                "scene_id": scene_id, "scene_frame": scene_frame,
                "scene_first_idx": scene_first,
                "caption": extraction.get("caption", ""),
                "scene_type": extraction["scene_type"],
                "key_moment": extraction["key_moment"],
                "who": extraction["who"],
                "where": where,
                "when": when,
                "lighting": lighting,
                "camera": camera,
                "foreground": extraction["foreground"],
                "background": extraction["background"],
            }

            # Cast for renderer (lookup against bible)
            cast = []
            for w in extraction["who"]:
                char = lookup_char(bible, w["name"])
                if char: cast.append({"name": char["name"], "visual": char["visual"]})
            if cast:
                panel["cast"] = cast
            if extraction_failed:
                panel["extraction_failed"] = True

            panels_by_idx[gi] = panel

            if consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                save_plan()
                sys.exit(f"ABORT: {consecutive_failures} consecutive LLM failures — "
                         f"the LLM backend looks down (check llama-swap / the gemma4:e4b "
                         f"VRAM on GPU1). Progress checkpointed to {out_path}; "
                         f"failed panels are marked and will be retried on re-run.")

            # Update rolling window — include full who[] with action/emotion/position
            recent.append({k: extraction.get(k) for k in
                           ("scene_type", "mood", "key_moment", "prompt", "who")})
            if recent and recent[-1].get("who"):
                for w in recent[-1]["who"]:
                    if isinstance(w, dict):
                        w.setdefault("action", "")
                        w.setdefault("emotion", "")
                        w.setdefault("position", "")
            recent = recent[-RECENT_SCENES_WINDOW:]

            n += 1
            if n % 10 == 0:
                rate = n / max(time.time() - t0, 1e-6)
                eta = (min(limit, len(frames)) - n) / max(rate, 1e-6)
                save_plan()
                cast_info = f" who={[c['name'] for c in extraction['who']]}" if extraction["who"] else ""
                print(f"  {n}/{min(limit,len(frames))} panels  "
                      f"({rate*60:.0f}/min, ETA {eta/60:.0f}m)  "
                      f"last: [sc{scene_id}.f{scene_frame}/{mood}]{cast_info} "
                      f"{prompt[:70]}")

    save_plan()
    print(f"DONE: {len(panels_by_idx)} panels"
          + (f" across {len(screenplay['scenes'])} scenes" if screenplay else "")
          + f" -> {out_path}  in {(time.time()-t0)/60:.1f}m")

if __name__ == "__main__":
    main()
