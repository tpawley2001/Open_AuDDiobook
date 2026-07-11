# Fixing Disjointed Panels — Context-Enrichment Plan

_Status: DESIGN (not yet implemented). Written 2026-06-20._
_Companion: `PANELS_STATE.md`._

## The problem
Panels render and load fine, but consecutive panels feel **disjointed**:
recurring characters and locations look different every panel, and the framing
jumps around with no continuity.

### Why (root cause)
`scripts/precompute_panels.py` generates each scene's image prompt **in total
isolation**. The `llm()` call sends only that one ~25s passage to granite4, with
no memory of:
- **who the recurring characters are** or what they look like, and
- **what the previous panels showed** (location, time of day, who's present).

So the LLM re-invents everything each scene. Concrete failures seen in
`9075.json` (Dungeon Crawler Carl):
- **Princess Donut** (a talking Persian show cat) is rendered as "a young woman
  in a dark cloak holding a glowing tome" in one scene — the model has no fixed
  identity for her, so it guesses from pronouns/context every time.
- **Carl** (a guy who falls into the dungeon in his underwear, barefoot) has no
  stable look across panels.
- Settings drift: a continuous conversation in one room becomes a tavern, then a
  basement, because nothing tells the model the location didn't change.

This is fundamentally a **prompt-context** problem, not a render problem.
DreamShaper renders faithfully to whatever prompt it's given — the prompts just
aren't anchored.

## The fix — three layers, cheapest-first
The big win is layer A + B (prompt-side, offline, no new GPU cost). Layer C is
the hard render-side consistency work and stays deferred.

### Layer A — Character/Location "Bible" (book-level, the biggest win)
Build a per-book canonical cast **once**, then inject the relevant entries into
every scene prompt so each character/place is described identically every panel.

**Bible entry shape** (new file `data/panels/<bookId>.bible.json`):
```
{ characters: [
    { name:"Princess Donut", aliases:["Donut"],
      visual:"a fluffy orange-and-white Persian show cat with a tiara, large
               expressive eyes, walks upright, talks" },
    { name:"Carl", aliases:["Carl"],
      visual:"barefoot man in his late 20s wearing only boxer shorts and a tank
               top, tousled hair, stubble" } ],
  locations: [
    { name:"Dungeon floor", visual:"oppressive stone dungeon corridors, torchlit,
               system-blue status text glow" } ] }
```

**How the bible is produced** (pick per book; support all three):
1. **Auto-draft (default):** one LLM pass over chapter summaries / first N scenes
   asking granite4 to extract recurring named entities + a fixed visual
   description for each. Cheap, offline, ~1–2 min.
2. **Manual override:** a human-authored `<bookId>.bible.json` always wins. For
   marquee books (DCC) we hand-author the few key characters — highest quality,
   trivial effort for ~5 entities.
3. **Hybrid:** auto-draft → human edits the handful that matter.

**How it's used at precompute time:** for each scene, detect which cast members
are present (alias string-match + simple pronoun carry-over from the previous
scene), then prepend their canonical `visual:` lines to the LLM user message and
instruct the model to **use these exact descriptions, do not invent appearance.**
Inject only present entities to stay within token budget.

### Layer B — Rolling narrative context (sequential precompute)
Make precompute sequential-aware so consecutive panels cohere. Maintain a short
**rolling state** updated each scene and fed into the next call:
- `WHERE:` current location (carried forward unless the passage changes it)
- `WHO:` characters currently on-screen
- `PREV:` a one-line summary of the previous panel (so the model knows what just
  happened and can keep camera/continuity sane)

Add this as a compact context block above the passage. Keep it tiny (3 lines) so
it doesn't blow the budget or dominate the passage. The LLM also returns an
updated `where`/`who`/`summary` we thread into the next scene (or we derive it
cheaply from entity detection to avoid a second round-trip).

### Layer C — Render-side visual consistency (DEFERRED, hard)
Even with perfect prompts, SDXL won't keep a face pixel-identical. Options, all
P5+:
- **Per-character fixed seed** — only works for solo-character panels; breaks
  with multiple characters in frame.
- **IPAdapter / reference image** — feed a canonical reference of each character.
  Best quality, but multi-subject reference is fiddly in SDXL.
- **Character LoRA** — train/borrow a LoRA per major character; hot-swap. Most
  robust, most setup.
Layer A already gets us "Donut is always a cat in a tiara," which is 80% of the
felt improvement. Do A+B first; revisit C only if still unsatisfying.

## Implementation sketch (Layer A + B)
All changes are in `scripts/precompute_panels.py` + two new data files. The live
path (`panels.ts`, UI) is **unchanged** — it just reads richer prompts.

1. **New:** `scripts/build_bible.py <bookId>` → writes `<bookId>.bible.json`
   (auto-draft). Manual file, if present, is left untouched.
2. **precompute_panels.py:**
   - Load the bible at start; build an alias→entry index.
   - Add `detect_entities(scene_text, prev_entities)` (alias match + carry-over).
   - Extend `SYS_PROMPT` to: "Use the provided CAST descriptions verbatim for any
     listed character; do not invent their appearance. Maintain continuity with
     PREV."
   - Build the user message as `CAST:\n...\nCONTEXT:\nWHERE/WHO/PREV\n\nPassage:\n...`.
   - Thread rolling `where/who/prev` between scenes.
   - **Bump the plan schema version** and store the resolved cast per panel for
     debugging (`panel.cast: [...]`).
3. **Re-run precompute for 9075** to regenerate prompts with context. Resumable
   logic keys on `(chapter_idx, seg_start, seg_end)` — but since prompts change,
   we want a **fresh run** (move the old json aside or add a `--force`/version
   check so stale isolated prompts don't get kept). Render cache
   `data/panels/img/9075/` should be **cleared** so panels re-render from the new
   prompts.

## Cost / risk
- Offline only; **no change to live GPU contention** or the arbiter.
- granite4 re-run for DCC1 = ~34 min (1465 scenes @ ~43/min), same as before.
- Token budget: cast+context adds ~80–150 tokens/scene; well within limits.
- Risk: over-stuffing prompts → SDXL ignores tail tokens. Mitigate by injecting
  only **present** entities and keeping descriptions to one line each.

## Decisions (locked 2026-06-20)
1. **Bible authoring:** HAND-AUTHOR DCC1's ~5 key characters (Carl, Princess
   Donut, Mordecai, the System/announcer aesthetic) for best quality;
   `build_bible.py` auto-draft is for all *other* books. The manual
   `<bookId>.bible.json` always wins.
2. **Re-render:** After regenerating prompts, **clear `data/panels/img/9075/`
   and re-render LAZILY** on-demand as the user listens (no big up-front GPU batch).
3. (Still optional) Add a `panel.cast` debug field to spot bad entity detection —
   include it; it's nearly free.

## Next implementation steps (ready to start)
1. Draft `data/panels/9075.bible.json` (hand-authored DCC1 cast) — review with
   the maintainer before the regen.
2. `scripts/build_bible.py <bookId>` for auto-draft (other books).
3. Patch `precompute_panels.py`: load bible, `detect_entities`, rolling
   WHERE/WHO/PREV, extended SYS_PROMPT, `panel.cast` field, schema version bump.
4. Move old `9075.json` aside, re-run precompute for 9075, clear
   `data/panels/img/9075/`, let it re-render lazily.
