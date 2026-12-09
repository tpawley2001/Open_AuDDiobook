#!/usr/bin/env python3
"""Regenerate chapter 40 panel prompts for DCC book 1 (9075) with deep scene context.

The existing prompts are too generic ("The Dungeon interior, dimly lit...") and
don't capture the specific, wild content of each scene. This script sends the
full scene text + bible context to the LLM and gets back much more specific,
scene-accurate prompts, then patches the plan JSON.
"""

import json, os, re, sys, time, urllib.request

LLAMASWAP = os.environ.get("LLAMASWAP_URL", "http://127.0.0.1:10099/v1/chat/completions")
API = os.environ.get("AUDIOBOOKS_API", "http://127.0.0.1:3002")
BOOK_ID = 9074
CHAPTER = 9  # start from this chapter (first content chapter)
CHAPTER_END = 999  # end at this chapter (999 = end of book)

PANELS_DIR = os.environ.get("PANELS_DIR", os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "panels"))
PLAN_PATH = os.path.join(PANELS_DIR, f"{BOOK_ID}.json")
BIBLE_PATH = os.path.join(PANELS_DIR, f"{BOOK_ID}.bible.json")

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

SYS_PROMPT = (
    "You are an art director adapting a novel into a comic book. Given one passage, "
    "produce a single comic-panel illustration prompt. Respond with ONLY a compact JSON "
    'object: {"mood": M, "prompt": P} where M is exactly one of '
    "[grim, tense, action, eerie, comedic, tender, wondrous] describing the passage's tone, "
    "and P is a comma-separated list of concrete VISUAL descriptors for the panel: setting, "
    "each character's appearance/clothing/expression/pose, the key action, important props, "
    "camera angle, lighting.\n\n"
    "CRITICAL RULES:\n"
    "- If CAST descriptions are provided below, use those EXACT visual descriptions "
    "verbatim for any listed character. Do NOT invent or change their appearance.\n"
    "- Maintain continuity with the CONTEXT block: keep the same location unless the "
    "passage explicitly changes it, and keep characters visually consistent with PREV.\n"
    "- No written words or speech bubbles in the image.\n"
    "- No prose, no explanation outside the JSON.\n"
    "- BE SPECIFIC: include the exact props, actions, and scene details from the passage. "
    "Don't just say 'a fight scene' - describe the tentacles, the blender bike, the dead fairy corpse, etc."
)

def load_bible():
    with open(BIBLE_PATH) as f:
        return json.load(f)

def llm(user_message):
    body = {"model": "gemma4:e4b", "chat_template_kwargs": {"enable_thinking": False}, "temperature": 0.6, "max_tokens": 350,
            "messages": [{"role": "system", "content": SYS_PROMPT},
                         {"role": "user", "content": user_message}]}
    r = urllib.request.Request(LLAMASWAP, data=json.dumps(body).encode(),
                               headers={"Content-Type": "application/json"})
    d = json.load(urllib.request.urlopen(r, timeout=180))
    return d["choices"][0]["message"]["content"].strip()

def parse_llm(text):
    m = re.search(r"\{.*\}", text, re.S)
    if m:
        raw = m.group(0)
        for mood_key in STYLE_BY_MOOD:
            raw = re.sub(rf'"mood"\s*:\s*{mood_key}\b', f'"mood": "{mood_key}"', raw)
        try:
            o = json.loads(raw)
            mood = str(o.get("mood", "")).lower().strip()
            prompt = str(o.get("prompt", "")).strip()
            if prompt:
                if mood not in STYLE_BY_MOOD:
                    mood = DEFAULT_MOOD
                return mood, prompt
        except Exception:
            pass
        pm = re.search(r'"prompt"\s*:\s*"((?:[^"\\]|\\.)*)"', raw, re.S)
        if pm:
            prompt = pm.group(1).strip()
        else:
            pm = re.search(r'"prompt"\s*:\s*(.+?)(?:\s*\}|$)', raw, re.S)
            if pm:
                prompt = pm.group(1).strip().rstrip(',')
        if pm:
            mm = re.search(r'"mood"\s*:\s*"?(\w+)"?', raw)
            mood = mm.group(1).lower().strip() if mm else DEFAULT_MOOD
            if mood not in STYLE_BY_MOOD:
                mood = DEFAULT_MOOD
            if prompt:
                return mood, prompt
    return DEFAULT_MOOD, re.sub(r"\s+", " ", text)[:400]

def build_user_message(passage, cast_entries, context):
    parts = []
    if cast_entries:
        cast_lines = []
        for c in cast_entries:
            cast_lines.append(f"  {c['name']}: {c['visual']}")
        parts.append("CAST (use these exact descriptions verbatim):\n" + "\n".join(cast_lines))
    if context:
        ctx_lines = []
        if context.get("where"):
            ctx_lines.append(f"WHERE: {context['where']}")
        if context.get("who"):
            ctx_lines.append(f"WHO: {', '.join(context['who'])}")
        if context.get("prev"):
            ctx_lines.append(f"PREV: {context['prev']}")
        if ctx_lines:
            parts.append("CONTEXT (maintain continuity):\n" + "\n".join(ctx_lines))
    parts.append("Passage:\n" + passage)
    return "\n\n".join(parts)

def main():
    # Load plan
    with open(PLAN_PATH) as f:
        plan = json.load(f)
    
    # Load bible
    bible_data = load_bible()
    bible_idx = {}
    for c in bible_data.get("characters", []):
        for alias in c.get("aliases", [c["name"]]):
            bible_idx[alias.lower()] = ("char", c)
    for l in bible_data.get("locations", []):
        for alias in l.get("aliases", [l["name"]]):
            bible_idx[alias.lower()] = ("loc", l)
    
    # Get all panels from chapter CHAPTER through CHAPTER_END
    ch_panels = [p for p in plan["panels"] if CHAPTER <= p["chapter_idx"] <= CHAPTER_END]
    print(f"Chapters {CHAPTER}-{CHAPTER_END}: {len(ch_panels)} panels to regenerate")
    print(f"  Range: panel idx {ch_panels[0]['idx']} - {ch_panels[-1]['idx']}")
    
    # Rolling context
    rolling = {"where": "The Over City", "who": ["Carl", "Princess Donut"], "prev": None}
    prev_entities = None
    current_chapter = None
    all_segs = []
    
    for i, panel in enumerate(ch_panels):
        idx = panel["idx"]
        seg_start = panel["seg_start"]
        seg_end = panel["seg_end"]
        panel_ch = panel["chapter_idx"]
        
        # Fetch chapter segments if we've moved to a new chapter
        if panel_ch != current_chapter:
            current_chapter = panel_ch
            ch_data = json.load(urllib.request.urlopen(f"{API}/api/books/{BOOK_ID}/chapter/{panel_ch}", timeout=60))
            all_segs = ch_data.get("segments", [])
            print(f"\n--- Chapter {panel_ch}: {ch_data.get('title', '?')} ---")
        
        # Build scene text from actual segments
        scene_segs = all_segs[seg_start:seg_end+1]
        scene_text = " ".join(scene_segs).strip()
        
        # Detect entities
        text_lower = scene_text.lower()
        present_chars = set()
        present_locs = set()
        for alias_lower, (etype, entry) in bible_idx.items():
            if alias_lower in text_lower:
                if etype == "char":
                    present_chars.add(entry["name"])
                else:
                    present_locs.add(entry["name"])
        
        # Pronoun carry-over
        has_pronouns = bool(re.search(r'\b(he|she|they|him|her|his|it|its)\b', text_lower))
        if has_pronouns and prev_entities:
            for pc in prev_entities.get("chars", []):
                if pc not in present_chars:
                    present_chars.add(pc)
        if not present_locs and prev_entities and prev_entities.get("locs"):
            present_locs = set(prev_entities["locs"])
        
        char_entries = [c for c in bible_data["characters"] if c["name"] in present_chars]
        loc_entries = [l for l in bible_data["locations"] if l["name"] in present_locs]
        
        where = loc_entries[0]["name"] if loc_entries else (rolling["where"] if rolling["where"] else None)
        who = [c["name"] for c in char_entries]
        
        if where:
            rolling["where"] = where
        if who:
            rolling["who"] = who
        
        context = {"where": rolling["where"], "who": rolling["who"], "prev": rolling["prev"]}
        user_msg = build_user_message(scene_text, char_entries, context)
        
        # Call LLM
        print(f"  [{i+1}/{len(ch_panels)}] Panel {idx} (seg {seg_start}-{seg_end})...", end=" ", flush=True)
        try:
            mood, prompt = parse_llm(llm(user_msg))
            print(f"mood={mood} ✓")
        except Exception as e:
            print(f"LLM error: {e}; using fallback")
            mood, prompt = DEFAULT_MOOD, re.sub(r"\s+", " ", scene_text)[:300]
        
        style = f"{STYLE_BY_MOOD[mood]}, {STYLE_ANCHOR}"
        
        # Update panel in plan
        panel["mood"] = mood
        panel["style"] = style
        panel["prompt"] = prompt
        if char_entries:
            panel["cast"] = [{"name": c["name"], "visual": c["visual"]} for c in char_entries]
        else:
            panel.pop("cast", None)
        
        # Update rolling
        rolling["prev"] = prompt[:120]
        prev_entities = {"chars": who or [], "locs": [rolling["where"]] if rolling["where"] else [],
                         "where": rolling["where"]}
        
        # Save checkpoint every 5
        if (i + 1) % 5 == 0:
            plan["generated_at"] = time.time()
            json.dump(plan, open(PLAN_PATH, "w"), indent=1)
            print(f"  -> checkpoint saved")
    
    # Final save
    plan["generated_at"] = time.time()
    json.dump(plan, open(PLAN_PATH, "w"), indent=1)
    print(f"\nDONE: {len(ch_panels)} panels regenerated for chapter {CHAPTER}")

if __name__ == "__main__":
    main()
