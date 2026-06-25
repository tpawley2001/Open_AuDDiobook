import { NextRequest, NextResponse } from 'next/server';
import { analyzeDuplicates } from '../../_lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// The hash pass over a 6,350-book library takes 2–4 minutes; bump the
// route timeout so a single full-library re-hash can complete without
// Next.js killing the response.
export const maxDuration = 600;

// GET /api/books/duplicates/analyze[?useCache=1]
//   -> { totals, groups: [...] } from the Python dedupe analyzer.
//   useCache=1   skip the hash pass and trust books.sha256/file_size as-is
//   (default)    re-hash any rows missing sha256 or with stale file_size
export async function GET(req: NextRequest) {
  const useCache = req.nextUrl.searchParams.get('useCache') === '1';
  try {
    const result = await analyzeDuplicates(useCache);
    return NextResponse.json(result);
  } catch (e) {
    return NextResponse.json(
      { error: (e as Error).message }, { status: 500 });
  }
}
