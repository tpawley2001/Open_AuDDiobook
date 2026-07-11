import { NextRequest, NextResponse } from 'next/server';
import { removeReadNext } from '../../_lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// DELETE /api/books/read-next/[id] -> remove a book from the queue
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const id = parseInt((await params).id, 10);
    if (!Number.isFinite(id)) {
      return NextResponse.json({ error: 'bad id' }, { status: 400 });
    }
    const removed = removeReadNext(id);
    return NextResponse.json({ ok: true, removed });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
