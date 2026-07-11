import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Client-side audio diagnostics sink: the player beacons watchdog kicks and
// media errors here so they land in journalctl next to the server-side TTS
// logs — browser consoles are invisible after the fact.
export async function POST(req: NextRequest) {
  try {
    const { msg } = await req.json();
    if (typeof msg === 'string' && msg.length < 500) {
      console.warn(`[client-audio] ${msg}`);
    }
  } catch { /* ignore malformed beacons */ }
  return new NextResponse(null, { status: 204 });
}
