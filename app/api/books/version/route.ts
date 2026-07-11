import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Server instance id — changes on every deploy/restart. The client polls this
// and reloads itself (while paused) when it changes, so player fixes actually
// reach long-lived tabs without a manual refresh.
const BOOT_ID = String(Date.now());

export async function GET() {
  return NextResponse.json({ boot: BOOT_ID });
}
