#!/usr/bin/env python3
"""Precompute the comic-panel plan for one book (P2 of the visual-audiobook feature).

For a book it: walks content chapters -> groups text segments into ~25s "scenes"
(by estimated spoken duration) -> for each scene asks a local LLM (OpenAI-compatible
chat completions API) to extract a STRUCTURED illustration intent (scene type, key
moment, who/where/lighting/camera, mood) -> deterministically composes the
final prompt from that extraction + the character/location bible. Writes
an incremental, RESUMABLE JSON plan to
  data/panels/<bookId>.json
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

Renderer (panels.ts) is unchanged — it still reads `prompt` and `cast`
fields, so the existing render path works without frontend changes.

Usage:
  python3 precompute_panels.py <bookId> [--count] [--max N] [--model M] [--force]
    --count   just segment + report scene count/runtime, no LLM calls
    --max N   stop after N scenes (smoke test)
    --force   ignore resume cache; regenerate all prompts from scratch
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

PLAN_VERSION = 5  # v5: scene-specific details first, passage text in prompt, richer character continuity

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

EXTRACTION_SYS_PROMPT = """\
You are an art director's assistant adapting a novel into a single cinematic illustration. \
Given a passage, character bible, chapter context, and recent scene \
summaries, extract structured information for how to illustrate this \
passage as a SINGLE photorealistic image.

Respond with ONLY a compact JSON object. No prose, no explanation, no \
markdown fences. The JSON must match this shape exactly:

{
  "scene_type": "<one of: establishing|dialogue|action|transition|climax|reflection|comedy>",
  "key_moment": "<ONE sentence — the single most narratively important visual in this passage>",
  "who": [
    {
      "name": "<bible character name>",
      "action": "<short verb phrase — what they are doing RIGHT NOW>",
      "emotion": "<one word: e.g. angry, terrified, tender, determined, haughty>",
      "position": "<one of: left|right|center|foreground|background>"
    }
  ],
  "where": "<bible location name, or 'unknown' if passage is location-agnostic>",
  "when": "<time of day or lighting context, e.g. 'night', 'dawn', 'torchlit', 'overcast midday'>",
  "lighting": "<short lighting description, e.g. 'torchlit orange, long shadows'>",
  "camera": "<one of: wide|medium_wide|medium|medium_close|close|extreme_close>",
  "foreground": "<concrete visual detail of what is in the foreground of THIS scene>",
  "background": "<concrete visual detail of what is in the background of THIS scene>",
  "mood": "<one of: grim|tense|action|eerie|comedic|tender|wondrous>"
}

RULES:
- Choose THE single most narratively important moment in the passage. If \
the passage has a fight, draw the punch — not the setup. If it has a \
reveal, draw the reaction — not the explanation. If it has dialogue, \
draw the line that carries the most emotion.
- WHO appears only if ON SCREEN in this exact moment AND is essential \
to the visual you would draw. Cap at 3 characters in who[].
- Use BIBLE character names verbatim — do not invent names.
- For `where`: ONLY use a bible location name if the passage explicitly \
names or strongly implies that location. If the passage is location-agnostic \
or names a place not in the bible, return "unknown".
- CRITICAL — `foreground` and `background` must be EXTRACTED DIRECTLY \
FROM THE PASSAGE TEXT. Do not invent generic descriptions. Read the \
passage carefully and pull out the specific objects, characters, actions, \
and environmental details mentioned. Examples of good extractions from \
actual passages:
  * "Carl pulls his slingshot, aims at the starry ceiling, and fires a rock that bounces off the illusion 25 feet up"
  * "Mordecai in a tuxedo with dusky gray skin, devil horns, long gray-black ponytail, barbed tail, and folded bat wings"
  * "Donut sits on Carl's shoulder while Mongo stands on her back like a vaudeville act"
  * "A golden hallway with a plush red carpet, a fireplace, and a dark sky ceiling painted with stars and a colorful nebula"
  * "Mongo the velociraptor attacks and scratches at a restroom door, screaming at the top of his lungs"
- `lighting` should describe the actual lighting conditions mentioned or \
implied in the passage (e.g. "warm firelight from a fireplace", "dark sky \
with stars and colorful nebula above", "torchlit orange, long shadows").
- `key_moment` is a complete sentence, 10-20 words, describing what we \
SEE — not what the character feels. E.g. "Carl crouches behind a \
crate as a goblin patrol passes" not "Carl is scared".
- Camera: 'wide' or 'medium_wide' for establishing shots and action; \
'close' or 'extreme_close' for emotional beats; 'medium' for dialogue.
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
    body = {"model": model, "temperature": temperature, "max_tokens": max_tokens,
            "messages": [{"role": "system", "content": sys_prompt},
                         {"role": "user", "content": user_message}]}
    r = urllib.request.Request(LLAMASWAP, data=json.dumps(body).encode(),
                               headers={"Content-Type": "application/json"})
    d = json.load(urllib.request.urlopen(r, timeout=180))
    return d["choices"][0]["message"]["content"].strip()

def llm_with_retry(model, sys_prompt, user_message, max_tokens=300, temperature=0.4,
                   max_retries=3, base_delay=2.0):
    """Same as llm() but retries on transient llama-swap errors (HTTP 500
    during model hot-load, evictions, etc.). Used by the chapter-summary
    phase where each failed request burns ~30s of model-load time and we
    don't want to give up on a chapter just because the LLM wasn't warm."""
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
    """Fix common granite4 JSON errors: unquoted enum values like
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

    for f in ("key_moment", "where", "when", "lighting", "foreground", "background"):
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

def compose_flux_prompt(extraction, bible, passage_text=None):
    """Deterministic FLUX prompt composition — v5.

    v5 flips the priority: scene-specific details from the LLM come FIRST,
    the bible location is a brief anchor. The actual passage text is included
    so FLUX gets the specific visual details from the narration.

    Prompt structure (in order):
    1. Scene-specific setting (15-25 words): foreground + background + lighting
       from the LLM's extraction. These are the actual visual details of THIS
       scene, not the generic bible location.
    2. Bible location anchor (5-10 words): brief location name + first clause
       of visual, just enough to ground the scene in the right place.
    3. Characters (10-15 words each, capped at 2): bible visual + scene action
       + emotion. The action/emotion are scene-specific, not generic.
    4. Passage excerpt (20-40 words): key visual details from the actual
       narration text — objects, actions, dialogue snippets that FLUX can
       render but the structured extraction loses.
    5. Key moment (10-20 words): the LLM's chosen single visual hook.
    6. Camera direction: shot type.
    """
    parts = []

    # 1. Scene-specific setting — foreground + background + lighting from LLM
    # These are the actual visual details of THIS scene, not the generic bible.
    fg = _clean_setting(extraction.get("foreground"))
    bg = _clean_setting(extraction.get("background"))
    lighting = _clean_setting(extraction.get("lighting"))
    where_val = extraction.get("where", "unknown")

    # Build a scene-specific setting block
    setting_parts = []
    if fg:
        setting_parts.append(fg)
    if bg:
        setting_parts.append(bg)
    if lighting:
        setting_parts.append(lighting)
    if setting_parts:
        parts.append(", ".join(setting_parts))

    # 2. Bible location anchor — brief, just enough to ground the scene
    if where_val and where_val.lower() != "unknown":
        loc = lookup_loc(bible, where_val)
        if loc and loc.get("visual"):
            first_clause = loc["visual"].split(",")[0].strip()
            parts.append(first_clause)
        else:
            parts.append(where_val)

    # 3. Characters — bible visual + scene-specific action/emotion
    for w in extraction.get("who", [])[:2]:
        char = lookup_char(bible, w.get("name", ""))
        if not char:
            continue
        # First clause of bible visual for form identity
        clauses = [c.strip() for c in char["visual"].split(",") if c.strip()]
        visual = clauses[0] if clauses else ""
        # Build a natural-language character sentence with scene-specific action
        char_parts = [w.get("name", "A character")]
        if visual:
            char_parts.append(visual)
        if w.get("action"):
            char_parts.append(w["action"])
        if w.get("emotion"):
            char_parts.append("expression: " + w["emotion"])
        parts.append(", ".join(char_parts))

    # 4. Passage excerpt — key visual details from the actual narration text
    # that FLUX can render but the structured extraction loses. Extract
    # sentences with concrete visual details (objects, actions, dialogue).
    if passage_text:
        # Filter to sentences with visual content (skip pure dialogue/thoughts)
        visual_excerpt = []
        for sent in passage_text.replace("? ", ". ").replace("! ", ". ").split(". "):
            sent = sent.strip()
            if not sent:
                continue
            # Keep sentences that mention objects, actions, or sensory details
            visual_keywords = ["look", "see", "appear", "stand", "sit", "walk", "hold",
                              "wear", "carry", "light", "dark", "color", "room", "door",
                              "window", "floor", "wall", "street", "building", "table",
                              "chair", "bed", "bag", "box", "weapon", "armor", "blood",
                              "fire", "smoke", "stone", "wood", "gold", "silver", "red",
                              "blue", "green", "black", "white", "gray", "huge", "tiny",
                              "large", "small", "long", "short", "tall", "wide", "deep",
                              "pull", "fire", "throw", "hit", "crouch", "run", "jump",
                              "sit", "stand", "hold", "carry", "wear", "dress", "paint",
                              "cover", "fill", "rise", "fall", "bounce", "crack", "break",
                              "open", "close", "enter", "exit", "step", "move", "turn",
                              "point", "aim", "shoot", "grab", "lift", "drop", "push"]
            if any(kw in sent.lower() for kw in visual_keywords):
                visual_excerpt.append(sent)
            if len(" ".join(visual_excerpt).split()) >= 50:
                break
        if visual_excerpt:
            excerpt = ". ".join(visual_excerpt[:4])
            # Truncate to 60 words
            excerpt_words = excerpt.split()
            if len(excerpt_words) > 60:
                excerpt = " ".join(excerpt_words[:60]) + "..."
            parts.append(excerpt)

    # 5. Key moment — the LLM's chosen visual hook
    km = _clean_setting(extraction.get("key_moment"))
    if km:
        parts.append(km.rstrip("."))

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

    # Join with commas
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
    ap.add_argument("--model", default="granite4:latest")
    ap.add_argument("--force", action="store_true",
                    help="Ignore resume cache; regenerate all prompts from scratch")
    ap.add_argument("--no-chapter-summaries", action="store_true",
                    help="Skip the chapter-summary precompute pass "
                         "(uses cached summaries if present, otherwise no "
                         "chapter context will be available to the LLM)")
    ap.add_argument("--from-chapter", type=int, default=None,
                    help="Only process scenes from this chapter index onward "
                         "(useful for partial regeneration after bible changes)")
    args = ap.parse_args()

    book, scenes = build_scenes(args.book_id)
    total_sec = sum(s["est_sec"] for s in scenes)
    print(f"book {args.book_id}: {book['title']}")
    print(f"scenes: {len(scenes)}  (~{total_sec/3600:.1f}h audio, ~{SCENE_TARGET_SEC}s/panel)")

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

    # Resume: keep already-computed scenes (match by chapter+seg range)
    # Skip resume if --force or if existing plan is v1/v2 (stale isolated prompts)
    done = {}
    if not args.force and os.path.exists(out_path):
        try:
            prev = json.load(open(out_path))
            prev_version = prev.get("plan_version", 1)
            if prev_version >= PLAN_VERSION:
                for p in prev.get("panels", []):
                    # If --from-chapter is set, only resume panels before the cutoff
                    if args.from_chapter is not None and p["chapter_idx"] >= args.from_chapter:
                        continue
                    done[(p["chapter_idx"], p["seg_start"], p["seg_end"])] = p
                print(f"resuming: {len(done)} panels already computed (v{prev_version})"
                      + (f", regenerating from chapter {args.from_chapter}" if args.from_chapter else ""))
            else:
                print(f"existing plan is v{prev_version} < v{PLAN_VERSION} — "
                      f"regenerating all prompts for structured-extraction")
        except Exception:
            pass

    # Chapter summaries (skip for the resume-loaded subset)
    chapter_indices = sorted({sc["chapter_idx"] for sc in scenes})
    if args.no_chapter_summaries:
        summaries = {}
        print("chapter summaries: SKIPPED (--no-chapter-summaries)")
    else:
        summaries = precompute_chapter_summaries(
            args.book_id, chapter_indices, args.model, book,
            force=args.force)

    # Group scenes by chapter for indexing
    by_ch = build_chapter_segments(book, scenes)

    # Rolling recent-scenes window (just the structured extraction fields,
    # not the full panel record). Reset on chapter change.
    recent = []
    current_chapter = None

    panels, t0, n = [], time.time(), 0
    limit = args.max or len(scenes)
    for idx, sc in enumerate(scenes):
        # --from-chapter: skip scenes before the cutoff, keep old panels
        if args.from_chapter is not None and sc["chapter_idx"] < args.from_chapter:
            key = (sc["chapter_idx"], sc["seg_start"], sc["seg_end"])
            if key in done:
                panels.append(done[key])
            continue
        key = (sc["chapter_idx"], sc["seg_start"], sc["seg_end"])
        if key in done:
            panels.append(done[key])
            # Rebuild recent window from cached extraction if available
            cached = done[key]
            if cached.get("scene_type"):
                if cached["chapter_idx"] != current_chapter:
                    recent = []; current_chapter = cached["chapter_idx"]
                recent.append({k: cached.get(k) for k in
                               ("scene_type", "mood", "key_moment", "prompt", "who")})
                recent = recent[-RECENT_SCENES_WINDOW:]
            continue
        if n >= limit:
            break

        # Reset window at chapter boundaries
        if sc["chapter_idx"] != current_chapter:
            recent = []
            current_chapter = sc["chapter_idx"]

        # Hint the LLM about which cast are mentioned
        hint_chars, hint_locs = detect_hint_entities(sc["text"], bible)

        # Build user message
        ch_summary = summaries.get(str(sc["chapter_idx"]), "")
        user_msg = build_extraction_user_message(
            sc["text"], bible, hint_chars, hint_locs, ch_summary, recent)

        # LLM call (structured extraction)
        try:
            raw = llm(args.model, EXTRACTION_SYS_PROMPT, user_msg,
                      max_tokens=350, temperature=0.5)
            extraction = parse_extraction(raw)
        except Exception as e:
            print(f"  [{idx}] LLM error: {e}; using fallback extraction")
            extraction = {
                "scene_type": "transition", "key_moment": "", "who": [],
                "where": hint_locs[0] if hint_locs else "unknown",
                "when": "", "lighting": "", "camera": "medium",
                "foreground": "", "background": "", "mood": DEFAULT_MOOD,
            }

        # Compose SDXL prompt deterministically — include passage text for scene accuracy
        prompt = compose_sdxl_prompt(extraction, bible, passage_text=sc["text"])
        # Last-ditch fallback if composer returned nothing useful
        if not prompt.strip():
            prompt = re.sub(r"\s+", " ", sc["text"])[:300]

        mood = extraction["mood"]

        # Build panel record — keep v2 fields for renderer compat
        panel = {
            "idx": idx, "chapter_idx": sc["chapter_idx"],
            "chapter_title": sc["chapter_title"], "seg_start": sc["seg_start"],
            "seg_end": sc["seg_end"], "words": sc["words"], "est_sec": sc["est_sec"],
            "mood": mood, "prompt": prompt,
            # v3 structured fields
            "scene_type": extraction["scene_type"],
            "key_moment": extraction["key_moment"],
            "who": extraction["who"],
            "where": extraction["where"],
            "when": extraction["when"],
            "lighting": extraction["lighting"],
            "camera": extraction["camera"],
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

        panels.append(panel)

        # Update rolling window — include full who[] with action/emotion/position
        recent.append({k: extraction.get(k) for k in
                       ("scene_type", "mood", "key_moment", "prompt", "who")})
        # Ensure who entries carry action/emotion/position for continuity
        if recent and recent[-1].get("who"):
            for w in recent[-1]["who"]:
                if isinstance(w, dict):
                    w.setdefault("action", "")
                    w.setdefault("emotion", "")
                    w.setdefault("position", "")
        recent = recent[-RECENT_SCENES_WINDOW:]

        n += 1
        if n % 10 == 0 or idx == len(scenes) - 1:
            rate = n / max(time.time() - t0, 1e-6)
            eta = (min(limit, len(scenes)) - n) / max(rate, 1e-6)
            plan = {"book_id": args.book_id, "title": book["title"],
                    "model": args.model, "scene_target_sec": SCENE_TARGET_SEC,
                    "plan_version": PLAN_VERSION, "generated_at": time.time(),
                    "panels": [p for p in panels if p]}
            json.dump(plan, open(out_path, "w"), indent=1)
            cast_info = f" who={[c['name'] for c in extraction['who']]}" if extraction["who"] else ""
            print(f"  {n}/{min(limit,len(scenes))} panels  "
                  f"({rate*60:.0f}/min, ETA {eta/60:.0f}m)  "
                  f"last: [{extraction['scene_type']}/{mood}]{cast_info} "
                  f"{prompt[:70]}")

    plan = {"book_id": args.book_id, "title": book["title"], "model": args.model,
            "scene_target_sec": SCENE_TARGET_SEC, "plan_version": PLAN_VERSION,
            "generated_at": time.time(),
            "panels": [p for p in panels if p]}
    json.dump(plan, open(out_path, "w"), indent=1)
    print(f"DONE: {sum(1 for p in panels if p)} panels -> {out_path}  "
          f"in {(time.time()-t0)/60:.1f}m")

if __name__ == "__main__":
    main()
