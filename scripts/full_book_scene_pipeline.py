#!/usr/bin/env python3
"""Full-book scene understanding + prompt regeneration for DCC Book 1 (9075).

Reads every chapter's full text, builds a narrative understanding of each scene
with full-book context (what happened before, character arcs, setting changes),
then regenerates panel prompts with that deep context.

Strategy:
1. Fetch ALL chapters and their segments
2. Build a chapter-by-chapter summary of the narrative
3. For each scene, provide: the full chapter context, what happened in previous
   scenes, character states, and the specific passage
4. Generate SDXL-optimized prompts (short, visual-description-first, no names)
"""

import json, os, re, sys, time, urllib.request

LLAMASWAP = os.environ.get("LLAMASWAP_URL", "http://127.0.0.1:10099/v1/chat/completions")
API = os.environ.get("AUDIOBOOKS_API", "http://127.0.0.1:3002")
BOOK_ID = 9074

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

# SDXL-optimized system prompt: short, visual, no names
SYS_PROMPT = (
    "You are an art director adapting a novel into a comic book. Given one passage, "
    "produce a single comic-panel illustration prompt. Respond with ONLY a compact JSON "
    'object: {"mood": M, "prompt": P} where M is exactly one of '
    "[grim, tense, action, eerie, comedic, tender, wondrous] describing the passage's tone, "
    "and P is a SHORT comma-separated list of concrete VISUAL descriptors for the panel.\n\n"
    "RULES FOR THE PROMPT:\n"
    "- MAX 70 WORDS. SDXL handles longer prompts with the full model.\n"
    "- Start with the SETTING, then CHARACTERS (use their visual description, not their name), "
    "then ACTION, then CAMERA.\n"
    "- For characters: describe what they LOOK LIKE, not who they are. "
    "Example: write 'a barefoot man in boxer shorts and a worn leather jacket' not 'Carl'. "
    "Write 'a fluffy tortoiseshell Persian cat with a flat face' not 'Princess Donut'.\n"
    "- Do NOT use parentheses in the prompt — they conflict with SDXL emphasis syntax.\n"
    "- No written words or speech bubbles in the image.\n"
    "- No prose, no explanation outside the JSON."
)

def api_get(path):
    return json.load(urllib.request.urlopen(API + path, timeout=60))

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
    return DEFAULT_MOOD, re.sub(r"\s+", " ", text)[:300]

def build_user_message(passage, chapter_summary, prev_scene_summary, cast_entries, context):
    """Build a rich user message with full-book context."""
    parts = []
    
    # Chapter context
    if chapter_summary:
        parts.append(f"CHAPTER CONTEXT:\n{chapter_summary}")
    
    # Previous scene
    if prev_scene_summary:
        parts.append(f"PREVIOUS SCENE:\n{prev_scene_summary}")
    
    # Cast
    if cast_entries:
        cast_lines = []
        for c in cast_entries:
            cast_lines.append(f"  {c['name']}: {c['visual']}")
        parts.append("CAST (use these exact visual descriptions):\n" + "\n".join(cast_lines))
    
    # Context
    if context:
        ctx_lines = []
        if context.get("where"):
            ctx_lines.append(f"WHERE: {context['where']}")
        if context.get("who"):
            ctx_lines.append(f"WHO: {', '.join(context['who'])}")
        if ctx_lines:
            parts.append("CONTEXT:\n" + "\n".join(ctx_lines))
    
    parts.append("PASSAGE:\n" + passage)
    return "\n\n".join(parts)

def main():
    print(f"Loading book {BOOK_ID}...")
    book = api_get(f"/api/books/{BOOK_ID}")
    print(f"Title: {book['title']}")
    print(f"Chapters: {book['chapterCount']}")
    
    # Load bible
    bible_data = load_bible()
    bible_idx = {}
    for c in bible_data.get("characters", []):
        for alias in c.get("aliases", [c["name"]]):
            bible_idx[alias.lower()] = ("char", c)
    for l in bible_data.get("locations", []):
        for alias in l.get("aliases", [l["name"]]):
            bible_idx[alias.lower()] = ("loc", l)
    
    # Load existing plan to get scene structure
    with open(PLAN_PATH) as f:
        plan = json.load(f)
    
    panels = plan["panels"]
    print(f"Total panels: {len(panels)}")
    
    # Build chapter summaries by fetching all chapter content
    print("\nFetching all chapters...")
    chapter_texts = {}
    for ch in book["chapters"]:
        try:
            data = api_get(f"/api/books/{BOOK_ID}/chapter/{ch['idx']}")
            segs = data.get("segments", [])
            if segs:
                chapter_texts[ch['idx']] = {
                    "title": ch.get("title", f"Chapter {ch['idx']}"),
                    "text": " ".join(segs),
                    "segments": segs,
                }
        except Exception as e:
            print(f"  ch{ch['idx']}: {e}")
    
    print(f"Loaded {len(chapter_texts)} chapters with content")
    
    # Generate chapter summaries using the LLM
    print("\nGenerating chapter summaries...")
    chapter_summaries = {}
    for ch_idx in sorted(chapter_texts.keys()):
        ct = chapter_texts[ch_idx]
        # Use first 2000 chars as a summary prompt
        summary_prompt = (
            f"Summarize this chapter in 2-3 sentences. Focus on: where the scene is set, "
            f"which characters are present, what the key action/conflict is, and how the "
            f"emotional tone shifts.\n\nChapter: {ct['title']}\n\n{ct['text'][:2000]}"
        )
        try:
            body = {"model": "gemma4:e4b", "chat_template_kwargs": {"enable_thinking": False}, "temperature": 0.3, "max_tokens": 200,
                    "messages": [{"role": "user", "content": summary_prompt}]}
            r = urllib.request.Request(LLAMASWAP, data=json.dumps(body).encode(),
                                       headers={"Content-Type": "application/json"})
            d = json.load(urllib.request.urlopen(r, timeout=180))
            summary = d["choices"][0]["message"]["content"].strip()
            chapter_summaries[ch_idx] = summary
            print(f"  ch{ch_idx} ({ct['title'][:30]}...): {summary[:80]}...")
        except Exception as e:
            print(f"  ch{ch_idx}: summary failed: {e}")
            chapter_summaries[ch_idx] = ct['text'][:300]
    
    # Now regenerate each panel's prompt with full context
    print(f"\nRegenerating {len(panels)} panel prompts with full-book context...")
    
    rolling = {"where": None, "who": [], "prev": None}
    prev_entities = None
    current_chapter = None
    current_chapter_summary = None
    prev_scene_summary = None
    
    t0 = time.time()
    
    for i, panel in enumerate(panels):
        idx = panel["idx"]
        seg_start = panel["seg_start"]
        seg_end = panel["seg_end"]
        panel_ch = panel["chapter_idx"]
        
        # Update chapter context
        if panel_ch != current_chapter:
            current_chapter = panel_ch
            current_chapter_summary = chapter_summaries.get(panel_ch, "")
            prev_scene_summary = None
            print(f"\n--- Chapter {panel_ch}: {chapter_texts.get(panel_ch, {}).get('title', '?')} ---")
        
        # Get scene text
        ct = chapter_texts.get(panel_ch)
        if not ct:
            continue
        scene_segs = ct["segments"][seg_start:seg_end+1]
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
        
        context = {"where": rolling["where"], "who": rolling["who"]}
        user_msg = build_user_message(scene_text, current_chapter_summary, prev_scene_summary, char_entries, context)
        
        # Call LLM
        print(f"  [{i+1}/{len(panels)}] Panel {idx}...", end=" ", flush=True)
        try:
            mood, prompt = parse_llm(llm(user_msg))
            print(f"mood={mood} ✓")
        except Exception as e:
            print(f"LLM error: {e}; using fallback")
            mood, prompt = DEFAULT_MOOD, re.sub(r"\s+", " ", scene_text)[:300]
        
        style = f"{STYLE_BY_MOOD[mood]}, {STYLE_ANCHOR}"
        
        # Update panel
        panel["mood"] = mood
        panel["style"] = style
        panel["prompt"] = prompt
        if char_entries:
            panel["cast"] = [{"name": c["name"], "visual": c["visual"]} for c in char_entries]
        else:
            panel.pop("cast", None)
        
        # Update rolling state
        prev_scene_summary = prompt[:120]
        rolling["prev"] = prompt[:120]
        prev_entities = {"chars": who or [], "locs": [rolling["where"]] if rolling["where"] else [],
                         "where": rolling["where"]}
        
        # Checkpoint
        if (i + 1) % 10 == 0 or i == len(panels) - 1:
            rate = (i + 1) / max(time.time() - t0, 1e-6)
            eta = (len(panels) - i - 1) / max(rate, 1e-6)
            plan["generated_at"] = time.time()
            json.dump(plan, open(PLAN_PATH, "w"), indent=1)
            print(f"  -> checkpoint ({i+1}/{len(panels)}, {rate*60:.0f}/min, ETA {eta/60:.0f}m)")
    
    plan["generated_at"] = time.time()
    json.dump(plan, open(PLAN_PATH, "w"), indent=1)
    print(f"\nDONE: {len(panels)} panels regenerated in {(time.time()-t0)/60:.1f}m")

if __name__ == "__main__":
    main()
