import { NextResponse } from 'next/server';
import { KOKORO_URL } from '../_lib/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const FALLBACK = [
  'af_heart', 'af_bella', 'af_nicole', 'af_sarah', 'af_aoede',
  'af_alloy', 'af_jadzia', 'af_jessica', 'af_kore', 'af_nova',
  'af_river', 'af_sky', 'af_v0', 'af_v0bella', 'af_v0irulan',
  'af_v0nicole', 'af_v0sarah', 'af_v0sky',
  'am_michael', 'am_fenrir', 'am_puck', 'am_adam', 'am_echo',
  'am_eric', 'am_liam', 'am_onyx', 'am_santa', 'am_v0adam',
  'am_v0gurney', 'am_v0michael',
  'bf_emma', 'bf_alice', 'bf_lily', 'bf_v0emma', 'bf_v0isabella',
  'bm_george', 'bm_daniel', 'bm_fable', 'bm_lewis', 'bm_v0george',
  'bm_v0lewis',
  'ef_dora', 'em_alex', 'em_santa',
  'ff_siwis',
  'hf_alpha', 'hf_beta', 'hm_omega', 'hm_psi',
  'if_sara', 'im_nicola',
  'jf_alpha', 'jf_gongitsune', 'jf_nezumi', 'jf_tebukuro', 'jm_kumo',
  'pf_dora', 'pm_alex', 'pm_santa',
  'zf_xiaobei', 'zf_xiaoni', 'zf_xiaoxiao', 'zf_xiaoyi',
  'zm_yunjian', 'zm_yunxi', 'zm_yunxia', 'zm_yunyang',
];

// GET /api/books/voices -> available Kokoro voice ids (proxied; cached client-side)
export async function GET() {
  try {
    const r = await fetch(`${KOKORO_URL}/audio/voices`, { signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const j = await r.json();
      const voices: string[] = Array.isArray(j?.voices)
        ? j.voices.map((v: unknown) => (typeof v === 'string' ? v : (v as { id: string }).id))
            .filter(Boolean)
        : [];
      if (voices.length) return NextResponse.json({ voices });
    }
  } catch { /* fall back */ }
  return NextResponse.json({ voices: FALLBACK });
}
