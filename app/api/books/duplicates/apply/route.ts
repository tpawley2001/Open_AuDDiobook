import { NextRequest, NextResponse } from 'next/server';
import { applyDuplicates, type DedupeDecision } from '../../_lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// POST /api/books/duplicates/apply
//   body: {
//     decisions: [{ group_key: [t, a], keep: number[], discard: number[], delete_files: boolean }],
//     remove_files: boolean
//   }
//   -> { backup, rows_deleted, files_deleted, progress_migrated, progress_lost, errors, per_group }
//
//   The endpoint is non-idempotent: the Python script creates a DB backup
//   before any writes. If something goes wrong mid-apply, restoring the
//   backup is the recovery path.
export async function POST(req: NextRequest) {
  let payload: { decisions: DedupeDecision[]; remove_files?: boolean };
  try {
    payload = await req.json();
  } catch (e) {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
  }
  if (!Array.isArray(payload.decisions)) {
    return NextResponse.json(
      { error: 'body.decisions must be an array' }, { status: 400 });
  }
  // Per-decision sanity check
  for (const d of payload.decisions) {
    if (!Array.isArray(d.group_key) || d.group_key.length !== 2) {
      return NextResponse.json(
        { error: 'each decision must have group_key: [title, author]' },
        { status: 400 });
    }
    if (!Array.isArray(d.keep) || !Array.isArray(d.discard)) {
      return NextResponse.json(
        { error: 'each decision must have keep: number[] and discard: number[]' },
        { status: 400 });
    }
    if (d.discard.length > 0 && d.keep.length === 0) {
      return NextResponse.json(
        { error: `group ${d.group_key.join(' / ')}: cannot discard without keeping at least one` },
        { status: 400 });
    }
  }

  try {
    const result = await applyDuplicates(payload.decisions, !!payload.remove_files);
    return NextResponse.json(result);
  } catch (e) {
    return NextResponse.json(
      { error: (e as Error).message }, { status: 500 });
  }
}
