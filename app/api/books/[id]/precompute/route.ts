import { NextRequest, NextResponse } from 'next/server';
import { existsSync, readFileSync } from 'fs';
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
    env: { ...process.env, LLAMASWAP_URL: process.env.LLAMASWAP_URL || 'http://127.0.0.1:10099/v1/chat/completions' },
  });

  runningJobs.set(bookId, { pid: child.pid!, started: Date.now(), chapterIdx: fromChapter });

  let output = '';
  child.stdout?.on('data', (d: Buffer) => { output += d.toString(); });
  child.stderr?.on('data', (d: Buffer) => { output += d.toString(); });

  child.on('exit', (code) => {
    console.log(`[precompute ${bookId}] exited code=${code}`);
    runningJobs.delete(bookId);
  });

  return NextResponse.json({
    started: true,
    bookId,
    fromChapter: fromChapter ?? null,
    pid: child.pid,
  });
}
