import { NextRequest, NextResponse } from 'next/server';
import { createWriteStream, existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { DB_PATH } from '../../_lib/config';
import { spawn } from 'child_process';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PANELS_DIR = join(dirname(DB_PATH), 'panels');

// Track running precompute processes
const runningJobs = new Map<number, { pid: number; started: number; chapterIdx?: number }>();

// GET /api/books/[id]/precompute — check status
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const bookId = parseInt(id, 10);

  const planPath = join(PANELS_DIR, `${bookId}.json`);
  const biblePath = join(PANELS_DIR, `${bookId}.bible.json`);

  const hasPlan = existsSync(planPath);
  const hasBible = existsSync(biblePath);
  let planVersion = 0;
  let panelCount = 0;
  if (hasPlan) {
    try {
      const raw = JSON.parse(readFileSync(planPath, 'utf8'));
      planVersion = raw.plan_version || 0;
      panelCount = (raw.panels || []).length;
    } catch { /* file being written */ }
  }

  const job = runningJobs.get(bookId);
  const running = !!job;
  const elapsed = job ? Math.floor((Date.now() - job.started) / 1000) : 0;

  return NextResponse.json({
    hasBible,
    hasPlan,
    planVersion,
    panelCount,
    running,
    elapsed,
    fromChapter: job?.chapterIdx ?? null,
  });
}

// POST /api/books/[id]/precompute — start precompute
export async function POST(
  req: NextRequest, { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const bookId = parseInt(id, 10);

  let fromChapter: number | undefined;
  try {
    const body = await req.json();
    fromChapter = body.fromChapter;
  } catch { /* no body */ }

  if (runningJobs.has(bookId)) {
    return NextResponse.json({ error: 'already running', bookId }, { status: 409 });
  }

  const scriptPath = join(process.cwd(), 'scripts', 'precompute_panels.py');
  const args = [scriptPath, String(bookId), '--force'];
  if (fromChapter !== undefined && fromChapter !== null) {
    args.push('--from-chapter', String(fromChapter));
  }

  const child = spawn('python3', args, {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    // No LLAMASWAP_URL fallback here: the script's own default (9292) is the
    // source of truth. A stale 10099 fallback in this route once pointed every
    // UI-launched run at a dead port — all LLM calls failed silently and runs
    // aborted with ~8 junk panels while CLI runs of the same script worked.
    env: { ...process.env },
  });

  runningJobs.set(bookId, { pid: child.pid!, started: Date.now(), chapterIdx: fromChapter });

  // Mirror the CLI convention (scripts write {id}.precompute.log) so UI runs
  // leave the same audit trail — a failed run with no log is undebuggable.
  const logStream = createWriteStream(join(PANELS_DIR, `${bookId}.precompute.log`), { flags: 'a' });
  logStream.write(`\n===== UI precompute start ${new Date().toISOString()} (fromChapter=${fromChapter ?? 'none'}) =====\n`);
  child.stdout?.on('data', (d: Buffer) => { logStream.write(d); });
  child.stderr?.on('data', (d: Buffer) => { logStream.write(d); });

  child.on('exit', (code) => {
    console.log(`[precompute ${bookId}] exited code=${code}`);
    logStream.write(`===== exited code=${code} ${new Date().toISOString()} =====\n`);
    logStream.end();
    runningJobs.delete(bookId);
  });

  return NextResponse.json({
    started: true,
    bookId,
    fromChapter: fromChapter ?? null,
    pid: child.pid,
  });
}
