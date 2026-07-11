// Shared TTS-activity signal so the panel render arbiter (panels.ts) can yield
// to Kokoro during active listening.
//
// Kokoro (GPU0) and the panel generator / ComfyUI (GPU1) live on separate
// cards, so VRAM headroom on GPU1 says nothing about whether Kokoro is busy.
// The real contention is PCIe bandwidth + the shared Node event loop: a panel
// render firing at the same instant Kokoro is synthesizing a segment is what
// makes read-back stutter. Synthesis is sub-second and each segment then plays
// for ~20-60s, so deferring a render *start* while a synth is in-flight (plus a
// short cooldown) keeps panels rendering in the quiet gaps without colliding.

let inFlight = 0;
let lastSynthAt = 0;

/** Mark the start of a Kokoro synthesis; returns a done() to call when it
 *  finishes (success or failure). Use in a try/finally around the fetch. */
export function beginTtsSynth(): () => void {
  inFlight += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    inFlight -= 1;
    lastSynthAt = Date.now();
  };
}

/** True if Kokoro is synthesizing now, or finished within `cooldownMs`. The
 *  arbiter checks this before starting a render so it backs off during synth
 *  bursts (the client prefetches ~2 segments ahead, so synths cluster). */
export function ttsBusy(cooldownMs = 1500): boolean {
  return inFlight > 0 || (Date.now() - lastSynthAt) < cooldownMs;
}
