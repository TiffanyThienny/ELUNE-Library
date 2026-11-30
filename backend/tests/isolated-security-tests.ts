/**
 * Isolated security / regression tests for Elunè (no database required).
 *
 * Safety:
 *  - DATABASE_URL is forced to an unreachable address BEFORE any app module is
 *    imported (dotenv never overrides already-set variables), and every Prisma
 *    delegate the tests reach is stubbed in-process. No query can reach the
 *    real database.
 *  - UPLOAD_DIR points to a fresh temp directory that is deleted at the end.
 *  - JWT_SECRET is a random per-run value; tokens are signed locally.
 *
 * Run: npx tsx tests/isolated-security-tests.ts   (cwd: backend/)
 */
import os from 'os';
import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';

const TMP_UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'elune-isolated-'));
process.env.DATABASE_URL = 'postgresql://isolated:isolated@127.0.0.1:1/isolated_no_db';
process.env.UPLOAD_DIR = TMP_UPLOAD_DIR;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.GEMINI_API_KEY = ''; // AI runs in its non-AI fallback: no paid Gemini calls
process.env.MAX_FILE_SIZE_MB = '2'; // small limit so the oversized-upload test stays fast

interface TestResult { name: string; passed: boolean; error?: string }
const results: TestResult[] = [];

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`  ✓ ${name}`);
  } catch (err: any) {
    results.push({ name, passed: false, error: err.message });
    console.error(`  ✗ ${name}: ${err.message}`);
  }
}

// ---------- Fixtures ----------
const USERS: Record<string, any> = {
  'u-owner': { id: 'u-owner', name: 'Owner', email: 'owner@test.local', role: 'USER' },
  'u-other': { id: 'u-other', name: 'Other', email: 'other@test.local', role: 'USER' },
  'u-admin': { id: 'u-admin', name: 'Admin', email: 'admin@test.local', role: 'ADMIN' }
};

const PDF_BYTES = Buffer.from('%PDF-1.4\n% isolated test fixture\n%%EOF\n');

const BOOKS: Record<string, any> = {
  'b-private': { id: 'b-private', title: 'Private', author: 'A', visibility: 'PRIVATE', status: 'APPROVED', uploadedBy: 'u-owner', fileUrl: '/uploads/book-private.pdf', coverUrl: '/uploads/book-private-cover.png' },
  'b-pending': { id: 'b-pending', title: 'Pending', author: 'A', visibility: 'PUBLIC', status: 'PENDING', uploadedBy: 'u-owner', fileUrl: '/uploads/book-pending.pdf', coverUrl: null },
  'b-rejected': { id: 'b-rejected', title: 'Rejected', author: 'A', visibility: 'PUBLIC', status: 'REJECTED', uploadedBy: 'u-owner', fileUrl: '/uploads/book-rejected.pdf', coverUrl: null },
  'b-public': { id: 'b-public', title: 'Public', author: 'A', visibility: 'PUBLIC', status: 'APPROVED', uploadedBy: 'u-owner', fileUrl: '/uploads/book-public.pdf', coverUrl: '/uploads/book-public-cover.png' },
  'b-shared-1': { id: 'b-shared-1', title: 'Shared A', author: 'A', visibility: 'PRIVATE', status: 'APPROVED', uploadedBy: 'u-owner', fileUrl: '/uploads/book-shared.pdf', coverUrl: null },
  'b-shared-2': { id: 'b-shared-2', title: 'Shared B', author: 'A', visibility: 'PRIVATE', status: 'APPROVED', uploadedBy: 'u-owner', fileUrl: '/uploads/book-shared.pdf', coverUrl: null },
  'b-delete': { id: 'b-delete', title: 'ToDelete', author: 'A', visibility: 'PRIVATE', status: 'APPROVED', uploadedBy: 'u-owner', fileUrl: '/uploads/book-delete-me.pdf', coverUrl: '/uploads/book-delete-me-cover.png' }
};

const CHAPTERS: Record<string, any> = {
  'ch-private': { id: 'ch-private', bookId: 'b-private', chapterNumber: 1, title: 'Secret chapter' }
};

const SECRET_TEXT = 'PRIVATE-CONTENT-MARKER the owner wrote this privately.';

function writeFixtureFiles() {
  for (const b of Object.values(BOOKS)) {
    fs.writeFileSync(path.join(TMP_UPLOAD_DIR, path.basename(b.fileUrl)), PDF_BYTES);
    if (b.coverUrl) fs.writeFileSync(path.join(TMP_UPLOAD_DIR, path.basename(b.coverUrl)), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  }
}

const deletedBookIds: string[] = [];
let createdBookCount = 0;
let createDelayMs = 0;
let lastCreateData: any = null;
let failNextBookCreate = false;
let failNextUserBookUpsert = false;

/** Minimal valid single-page PDF with selectable text (parsed by the real document service). */
function buildTextPdf(text: string): Buffer {
  return buildPdf(`BT /F1 12 Tf 50 720 Td (${text}) Tj ET`);
}

/** Single-page PDF painting a 1x1 raster image and no text (simulates a scanned page). */
function buildImageOnlyPdf(): Buffer {
  return buildPdf('q 200 0 0 200 100 400 cm /Im1 Do Q', true);
}

/** Single-page PDF with an empty content stream (blank page). */
function buildBlankPdf(): Buffer {
  return buildPdf('');
}

function buildPdf(stream: string, withImage = false): Buffer {
  const resources = withImage ? '<< /XObject << /Im1 6 0 R >> >>' : '<< /Font << /F1 4 0 R >> >>';
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents 5 0 R >>\nendobj\n`,
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`
  ];
  if (withImage) {
    objs.push('6 0 obj\n<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\n\x80\nendstream\nendobj\n');
  }
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const o of objs) { offsets.push(Buffer.byteLength(body, 'latin1')); body += o; }
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

/** Rows of the stubbed summary_jobs table. */
const SUMMARY_JOBS: any[] = [];

function installPrismaStubs(prisma: any) {
  const fail = (what: string) => async () => { throw new Error(`Unexpected DB call in isolated test: ${what}`); };
  const pick = (obj: any, select?: any) => {
    if (!obj || !select) return obj;
    const out: any = {};
    for (const k of Object.keys(select)) if (select[k]) out[k] = obj[k];
    return out;
  };

  prisma.user.findUnique = async ({ where, select }: any) => pick(USERS[where.id] || null, select);

  prisma.book.findUnique = async ({ where, select }: any) => {
    const b = BOOKS[where.id];
    if (!b || deletedBookIds.includes(b.id)) return null;
    const full = {
      ...b,
      chapters: b.__chapters || [{ id: 'ch-private', chapterNumber: 1, title: 'Secret chapter', contentBlocks: [{ text: SECRET_TEXT }] }],
      summaries: [], category: null, uploader: null, readingProgress: []
    };
    return pick(full, select);
  };
  prisma.book.findFirst = async ({ where, select }: any) => {
    const b = Object.values(BOOKS).find((x: any) => !deletedBookIds.includes(x.id) && where?.coverUrl && x.coverUrl === where.coverUrl);
    return pick(b || null, select);
  };
  prisma.book.delete = async ({ where }: any) => { deletedBookIds.push(where.id); return BOOKS[where.id]; };
  prisma.book.create = fail('book.create');

  prisma.chapter.findUnique = async ({ where }: any) => {
    for (const b of Object.values(BOOKS) as any[]) {
      const created = (b.__chapters || []).find((c: any) => c.id === where.id);
      if (created) return { ...created, book: b };
    }
    const ch = CHAPTERS[where.id];
    if (!ch) return null;
    return { ...ch, book: BOOKS[ch.bookId], contentBlocks: [{ id: 'cb-1', blockIndex: 1, pageNumber: 1, text: SECRET_TEXT }] };
  };

  // Cached AI artefacts that would leak private content if access is not checked.
  prisma.summary.findFirst = async () => ({ content: JSON.stringify({ quickOverview: SECRET_TEXT, mainIdeas: [], keyTakeaways: [], importantConcepts: [], summary: SECRET_TEXT, keyPoints: [] }) });
  prisma.summary.create = async ({ data }: any) => data;
  prisma.summary.findMany = async () => [{ id: 's-secret', updatedAt: new Date(), content: JSON.stringify({ quickOverview: SECRET_TEXT, mainIdeas: [], keyTakeaways: [], importantConcepts: [], summary: SECRET_TEXT, keyPoints: [] }) }];
  prisma.bookPage.count = async () => 0;
  // summary_jobs: in-memory table with the unique activeKey of the real schema.
  prisma.summaryJob = {
    create: async ({ data }: any) => {
      if (data.activeKey && SUMMARY_JOBS.some((j) => j.activeKey === data.activeKey)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      const row = { id: `job-${SUMMARY_JOBS.length + 1}`, status: 'QUEUED', partsDone: 0, partsTotal: 0, partsReused: 0, startedAt: new Date(Date.now() + SUMMARY_JOBS.length), updatedAt: new Date(), finishedAt: null, errorCode: null, errorMessage: null, summaryId: null, input: null, geminiFile: null, ...data };
      SUMMARY_JOBS.push(row);
      return { ...row };
    },
    findUnique: async ({ where }: any) => SUMMARY_JOBS.find((j) => (where.id ? j.id === where.id : j.activeKey === where.activeKey)) || null,
    findFirst: async ({ where }: any) => [...SUMMARY_JOBS].filter((j) => j.bookId === where.bookId).sort((a, b) => b.startedAt - a.startedAt)[0] || null,
    findMany: async ({ where }: any = {}) => SUMMARY_JOBS.filter((j) => (where?.activeKey?.not === null ? j.activeKey != null : true)),
    update: async ({ where, data }: any) => { const j = SUMMARY_JOBS.find((x) => x.id === where.id); if (!j) throw new Error('not found'); Object.assign(j, data, { updatedAt: new Date() }); return { ...j }; },
    updateMany: async ({ where, data }: any) => { let count = 0; for (const j of SUMMARY_JOBS) if (j.id === where.id && j.activeKey != null) { Object.assign(j, data, { updatedAt: new Date() }); count++; } return { count }; },
  };
  prisma.flashcard.findMany = async () => [{ id: 'f1', front: SECRET_TEXT, back: SECRET_TEXT }];
  prisma.flashcard.createMany = async () => ({ count: 0 });
  prisma.flashcard.deleteMany = async () => ({ count: 0 });
  prisma.quiz.findMany = async () => [{ id: 'q1', question: SECRET_TEXT, options: '[]', correctAnswer: 'x', explanation: SECRET_TEXT }];
  prisma.quiz.createMany = async () => ({ count: 0 });
  prisma.quiz.deleteMany = async () => ({ count: 0 });
  prisma.aIChat.create = async ({ data }: any) => data;
  prisma.contentBlock.findMany = async ({ where }: any = {}) => {
    const bookId = where?.chapter?.bookId;
    if (bookId && BOOKS[bookId]?.__chapters) {
      return BOOKS[bookId].__chapters.flatMap((c: any) => c.contentBlocks || []);
    }
    return [{ id: 'cb-1', text: SECRET_TEXT, pageNumber: 1, chapter: { title: 'Secret chapter', chapterNumber: 1 } }];
  };
  prisma.audioTrack.findFirst = async ({ where }: any) => ({
    id: 'at-1', bookId: where.bookId, chapterId: where.chapterId, audioUrl: '/audio/x.mp3', duration: 3,
    segments: [{ id: 's1', contentBlockId: 'cb-1', startTime: 0, endTime: 3, contentBlock: { id: 'cb-1', blockIndex: 1, pageNumber: 1, text: SECRET_TEXT } }]
  });
  prisma.audioTrack.create = fail('audioTrack.create');

  const BLOCKS: Record<string, any> = {
    'cb-private': { id: 'cb-private', chapterId: 'ch-private', chapter: { bookId: 'b-private' } },
    'cb-public': { id: 'cb-public', chapterId: 'ch-public', chapter: { bookId: 'b-public' } }
  };
  prisma.contentBlock.findUnique = async ({ where }: any) => BLOCKS[where.id] || null;

  // Persistence stubs for the successful-upload path (F-09 idempotency tests).
  prisma.book.create = async ({ data }: any) => {
    if (createDelayMs > 0) await new Promise((r) => setTimeout(r, createDelayMs));
    if (failNextBookCreate) {
      failNextBookCreate = false;
      // Simulates a DB failure whose message contains internals that must never reach the client.
      throw new Error(`Invalid prisma.book.create() invocation in ${TMP_UPLOAD_DIR}\\internal.ts: connection reset`);
    }
    const id = `b-new-${++createdBookCount}`;
    lastCreateData = data;
    // Keep the chapters/blocks the real document service extracted, as the DB would.
    const extracted = (data.chapters?.create || []).map((ch: any, i: number) => ({
      id: `${id}-ch-${i + 1}`,
      bookId: id,
      chapterNumber: ch.chapterNumber,
      title: ch.title,
      contentBlocks: (ch.contentBlocks?.create || []).map((b: any, j: number) => ({ id: `${id}-cb-${i + 1}-${j + 1}`, ...b })),
      audioTracks: []
    }));
    const { chapters: _omit, ...rest } = data;
    const book = { ...rest, id, __chapters: extracted, audioTracks: [], category: null };
    BOOKS[id] = book;
    return { ...book, chapters: [] };
  };
  prisma.chapter.findMany = async ({ where }: any) => (BOOKS[where?.bookId]?.__chapters as any[]) || [];
  prisma.book.count = async ({ where }: any) => {
    const urls = (where?.OR || []).map((c: any) => c.fileUrl ?? c.coverUrl);
    return Object.values(BOOKS).filter(
      (b: any) => !deletedBookIds.includes(b.id) && (urls.includes(b.fileUrl) || urls.includes(b.coverUrl))
    ).length;
  };
  const stubUserBooks = new Map<string, any>();
  prisma.userBook.findUnique = async ({ where }: any) => {
    const k = `${where?.userId_bookId?.userId}:${where?.userId_bookId?.bookId}`;
    return stubUserBooks.get(k) || null;
  };
  prisma.userBook.create = async ({ data }: any) => {
    const k = `${data.userId}:${data.bookId}`;
    const row = { id: `ub-${stubUserBooks.size + 1}`, isFavorite: false, ...data };
    stubUserBooks.set(k, row);
    return row;
  };
  prisma.userBook.update = async ({ where, data }: any) => {
    for (const [k, v] of stubUserBooks.entries()) {
      if (v.id === where?.id) {
        const updated = { ...v, ...data };
        stubUserBooks.set(k, updated);
        return updated;
      }
    }
    return null;
  };
  prisma.userBook.upsert = async () => {
    if (failNextUserBookUpsert) {
      failNextUserBookUpsert = false;
      throw new Error('userBook upsert failed (simulated)');
    }
    return {};
  };
  prisma.bookmark.upsert = async ({ create }: any) => ({ id: 'bm-1', ...create });
  const stubNotes = new Map<string, any>();
  prisma.note.create = async ({ data, include }: any) => {
    const id = `n-${stubNotes.size + 1}`;
    const row: any = {
      id,
      ...data,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (include?.book) row.book = BOOKS[data.bookId] || { title: 'Book' };
    if (include?.chapter) row.chapter = CHAPTERS[data.chapterId] || { title: 'Chapter' };
    stubNotes.set(id, row);
    return row;
  };
  prisma.note.findUnique = async ({ where }: any) => stubNotes.get(where?.id) || null;
  prisma.note.delete = async ({ where }: any) => {
    const existing = stubNotes.get(where?.id);
    stubNotes.delete(where?.id);
    return existing;
  };
  prisma.note.findMany = async ({ where }: any) => {
    let list = Array.from(stubNotes.values()).filter((n) => n.userId === where?.userId);
    if (where?.bookId) list = list.filter((n) => n.bookId === where.bookId);
    if (where?.content?.startsWith) list = list.filter((n) => String(n.content).startsWith(where.content.startsWith));
    if (where?.NOT?.content?.startsWith) list = list.filter((n) => !String(n.content).startsWith(where.NOT.content.startsWith));
    return list;
  };
}

async function main() {
  console.log('\n======================================================');
  console.log('🧪 Elunè isolated security & regression tests (no DB)');
  console.log('======================================================\n');

  const jwt = (await import('jsonwebtoken')).default;
  const { prisma } = await import('../src/config/prisma');
  const { createApp } = await import('../src/app');
  const { validateEnv } = await import('../src/config/env');

  installPrismaStubs(prisma);
  writeFixtureFiles();

  const token = (userId: string) => jwt.sign({ userId, role: USERS[userId].role }, process.env.JWT_SECRET as string, { expiresIn: '5m' });
  const auth = (userId?: string): Record<string, string> => (userId ? { Authorization: `Bearer ${token(userId)}` } : {});

  const app = createApp();
  let server!: http.Server;
  const baseUrl: string = await new Promise((resolve) => {
    server = app.listen(0, () => resolve(`http://127.0.0.1:${(server.address() as any).port}`));
  });

  const filesInUploadDir = () => new Set(fs.readdirSync(TMP_UPLOAD_DIR));

  // ---------- F-01: static /uploads must not expose book documents ----------
  for (const id of ['b-private', 'b-pending', 'b-rejected', 'b-public']) {
    await runTest(`F-01 guest cannot fetch ${id} document via static /uploads`, async () => {
      const res = await fetch(`${baseUrl}${BOOKS[id].fileUrl}`);
      const body = Buffer.from(await res.arrayBuffer());
      assert(res.status === 404, `Expected 404, got ${res.status}`);
      assert(!body.toString('latin1').startsWith('%PDF'), 'PDF bytes must not be returned');
    });
  }

  for (const variant of ['book-private.PDF', 'book-private.pdf.', 'book-private.pdf%20', 'book-private.pdf::$DATA', 'book-private%2Epdf']) {
    await runTest(`F-01 bypass variant /uploads/${variant} does not return the PDF`, async () => {
      const res = await fetch(`${baseUrl}/uploads/${variant}`);
      const body = Buffer.from(await res.arrayBuffer());
      assert(!body.toString('latin1').startsWith('%PDF'), `PDF bytes returned (status ${res.status})`);
    });
  }

  // ---------- F-12: cover access policy ----------
  const { signCoverFilename } = await import('../src/utils/coverUrl.util');

  await runTest('F-12 public book cover is served without a signature', async () => {
    const res = await fetch(`${baseUrl}/uploads/book-public-cover.png`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
  });

  await runTest('F-12 public cover is returned unsigned by the API', async () => {
    const res = await fetch(`${baseUrl}/api/books/b-public`);
    const json: any = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.coverUrl === '/uploads/book-public-cover.png', `Unexpected coverUrl ${json.data.coverUrl}`);
  });

  await runTest('F-12 private book cover without signature returns 404', async () => {
    const res = await fetch(`${baseUrl}/uploads/book-private-cover.png`);
    assert(res.status === 404, `Expected 404, got ${res.status}`);
  });

  await runTest('F-12 guest cannot obtain a signed private cover URL (book endpoint 403)', async () => {
    const res = await fetch(`${baseUrl}/api/books/b-private`);
    const text = await res.text();
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    assert(!text.includes('sig='), 'Signed cover URL leaked to guest');
  });

  let ownerSignedCover = '';
  await runTest('F-12 owner receives a signed cover URL that loads (200, private cache)', async () => {
    const res = await fetch(`${baseUrl}/api/books/b-private`, { headers: auth('u-owner') });
    const json: any = await res.json();
    ownerSignedCover = json.data.coverUrl;
    assert(/^\/uploads\/book-private-cover\.png\?exp=\d+&sig=[\w-]+$/.test(ownerSignedCover), `Unexpected coverUrl ${ownerSignedCover}`);
    const img = await fetch(`${baseUrl}${ownerSignedCover}`);
    assert(img.status === 200, `Expected 200, got ${img.status}`);
    assert((img.headers.get('cache-control') || '').includes('private'), 'Expected private cache-control');
  });

  await runTest('F-12 tampered signature returns 404', async () => {
    const tampered = ownerSignedCover.replace(/sig=([\w-])/, (_m, c) => `sig=${c === 'A' ? 'B' : 'A'}`);
    const res = await fetch(`${baseUrl}${tampered}`);
    assert(res.status === 404, `Expected 404, got ${res.status}`);
  });

  await runTest('F-12 expired signature returns 404', async () => {
    const expired = signCoverFilename('book-private-cover.png', Math.floor(Date.now() / 1000) - 7 * 3600);
    const res = await fetch(`${baseUrl}${expired}`);
    assert(res.status === 404, `Expected 404, got ${res.status}`);
  });

  await runTest('F-12 a signature for one cover cannot unlock another file', async () => {
    const query = ownerSignedCover.split('?')[1];
    const res = await fetch(`${baseUrl}/uploads/book-delete-me-cover.png?${query}`);
    assert(res.status === 404, `Expected 404, got ${res.status}`);
  });

  await runTest('F-12 unreferenced image in uploads (orphan) returns 404', async () => {
    fs.writeFileSync(path.join(TMP_UPLOAD_DIR, 'book-orphan.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const res = await fetch(`${baseUrl}/uploads/book-orphan.png`);
    assert(res.status === 404, `Expected 404, got ${res.status}`);
  });

  await runTest('F-12 my-uploads returns signed URLs for private covers', async () => {
    (prisma as any).book.findMany = async () => [{ ...BOOKS['b-private'], category: null, _count: { chapters: 0 } }];
    const res = await fetch(`${baseUrl}/api/books/my-uploads`, { headers: auth('u-owner') });
    const json: any = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(String(json.data.books[0].coverUrl).includes('sig='), 'Expected signed cover URL');
  });

  // Protected endpoint access matrix (should already be correct; guards against regressions).
  const matrix: [string, string | undefined, number][] = [
    ['b-private', undefined, 403], ['b-private', 'u-other', 403], ['b-private', 'u-owner', 200], ['b-private', 'u-admin', 200],
    ['b-pending', undefined, 403], ['b-pending', 'u-other', 403], ['b-pending', 'u-owner', 200], ['b-pending', 'u-admin', 200],
    ['b-rejected', undefined, 403], ['b-rejected', 'u-other', 403], ['b-rejected', 'u-owner', 200],
    ['b-public', undefined, 200], ['b-public', 'u-other', 200]
  ];
  for (const [bookId, userId, expected] of matrix) {
    await runTest(`F-01 matrix: GET /api/books/${bookId}/file as ${userId || 'guest'} -> ${expected}`, async () => {
      const res = await fetch(`${baseUrl}/api/books/${bookId}/file`, { headers: auth(userId) });
      const body = Buffer.from(await res.arrayBuffer());
      assert(res.status === expected, `Expected ${expected}, got ${res.status}`);
      if (expected === 200) assert(body.toString('latin1').startsWith('%PDF'), 'Expected PDF bytes');
    });
  }

  // ---------- F-03: upload validation ----------
  const upload = async (fields: { name: string; filename: string; content: Buffer | string; type: string }[]) => {
    const fd = new FormData();
    for (const f of fields) fd.append(f.name, new Blob([f.content], { type: f.type }), f.filename);
    fd.append('title', 'Isolated upload');
    return fetch(`${baseUrl}/api/books/upload`, { method: 'POST', headers: auth('u-owner'), body: fd });
  };

  await runTest('F-03 SVG in book "file" field is rejected with 400 and not stored', async () => {
    const before = filesInUploadDir();
    const res = await upload([{ name: 'file', filename: 'evil.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', type: 'image/svg+xml' }]);
    assert(res.status === 400, `Expected 400, got ${res.status}`);
    const added = [...filesInUploadDir()].filter((f) => !before.has(f));
    assert(added.length === 0, `Rejected upload left files on disk: ${added.join(', ')}`);
  });

  await runTest('F-03 SVG cover image is rejected with 400 and not stored', async () => {
    const before = filesInUploadDir();
    const res = await upload([
      { name: 'file', filename: 'book.pdf', content: PDF_BYTES, type: 'application/pdf' },
      { name: 'cover', filename: 'cover.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"/>', type: 'image/svg+xml' }
    ]);
    assert(res.status === 400, `Expected 400, got ${res.status}`);
    const added = [...filesInUploadDir()].filter((f) => !before.has(f));
    assert(added.length === 0, `Rejected upload left files on disk: ${added.join(', ')}`);
  });

  await runTest('F-03 unsupported extension (.exe) returns 400, not 500', async () => {
    const res = await upload([{ name: 'file', filename: 'tool.exe', content: 'MZ', type: 'application/octet-stream' }]);
    assert(res.status === 400, `Expected 400, got ${res.status}`);
  });

  await runTest('F-03 spoofed .pdf (no %PDF header) returns 400 and leaves no orphan file', async () => {
    const before = filesInUploadDir();
    const res = await upload([{ name: 'file', filename: 'fake.pdf', content: 'this is not a pdf', type: 'application/pdf' }]);
    assert(res.status === 400, `Expected 400, got ${res.status}`);
    const added = [...filesInUploadDir()].filter((f) => !before.has(f));
    assert(added.length === 0, `Rejected upload left files on disk: ${added.join(', ')}`);
  });

  // ---------- F-09: idempotent uploads (no duplicate books on retry) ----------
  const VALID_PDF = buildTextPdf('Chapter 1: Quiet Mornings. The reader sits by the window and reads slowly for an hour.');
  const uploadWithId = (clientUploadId: string | null, content: Buffer | string = VALID_PDF, userId = 'u-owner') => {
    const fd = new FormData();
    if (clientUploadId) fd.append('clientUploadId', clientUploadId);
    fd.append('title', 'Idempotent upload');
    fd.append('file', new Blob([content], { type: 'application/pdf' }), 'idem.pdf');
    return fetch(`${baseUrl}/api/books/upload`, { method: 'POST', headers: auth(userId), body: fd });
  };
  const statusOf = async (id: string, userId = 'u-owner') => {
    const res = await fetch(`${baseUrl}/api/books/upload-status/${id}`, { headers: auth(userId) });
    return { http: res.status, json: (await res.json()) as any };
  };

  const idA = `test-${crypto.randomUUID()}`;
  let firstBookId = '';
  await runTest('F-09 first upload with clientUploadId creates exactly one book (201)', async () => {
    const before = createdBookCount;
    const res = await uploadWithId(idA);
    const json: any = await res.json();
    assert(res.status === 201, `Expected 201, got ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
    firstBookId = json.data.book.id;
    assert(createdBookCount === before + 1, 'Expected exactly one book created');
  });

  await runTest('F-09 retry with the same clientUploadId returns the existing book and creates none', async () => {
    const before = createdBookCount;
    const filesBefore = filesInUploadDir();
    const res = await uploadWithId(idA);
    const json: any = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.deduplicated === true && json.data.book.id === firstBookId, 'Expected the original book');
    assert(createdBookCount === before, 'Retry must not create a new book');
    const added = [...filesInUploadDir()].filter((f) => !filesBefore.has(f));
    assert(added.length === 0, `Duplicate upload left files on disk: ${added.join(', ')}`);
  });

  await runTest('F-09 upload-status reports completed with the book for the owner', async () => {
    const s = await statusOf(idA);
    assert(s.http === 200 && s.json.data.status === 'completed' && s.json.data.book.id === firstBookId, JSON.stringify(s.json));
  });

  await runTest('F-09 upload-status is scoped per user (other user sees unknown)', async () => {
    const s = await statusOf(idA, 'u-other');
    assert(s.http === 200 && s.json.data.status === 'unknown', JSON.stringify(s.json));
  });

  await runTest('F-09 upload-status rejects malformed ids (400)', async () => {
    const s = await statusOf('bad');
    assert(s.http === 400, `Expected 400, got ${s.http}`);
  });

  await runTest('F-09 concurrent retry while first attempt is processing gets 409 and creates nothing', async () => {
    const idB = `test-${crypto.randomUUID()}`;
    createDelayMs = 800;
    const before = createdBookCount;
    const first = uploadWithId(idB);
    await new Promise((r) => setTimeout(r, 300));
    const filesBefore = filesInUploadDir();
    const retry = await uploadWithId(idB);
    assert(retry.status === 409, `Expected 409, got ${retry.status}`);
    const mid = await statusOf(idB);
    assert(mid.json.data.status === 'processing', `Expected processing, got ${mid.json.data.status}`);
    const firstRes = await first;
    createDelayMs = 0;
    assert(firstRes.status === 201, `First attempt expected 201, got ${firstRes.status}`);
    assert(createdBookCount === before + 1, `Expected one book, got ${createdBookCount - before}`);
    const added = [...filesInUploadDir()].filter((f) => !filesBefore.has(f));
    assert(added.length <= 1, `Rejected retry left files on disk: ${added.join(', ')}`); // only the first attempt's file may persist
  });

  await runTest('F-09 a failed attempt does not lock its id (retry with valid file succeeds)', async () => {
    const idC = `test-${crypto.randomUUID()}`;
    const bad = await uploadWithId(idC, 'not a pdf');
    assert(bad.status === 400, `Expected 400, got ${bad.status}`);
    const s = await statusOf(idC);
    assert(s.json.data.status === 'failed', `Expected failed, got ${s.json.data.status}`);
    const good = await uploadWithId(idC);
    assert(good.status === 201, `Expected 201, got ${good.status}`);
  });

  await runTest('F-09 uploads without clientUploadId keep working (backwards compatible)', async () => {
    const res = await uploadWithId(null);
    assert(res.status === 201, `Expected 201, got ${res.status}`);
  });

  // ---------- CORE: upload -> persist -> read -> extract -> AI (stubbed persistence) ----------
  const MARKER = 'Lanterns drift over the quiet harbor at dawn';
  const corePdf = buildTextPdf(`Chapter 1: Harbor Lights. ${MARKER}. The keeper counts every boat that returns.`);
  const coreUpload = async (extra: Record<string, string> = {}, content: Buffer | string = corePdf, filename = 'harbor.pdf', userId = 'u-owner') => {
    const fd = new FormData();
    fd.append('title', 'Harbor Lights');
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    fd.append('file', new Blob([content], { type: 'application/pdf' }), filename);
    return fetch(`${baseUrl}/api/books/upload`, { method: 'POST', headers: auth(userId), body: fd });
  };

  let coreBookId = '';
  await runTest('CORE upload: valid PDF -> 201 with persisted id, READY, owner set, stored file on disk', async () => {
    const res = await coreUpload();
    const text = await res.text();
    const json: any = JSON.parse(text);
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    coreBookId = json.data.book.id;
    assert(Boolean(coreBookId), 'book id missing');
    assert(json.data.book.processingStatus === 'READY' && json.data.book.isScanned === false, 'expected READY text book');
    assert(lastCreateData.uploadedBy === 'u-owner', 'owner not persisted');
    assert(/^\/uploads\/book-\d+-[0-9a-f]{24}\.pdf$/.test(lastCreateData.fileUrl), `unsafe/unexpected storage name ${lastCreateData.fileUrl}`);
    assert(fs.existsSync(path.join(TMP_UPLOAD_DIR, path.basename(lastCreateData.fileUrl))), 'stored PDF missing on disk');
    assert(lastCreateData.visibility === 'PRIVATE' && lastCreateData.status === 'APPROVED', 'default must be PRIVATE/APPROVED');
    assert(!text.includes(TMP_UPLOAD_DIR) && !/[A-Za-z]:\\\\/.test(text), 'filesystem path leaked in response');
  });

  await runTest('CORE extraction: persisted content blocks contain the PDF text', async () => {
    const blocks = (lastCreateData.chapters?.create || []).flatMap((c: any) => c.contentBlocks.create.map((b: any) => b.text));
    assert(blocks.some((t: string) => t.includes(MARKER)), `marker not in blocks: ${JSON.stringify(blocks).slice(0, 200)}`);
  });

  await runTest('CORE read: owner streams the exact stored PDF (application/pdf, private no-store)', async () => {
    const res = await fetch(`${baseUrl}/api/books/${coreBookId}/file`, { headers: auth('u-owner') });
    const body = Buffer.from(await res.arrayBuffer());
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert((res.headers.get('content-type') || '').startsWith('application/pdf'), `content-type ${res.headers.get('content-type')}`);
    assert((res.headers.get('cache-control') || '').includes('no-store'), 'expected no-store');
    assert(body.equals(corePdf), 'streamed bytes differ from uploaded PDF');
  });

  await runTest('CORE read: HTTP Range returns 206 with Content-Range (pdf.js incremental loading)', async () => {
    const res = await fetch(`${baseUrl}/api/books/${coreBookId}/file`, { headers: { ...auth('u-owner'), Range: 'bytes=0-7' } });
    const body = Buffer.from(await res.arrayBuffer());
    assert(res.status === 206, `Expected 206, got ${res.status}`);
    assert((res.headers.get('content-range') || '').startsWith('bytes 0-7/'), `content-range ${res.headers.get('content-range')}`);
    assert(body.toString('latin1') === '%PDF-1.4', 'range body mismatch');
  });

  await runTest('CORE read: other user and guest are rejected for the new private PDF (403)', async () => {
    const other = await fetch(`${baseUrl}/api/books/${coreBookId}/file`, { headers: auth('u-other') });
    const guest = await fetch(`${baseUrl}/api/books/${coreBookId}/file`);
    assert(other.status === 403 && guest.status === 403, `other=${other.status} guest=${guest.status}`);
  });

  await runTest('CORE read: stored file is not reachable through static /uploads', async () => {
    const res = await fetch(`${baseUrl}${lastCreateData.fileUrl}`);
    assert(res.status === 404, `Expected 404, got ${res.status}`);
  });

  await runTest('CORE reader: GET /api/reader/:id returns what the PDF reader needs (file + processing state)', async () => {
    const prevNoteFindMany = (prisma as any).note.findMany;
    (prisma as any).bookmark.findMany = async () => [];
    (prisma as any).note.findMany = async () => [];
    (prisma as any).readingProgress.findUnique = async () => null;
    try {
      const res = await fetch(`${baseUrl}/api/reader/${coreBookId}`, { headers: auth('u-owner') });
      const json: any = await res.json();
      assert(res.status === 200, `Expected 200, got ${res.status}`);
      const b = json.data.book;
      assert(b.hasFile === true && b.fileStreamUrl === `/api/books/${coreBookId}/file`, `file fields: ${JSON.stringify({ hasFile: b.hasFile, fileStreamUrl: b.fileStreamUrl })}`);
      assert(b.processingStatus === 'READY' && b.isScanned === false, 'processing state missing');
      const guest = await fetch(`${baseUrl}/api/reader/${coreBookId}`);
      assert(guest.status === 403, `guest expected 403, got ${guest.status}`);
    } finally {
      (prisma as any).note.findMany = prevNoteFindMany;
    }
  });

  await runTest('CORE progress: POST /api/reader/:id/progress saves frontend field names (chapterId/pageNumber)', async () => {
    let saved: any = null;
    (prisma as any).readingProgress.upsert = async ({ update }: any) => { saved = update; return { ...update, id: 'rp-1' }; };
    const ch = BOOKS[coreBookId].__chapters[0];
    const res = await fetch(`${baseUrl}/api/reader/${coreBookId}/progress`, {
      method: 'POST',
      headers: { ...auth('u-owner'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapterId: ch.id, contentBlockId: ch.contentBlocks[0].id, pageNumber: 3, progressPercentage: 42 })
    });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    // The reader frontend uses chapterId/contentBlockId/pageNumber; they must map to the DB columns.
    assert(saved?.currentPage === 3, `currentPage not saved: ${JSON.stringify(saved)}`);
    assert(saved?.currentChapterId === ch.id, `currentChapterId not saved: ${JSON.stringify(saved)}`);
    assert(saved?.currentContentBlockId === ch.contentBlocks[0].id, `currentContentBlockId not saved: ${JSON.stringify(saved)}`);
    assert(saved?.progressPercentage === 42, `progressPercentage not saved: ${JSON.stringify(saved)}`);
  });

  await runTest('CORE progress: the book-progress endpoint (current* field names) still works', async () => {
    let saved: any = null;
    (prisma as any).readingProgress.upsert = async ({ update }: any) => { saved = update; return { ...update, id: 'rp-2' }; };
    const res = await fetch(`${baseUrl}/api/books/${coreBookId}/progress`, {
      method: 'PUT',
      headers: { ...auth('u-owner'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentChapterId: 'c1', currentPage: 5, progressPercentage: 50 })
    });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(saved?.currentPage === 5 && saved?.progressPercentage === 50, `not saved: ${JSON.stringify(saved)}`);
  });

  // ---- AI contract: a real AI result or a typed error, never substitute content ----
  const summaryWrites: any[] = [];
  const chatWrites: any[] = [];
  (prisma as any).summary.create = async ({ data }: any) => { summaryWrites.push(data); return { id: `sum-${summaryWrites.length}`, createdAt: new Date(), ...data }; };
  (prisma as any).aIChat.create = async ({ data }: any) => { chatWrites.push(data); return data; };

  // ---- Gemini error classification (no key or provider text may leak) ----
  const { classifyGeminiError, redactKeys } = await import('../src/services/gemini.util');
  await runTest('GEMINI errors: each failure class maps to its own code and HTTP status', async () => {
    const cases: [any, string, number][] = [
      [{ status: 400, message: 'API key not valid. Please pass a valid API key.', errorDetails: [{ reason: 'API_KEY_INVALID' }] }, 'AI_INVALID_KEY', 503],
      [{ status: 403, message: 'Permission denied' }, 'AI_PERMISSION_DENIED', 503],
      [{ status: 404, message: 'models/x is not found' }, 'AI_MODEL_UNAVAILABLE', 503],
      [{ status: 429, message: 'You exceeded your current quota, please check your plan and billing details.' }, 'AI_QUOTA_EXCEEDED', 429],
      [{ status: 429, message: 'Resource has been exhausted' }, 'AI_RATE_LIMITED', 429],
      // Real free-tier body (2026-11-20): per-day quota id AND a RetryInfo delay of ~13 h -> quota, not a rate limit.
      [{ status: 429, message: 'You exceeded your current quota, please check your plan and billing details. Generate content requests per day limit exceeded on Free Tier. Please retry in 13h11m49s.',
        errorDetails: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }, { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '47509s' }] }, 'AI_QUOTA_EXCEEDED', 429],
      [{ status: 429, message: 'Resource has been exhausted (e.g. check quota).',
        errorDetails: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] }, { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '31s' }] }, 'AI_RATE_LIMITED', 429],
      [{ status: 401, message: 'Request had invalid authentication credentials. UNAUTHENTICATED' }, 'AI_INVALID_KEY', 503],
      // The distinct server failures are no longer one "temporarily unavailable" message.
      [{ status: 503, message: '[503 Service Unavailable] The model is overloaded. Please try again later. UNAVAILABLE' }, 'AI_OVERLOADED', 503],
      [{ status: 500, message: '[500 Internal Server Error] An internal error has occurred. INTERNAL' }, 'AI_SERVICE_UNAVAILABLE', 502],
      [{ status: 504, message: '[504 Gateway Timeout] Deadline exceeded. DEADLINE_EXCEEDED' }, 'AI_TIMEOUT', 504],
      [{ name: 'AbortError', message: 'This operation was aborted' }, 'AI_TIMEOUT', 504],
      [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }), 'AI_NETWORK_ERROR', 503],
      // What the SDK reported for book "fs" on 2026-11-26: undici's 300 s headers timeout, cause appended by config/http.ts.
      [{ name: 'GoogleGenerativeAIError', message: '[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/m:generateContent: fetch failed (UND_ERR_HEADERS_TIMEOUT: Headers Timeout Error)' }, 'AI_TIMEOUT', 504],
      [{ name: 'GoogleGenerativeAIError', message: 'Error fetching from https://x: fetch failed (ECONNRESET: read ECONNRESET)' }, 'AI_NETWORK_ERROR', 503],
      [{ status: 400, message: 'Invalid JSON payload' }, 'AI_BAD_REQUEST', 502],
      [new SyntaxError('Unexpected token < in JSON'), 'AI_INVALID_RESPONSE', 502],
    ];
    for (const [err, code, status] of cases) {
      const c = classifyGeminiError(err, 'test');
      assert(c.code === code && c.statusCode === status, `${JSON.stringify(err).slice(0, 60)} -> ${c.code}/${c.statusCode}, expected ${code}/${status}`);
    }
    // Server-only diagnostics keep the provider's HTTP status and status word (never a key).
    const d = classifyGeminiError({ status: 503, message: 'The model is overloaded. UNAVAILABLE key=AIzaSECRETSECRET0000' }, 'test');
    assert(d.httpStatus === 503 && d.providerStatus === 'UNAVAILABLE' && !String(d.providerMessage).includes('AIza'), JSON.stringify(d));
  });
  await runTest('GEMINI errors: messages never contain API keys or raw provider text', async () => {
    const key = 'AIzaSyD-1234567890abcdefghijklmnopqrstu';
    const c = classifyGeminiError({ status: 400, message: `API key not valid: ${key}` }, 'test');
    assert(!c.message.includes(key) && !c.detail.includes(key), 'key leaked');
    assert(redactKeys(`url?key=${key}&x=1`) === 'url?key=[redacted]&x=1', redactKeys(`url?key=${key}&x=1`));
    const newKey = 'AQ.Ab8RN6Lq-example_new_format_key_0123456789xyz';
    assert(!redactKeys(`key ${newKey} end`).includes('Ab8RN6'), 'new-format AQ. key not redacted');
  });

  // ---- Q&A retrieval and citation checks ----
  const { chunkPage, rankChunks, verifyCitations, tokenize } = await import('../src/services/retrieval.service');
  await runTest('RETRIEVAL: long pages are chunked with overlap; every chunk keeps its page number', async () => {
    const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} about the harbor and its lighthouse.`).join(' ');
    const chunks = chunkPage(long, 400, 80);
    assert(chunks.length > 3 && chunks.every((c) => c.length <= 400), `${chunks.length} chunks`);
    const joined = chunks.join(' ');
    assert(joined.includes('Sentence number 0') && joined.includes('Sentence number 39'), 'text lost while chunking');
  });
  await runTest('RETRIEVAL: BM25 ranks the passage with the query terms first; stopwords (id+en) ignored', async () => {
    const chunks = [
      { pageNumber: 1, chapterTitle: 'A', text: 'Yang dan di ke dari untuk dengan pada dalam adalah the and of.' },
      { pageNumber: 7, chapterTitle: 'B', text: 'Penjaga mercusuar bernama Arvid Lund menjaga lampu setiap malam.' },
      { pageNumber: 9, chapterTitle: 'C', text: 'The harbor council bans copper lanterns.' },
    ];
    const r = rankChunks(chunks, 'Siapa nama penjaga mercusuar itu?').sort((a, b) => b.score - a.score);
    assert(r[0].pageNumber === 7 && r[0].score > 0, `top page ${r[0].pageNumber}`);
    assert(r.find((c) => c.pageNumber === 1)!.score === 0, 'stopword-only chunk must not match');
    assert(tokenize('Yang dan the OF').length === 0, 'stopwords removed');
  });
  await runTest('CITATIONS: page references not in the retrieved context are removed, valid ones kept', async () => {
    const v = verifyCitations('Arvid keeps the light (p. 3) and owns a boat (p. 999). See also (hal. 3, 12).', [3, 18]);
    assert(v.answer === 'Arvid keeps the light (p. 3) and owns a boat. See also (p. 3).', v.answer);
    assert(JSON.stringify(v.pages) === '[3]' && JSON.stringify(v.removed) === '[12,999]', JSON.stringify(v));
  });

  // ---- Narration (generated audio) helpers ----
  const { wavFromPcm, chunkForSpeech, summaryDisplayText, narrationHash } = await import('../src/services/narration.service');
  await runTest('NARRATION: WAV header is valid 16-bit mono 24 kHz PCM around the samples', async () => {
    const pcm = Buffer.alloc(48000); // 1 s of silence
    const wav = wavFromPcm(pcm);
    assert(wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE' && wav.toString('ascii', 36, 40) === 'data', 'chunk ids');
    assert(wav.readUInt32LE(4) === 36 + pcm.length && wav.readUInt32LE(40) === pcm.length, 'sizes');
    assert(wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === 24000 && wav.readUInt16LE(34) === 16, 'format');
  });
  await runTest('NARRATION: long summaries are chunked at sentence boundaries, nothing lost', async () => {
    const text = Array.from({ length: 60 }, (_, i) => `Kalimat ringkasan nomor ${i} tentang pelabuhan.`).join(' ');
    const chunks = chunkForSpeech(text, 300);
    assert(chunks.length > 5 && chunks.every((c) => c.length <= 300), `${chunks.length} chunks`);
    assert(chunks.join(' ').replace(/\s+/g, ' ') === text, 'text changed while chunking');
  });
  await runTest('NARRATION: reads exactly the AI summary text; a changed summary gets a new cache key', async () => {
    const t = summaryDisplayText({ quickOverview: 'Overview.', mainIdeas: ['Idea one'], keyTakeaways: [], importantConcepts: [{ title: 'T', explanation: 'E' }] });
    assert(t === 'Overview.\n\nMain ideas\n• Idea one\n\nImportant concepts\n• T: E', JSON.stringify(t));
    assert(summaryDisplayText({ quickOverview: '' }) === null && summaryDisplayText(null) === null, 'empty summary -> null');
    assert(narrationHash('a') !== narrationHash('b') && narrationHash('a') === narrationHash('a') && /^[0-9a-f]{32}$/.test(narrationHash('a')), 'hash');
  });

  // ---- Page-level OCR rules (book_pages) ----
  const { classifyPages, contiguousBatches, legacyOcrRanges, normalizePageText } = await import('../src/services/ocr.service');
  await runTest('OCR pages: text-layer pages are DONE, textless pages PENDING (only those get OCR)', async () => {
    const rows = classifyPages(5, new Map([[1, 120], [2, 5], [4, 300]]), []);
    const st = rows.map((r) => `${r.pageNumber}:${r.status}${r.source ? '/' + r.source : ''}`).join(' ');
    assert(st === '1:DONE/TEXT_LAYER 2:PENDING 3:PENDING 4:DONE/TEXT_LAYER 5:PENDING', st);
  });
  await runTest('OCR pages: legacy "Pages X–Y" batches count as processed (blank -> EMPTY, never re-OCR)', async () => {
    const legacy = legacyOcrRanges(['Pages 1–3', 'Chapter 1', 'Pages 4-4']);
    assert(JSON.stringify(legacy) === JSON.stringify([{ from: 1, to: 3 }, { from: 4, to: 4 }]), JSON.stringify(legacy));
    const st = classifyPages(5, new Map([[1, 80], [2, 60]]), legacy).map((r) => `${r.status}${r.source ? '/' + r.source : ''}`).join(' ');
    assert(st === 'DONE/OCR DONE/OCR EMPTY/OCR EMPTY/OCR PENDING', st);
  });
  await runTest('OCR batches: contiguous runs, capped size, gaps split', async () => {
    const b = contiguousBatches([7, 1, 2, 3, 5, 6, 12], 3).map((x) => `${x.from}-${x.to}`).join(',');
    assert(b === '1-3,5-7,12-12', b);
  });
  await runTest('OCR text: line breaks and hyphenation normalized, nothing added', async () => {
    const raw = 'Kebun apel di Desa Vel-\nmont\n\nmenghasilkan  buah\f';
    assert(normalizePageText(raw) === 'Kebun apel di Desa Velmont menghasilkan buah', normalizePageText(raw));
    assert(normalizePageText('   \n \f') === '', 'blank stays blank');
  });

  await runTest('CORE AI: no GEMINI_API_KEY -> book summary is 503 AI_NOT_CONFIGURED, no content, nothing cached', async () => {
    const before = summaryWrites.length;
    const res = await fetch(`${baseUrl}/api/ai/summarize/book/${coreBookId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
    const text = await res.text();
    const json: any = JSON.parse(text);
    assert(res.status === 503 && json.error === 'AI_NOT_CONFIGURED', `Expected 503 AI_NOT_CONFIGURED, got ${res.status} ${json.error}`);
    assert(/GEMINI_API_KEY/.test(json.message), 'message must name the missing variable');
    assert(!text.includes('Lanterns drift') && !json.data, 'no summary content may be returned without AI');
    assert(summaryWrites.length === before, 'nothing may be cached');
  });

  await runTest('CORE AI: no GEMINI_API_KEY -> chapter summary is 503 AI_NOT_CONFIGURED', async () => {
    const chapterId = BOOKS[coreBookId].__chapters[0].id;
    const res = await fetch(`${baseUrl}/api/ai/summarize/chapter/${chapterId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
    const json: any = await res.json();
    assert(res.status === 503 && json.error === 'AI_NOT_CONFIGURED', `Expected 503, got ${res.status} ${json.error}`);
  });

  await runTest('CORE AI: no GEMINI_API_KEY -> Q&A is 503 (no passage posing as an answer, no history row); other user 403', async () => {
    const ask = (userId: string) =>
      fetch(`${baseUrl}/api/ai/ask/${coreBookId}`, {
        method: 'POST',
        headers: { ...auth(userId), 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'What drifts over the harbor?' })
      });
    const before = chatWrites.length;
    const own = await ask('u-owner');
    const ownText = await own.text();
    assert(own.status === 503 && JSON.parse(ownText).error === 'AI_NOT_CONFIGURED', `owner expected 503, got ${own.status}`);
    assert(!ownText.includes('Lanterns drift'), 'book passage returned as an answer');
    assert(chatWrites.length === before, 'no Q&A history may be saved without an AI answer');
    const other = await ask('u-other');
    assert(other.status === 403, `other user expected 403, got ${other.status}`);
  });

  // ---- Full-book summary coverage (no sampling) ----
  const { chunkPagesForSummary, SUMMARY_CHUNK_CHARS, SUMMARY_REDUCE_GROUP } = await import('../src/services/ai.service');
  await runTest('SUMMARY parts: every page of a 633-page book is in exactly one bounded part, in order, nothing lost', async () => {
    const pages = Array.from({ length: 633 }, (_, i) => ({ pageNumber: i + 1, text: `Halaman ${i + 1} isi ` + 'kata '.repeat(340) }));
    const parts = chunkPagesForSummary(pages);
    assert(parts.length > 12, `expected more than the old 12-part cap, got ${parts.length}`);
    assert(parts.every((c) => c.text.length <= SUMMARY_CHUNK_CHARS), 'part too long');
    const joined = parts.map((c) => c.text).join(' ');
    for (const n of [1, 2, 300, 632, 633]) assert(joined.includes(`[p. ${n}] Halaman ${n} isi`), `page ${n} missing`);
    assert(parts[0].fromPage === 1 && parts[parts.length - 1].toPage === 633, 'page range');
    for (let i = 1; i < parts.length; i++) assert(parts[i].fromPage >= parts[i - 1].toPage, 'parts out of order');
  });

  // Stubbed Gemini client (in-process, no network, no cost): proves what is sent and what is kept.
  const { aiService } = await import('../src/services/ai.service');
  const { ENV } = await import('../src/config/env');
  const prompts: string[] = [];
  let providerMode: 'ok' | 'fail' = 'ok';
  const fakeGenAI = {
    getGenerativeModel: () => ({
      generateContent: async (prompt: string) => {
        prompts.push(prompt);
        if (providerMode === 'fail') throw Object.assign(new Error('You exceeded your current quota, please check your plan and billing details. key=AIzaSECRETSECRET0000'), { status: 429 });
        const isCombine = prompt.includes('Combine these partial summaries');
        const isQa = prompt.includes('Question:');
        // Like a model that follows the prompt: restates the given text and cites its pages.
        const cite = (s: string) => [...s.matchAll(/\[p\. (\d+)\] ([^[]{1,160})/g)].slice(0, 3).map((m) => `${m[2].trim().replace(/[.!?]*$/, '')} (p. ${m[1]}).`).join(' ');
        const partials = [...prompt.matchAll(/\[Pages \d+-\d+\] ([^\n]+)/g)].map((m) => m[1]);
        const text = isCombine
          ? JSON.stringify({ quickOverview: partials[0], mainIdeas: partials.slice(0, 3), keyTakeaways: partials.slice(-1), importantConcepts: [{ title: 't', explanation: partials[0] }] })
          : isQa ? 'Lanterns drift over the harbor (p. 1).'
            : prompt.startsWith('Merge these') ? partials.join(' ') : cite(prompt.split('\n\n').slice(1).join(' '));
        return { response: { text: () => text } };
      }
    })
  };
  const withFakeGemini = async (fn: () => Promise<void>) => {
    const prevKey = ENV.GEMINI_API_KEY;
    const prevClient = (aiService as any).genAI;
    const prevInput = ENV.SUMMARY_INPUT;
    (ENV as any).GEMINI_API_KEY = 'test-fake-key';
    (ENV as any).SUMMARY_INPUT = 'text'; // the stub has no Files API: never upload a PDF anywhere from this suite
    (aiService as any).genAI = fakeGenAI;
    try { await fn(); } finally { (ENV as any).GEMINI_API_KEY = prevKey; (ENV as any).SUMMARY_INPUT = prevInput; (aiService as any).genAI = prevClient; providerMode = 'ok'; }
  };

  await runTest('CORE AI (stubbed Gemini): full-book summary prompts contain THIS book text; result tagged ai and cached for user+book', async () => {
    await withFakeGemini(async () => {
      prompts.length = 0;
      const before = summaryWrites.length;
      const res = await fetch(`${baseUrl}/api/ai/summarize/book/${coreBookId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
      const json: any = await res.json();
      assert(res.status === 200, `Expected 200, got ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
      assert(json.data.source === 'ai' && /Lanterns drift/.test(json.data.quickOverview), `AI result must pass through: ${json.data.quickOverview}`);
      assert(json.data.input === 'text' && json.data.grounding?.method === 'text' && json.data.grounding.citedPages.length >= 1, `grounding: ${JSON.stringify(json.data.grounding)}`);
      const chunkPrompts = prompts.filter((p) => !p.includes('Combine these partial summaries'));
      assert(chunkPrompts.length >= 1 && chunkPrompts.every((p) => p.length < SUMMARY_CHUNK_CHARS + 1000), 'bounded chunks expected');
      assert(chunkPrompts.some((p) => p.includes('Lanterns drift')), 'book text not sent to the model');
      assert(!prompts.some((p) => p.includes(SECRET_TEXT)), 'another book leaked into the prompt');
      assert(prompts.some((p) => p.includes('Combine these partial summaries')), 'no combine (reduce) step');
      const saved = summaryWrites.slice(before).filter((w) => w.summaryType === 'book');
      assert(saved.length === 1 && saved[0].bookId === coreBookId && saved[0].userId === 'u-owner', `cache row: ${JSON.stringify(saved)}`);
      assert(json.data.coverage && json.data.coverage.parts >= 1 && json.data.coverage.fromPage >= 1, `coverage: ${JSON.stringify(json.data.coverage)}`);
    });
  });

  await runTest('CORE AI (stubbed Gemini): Q&A prompt has page-referenced passages of this book only; answer saved', async () => {
    await withFakeGemini(async () => {
      prompts.length = 0;
      const before = chatWrites.length;
      const res = await fetch(`${baseUrl}/api/ai/ask/${coreBookId}`, {
        method: 'POST', headers: { ...auth('u-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'What drifts over the harbor?' })
      });
      const json: any = await res.json();
      assert(res.status === 200 && json.data.answer.includes('(p. 1)'), `answer: ${JSON.stringify(json).slice(0, 200)}`);
      assert(prompts.length === 1 && /\[Page \d+\]/.test(prompts[0]) && prompts[0].includes('Lanterns drift'), 'page-referenced book passages expected');
      assert(!prompts[0].includes(SECRET_TEXT), 'another book leaked into the Q&A prompt');
      assert(chatWrites.length === before + 1 && chatWrites[chatWrites.length - 1].userId === 'u-owner', 'Q&A history row expected');
    });
  });

  await runTest('CORE AI (stubbed Gemini): quota failure -> 429 AI_QUOTA_EXCEEDED, no key/provider text leaked, nothing cached', async () => {
    await withFakeGemini(async () => {
      providerMode = 'fail';
      const before = summaryWrites.length;
      const res = await fetch(`${baseUrl}/api/ai/summarize/book/${coreBookId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
      const text = await res.text();
      assert(res.status === 429 && JSON.parse(text).error === 'AI_QUOTA_EXCEEDED', `Expected 429 AI_QUOTA_EXCEEDED, got ${res.status} ${text.slice(0, 120)}`);
      assert(/quota/i.test(text) && !text.includes('AIza') && !text.includes('billing details'), `sanitized message expected: ${text}`);
      assert(summaryWrites.length === before, 'a failed generation must not be cached');
    });
  });

  // A long book through the real service (prisma rows stubbed, Gemini stubbed).
  const bigBookId = 'book-big-633';
  const bigPages = Array.from({ length: 633 }, (_, i) => ({ text: `Halaman ${i + 1}: ` + 'sejarah dunia yang disembunyikan '.repeat(70), pageNumber: i + 1 }));
  const bigBook = { id: bigBookId, title: 'Buku Besar', author: 'A', isScanned: true, processingStatus: 'READY', chapters: [{ id: 'bc1', chapterNumber: 1, title: 'Pages 1–633', contentBlocks: bigPages }] };
  const withBigBook = async (fn: () => Promise<void>) => {
    const prevFind = prisma.book.findUnique;
    const prevMany = (prisma as any).summary.findMany;
    const prevFirst = prisma.summary.findFirst;
    (prisma as any).book.findUnique = async (args: any) => (args?.where?.id === bigBookId ? bigBook : prevFind(args));
    (prisma as any).summary.findMany = async ({ where }: any) => summaryWrites.filter((w) => w.bookId === where.bookId && w.summaryType === where.summaryType).map((w) => ({ content: w.content }));
    (prisma as any).summary.findFirst = async () => null;
    try { await fn(); } finally { (prisma as any).book.findUnique = prevFind; (prisma as any).summary.findMany = prevMany; (prisma as any).summary.findFirst = prevFirst; }
  };

  await runTest('SUMMARY (stubbed Gemini): a 633-page book is summarized from ALL its parts, merged hierarchically, parts stored', async () => {
    await withBigBook(() => withFakeGemini(async () => {
      prompts.length = 0;
      const before = summaryWrites.length;
      const r = await aiService.summarizeBook(bigBookId, 'u-owner', true);
      const partPrompts = prompts.filter((p) => p.startsWith('Summarize part '));
      const expected = chunkPagesForSummary(bigPages).length;
      assert(partPrompts.length === expected && expected > SUMMARY_REDUCE_GROUP, `${partPrompts.length} part prompts, expected ${expected}`);
      for (const n of [1, 317, 633]) assert(partPrompts.some((p) => p.includes(`[p. ${n}] Halaman ${n}:`)), `page ${n} never sent`);
      assert(prompts.some((p) => p.startsWith('Merge these consecutive section summaries')), 'no hierarchical merge step');
      assert(r.source === 'ai' && r.coverage?.fromPage === 1 && r.coverage?.toPage === 633 && r.coverage?.pagesWithText === 633, JSON.stringify(r.coverage));
      const stored = summaryWrites.slice(before).filter((w) => w.summaryType === 'book-part');
      assert(stored.length === expected && stored.every((w) => w.bookId === bigBookId), `${stored.length} stored parts`);
    }));
  });

  await runTest('SUMMARY (stubbed Gemini): regenerating reuses stored parts (no new part requests), only the combine runs again', async () => {
    await withBigBook(() => withFakeGemini(async () => {
      prompts.length = 0;
      const r = await aiService.summarizeBook(bigBookId, 'u-owner', true);
      assert(prompts.filter((p) => p.startsWith('Summarize part ')).length === 0, `parts re-requested: ${prompts.length}`);
      assert(prompts.some((p) => p.includes('Combine these partial summaries')) && r.source === 'ai', 'combine step expected');
    }));
  });

  await runTest('SUMMARY (stubbed Gemini): a per-minute rate limit is waited out and retried; the summary still completes', async () => {
    await withFakeGemini(async () => {
      let failed = 0;
      const realGet = fakeGenAI.getGenerativeModel;
      (fakeGenAI as any).getGenerativeModel = () => {
        const m = realGet();
        return { generateContent: async (prompt: string) => {
          if (failed === 0) { failed++; throw Object.assign(new Error('Resource has been exhausted'), { status: 429, errorDetails: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1s' }] }); }
          return m.generateContent(prompt);
        } };
      };
      try {
        const res = await fetch(`${baseUrl}/api/ai/summarize/book/${coreBookId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
        const json: any = await res.json();
        assert(res.status === 200 && json.data.source === 'ai' && failed === 1, `got ${res.status} ${JSON.stringify(json).slice(0, 160)}`);
      } finally { (fakeGenAI as any).getGenerativeModel = realGet; }
    });
  });

  await runTest('SUMMARY grounding (stubbed Gemini): a generic summary from title/author only is rejected (502, retried once), nothing saved', async () => {
    await withFakeGemini(async () => {
      const realGet = fakeGenAI.getGenerativeModel;
      const generic = JSON.stringify({
        quickOverview: 'This book presents a comprehensive examination of its core themes, connecting historical wisdom with modern understanding.',
        mainIdeas: ['The author explores foundational principles that shape understanding (p. 1).', 'Key arguments are presented through detailed analysis and reflection (p. 1).'],
        keyTakeaways: ['Small consistent reading habits yield profound intellectual compounding (p. 1).'],
        importantConcepts: [{ title: 'Core Philosophy', explanation: 'The central thesis as articulated by the author (p. 1).' }]
      });
      const finals: string[] = [];
      (fakeGenAI as any).getGenerativeModel = () => {
        const m = realGet();
        return { generateContent: async (prompt: string) => {
          if (prompt.includes('Combine these partial summaries')) { finals.push(prompt); return { response: { text: () => generic } }; }
          return m.generateContent(prompt);
        } };
      };
      try {
        const before = summaryWrites.filter((w) => w.summaryType === 'book').length;
        const res = await fetch(`${baseUrl}/api/ai/summarize/book/${coreBookId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
        const json: any = await res.json();
        assert(res.status === 502 && json.error === 'AI_UNGROUNDED_SUMMARY', `got ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
        assert(finals.length === 2 && /previous attempt was rejected/.test(finals[1]), `expected one retry with the reason, got ${finals.length}`);
        assert(summaryWrites.filter((w) => w.summaryType === 'book').length === before, 'a rejected summary must not be saved');
        assert(!/compounding/.test(JSON.stringify(json)), 'generic text must not reach the client');
      } finally { (fakeGenAI as any).getGenerativeModel = realGet; }
    });
  });

  await runTest('SUMMARY grounding: real sentences pass; the same sentences citing other pages fail; invalid pages are removed', async () => {
    const { checkSummaryGrounding } = await import('../src/services/summary-grounding');
    const topics = ['lighthouse keeper Arvid polishes brass lenses', 'fishermen mend herring nets beside smokehouses', 'glacier meltwater floods copper mines', 'orchard beekeepers harvest heather honey', 'astronomers chart comet Vellamo orbit', 'weavers dye indigo tapestries'];
    const pageTexts = new Map<number, string>();
    // Each page has its own names (like a real book), plus words shared by many pages.
    const name = (n: number) => `${'bcdfgklmnprstvz'[n % 15]}${'aeiou'[n % 5]}${'bcdfgklmnprstvz'[Math.floor(n / 15) % 15]}${'aeiou'[Math.floor(n / 5) % 5]}ran`;
    for (let n = 1; n <= 60; n++) pageTexts.set(n, `Halaman ${n} bercerita bahwa ${name(n)} dan ${name(n)}ika ${topics[n % topics.length]}.`);
    const s = (n: number) => `${pageTexts.get(n)!.replace(/\.$/, '')} (p. ${n}).`;
    // Cites pages from the start to the end of the book (a whole-book summary).
    const good = { quickOverview: s(5), mainIdeas: [s(12), s(25), s(38)], keyTakeaways: [s(50)], importantConcepts: [{ title: 't', explanation: s(56) }] };
    const opts = { pageTexts, totalPages: 60, title: 'Hai', author: 'dnbs' };
    const ok = checkSummaryGrounding(good as any, opts);
    assert(ok.ok && ok.report.supportedCitedSentences === ok.report.citedSentences, `good summary rejected: ${ok.reason}`);
    const wrong = JSON.parse(JSON.stringify(good).replace(/\(p\. (\d+)\)/g, (_m, n) => `(p. ${Number(n) + 3})`));
    const bad = checkSummaryGrounding(wrong, opts);
    assert(!bad.ok && /cited statements/.test(bad.reason || ''), `wrong pages accepted: ${JSON.stringify(bad.report)}`);
    const extra = checkSummaryGrounding({ ...good, mainIdeas: [...good.mainIdeas, `${pageTexts.get(16)} (p. 700).`] } as any, opts);
    assert(extra.report.removedPages.includes(700) && !JSON.stringify(extra.summary).includes('700'), 'page 700 must be removed');
    // Only the first pages: not a summary of the whole book.
    const front = { quickOverview: s(10), mainIdeas: [s(11), s(12), s(13)], keyTakeaways: [s(14)], importantConcepts: [{ title: 't', explanation: s(15) }] };
    const partial = checkSummaryGrounding(front as any, opts);
    assert(!partial.ok && /whole book/.test(partial.reason || ''), `front-only summary accepted: ${partial.reason}`);
  });

  await runTest('SUMMARY grounding: partial OCR (20 of 633 pages) + PDF summary -> citations to pages without text are kept; cited OCR pages are checked', async () => {
    const { checkSummaryGrounding } = await import('../src/services/summary-grounding');
    const name = (n: number) => `${'bcdfgklmnprstvz'[n % 15]}${'aeiou'[n % 5]}${'bcdfgklmnprstvz'[Math.floor(n / 15) % 15]}${'aeiou'[Math.floor(n / 5) % 5]}ran`;
    const pageTexts = new Map<number, string>();
    for (let n = 1; n <= 20; n++) pageTexts.set(n, `Halaman ${n} menceritakan ${name(n)} yang membangun menara ${name(n)}ika.`);
    const opts = { pageTexts, totalPages: 633, title: 'fs', author: 'adkdkjei' };
    const fromOcr = (n: number) => `${pageTexts.get(n)!.replace(/\.$/, '')} (p. ${n}).`;
    const summary = {
      quickOverview: `${fromOcr(3)} Buku ini lalu membahas sejarah rahasia peradaban kuno (p. 212).`,
      chapters: [
        { title: 'Bab 1', summary: `${fromOcr(7)} ${fromOcr(9)}` },
        { title: 'Bab 12', summary: 'Kisah Osiris dan lentera (pp. 112, 128).' },
        { title: 'Penutup', summary: 'Penulis menutup dengan Ahriman (p. 600).' },
      ],
      importantConcepts: [{ title: 'Menara', explanation: fromOcr(12) }],
      importantDetails: ['Angka 3500 tahun disebut (p. 212).'],
      keyTakeaways: ['Sejarah ditulis ulang (p. 598).'],
      conclusion: 'Buku berakhir dengan nama pena penulis (p. 632).',
    };
    const r = checkSummaryGrounding(summary as any, opts);
    assert(r.ok, `rejected: ${r.reason} ${JSON.stringify(r.report)}`);
    assert(r.report.method === 'partial-text' && r.report.removedPages.length === 0, JSON.stringify(r.report));
    assert(r.report.citedPages.includes(600) && r.report.citedPages.includes(632) && JSON.stringify(r.summary).includes('(p. 600)'), 'citations beyond the OCR text must be kept');
    assert(r.summary.chapters!.length === 3 && r.summary.conclusion!.includes('(p. 632)') && r.summary.importantDetails!.length === 1, 'new sections kept');
    // The same summary claiming other OCR'd pages' content must fail the cited-statement check.
    const shifted = JSON.parse(JSON.stringify(summary).replace(/\(p\. (3|7|9|12)\)/g, (_m: string, n: string) => `(p. ${Number(n) + 5})`));
    const bad = checkSummaryGrounding(shifted, opts);
    assert(!bad.ok && /cited statements/.test(bad.reason || ''), `mismatched OCR citations accepted: ${JSON.stringify(bad.report)}`);
    // No chapter section and no legacy main ideas: incomplete.
    const noChapters = checkSummaryGrounding({ ...summary, chapters: [] } as any, opts);
    assert(!noChapters.ok && /incomplete/.test(noChapters.reason || ''), 'summary without chapters accepted');
    // Seen with real Gemini (2026-11-26): details and takeaways left empty -> rejected, so the one retry fills them.
    const noDetails = checkSummaryGrounding({ ...summary, importantDetails: [], keyTakeaways: [] } as any, opts);
    assert(!noDetails.ok && /importantDetails, keyTakeaways are empty/.test(noDetails.reason || ''), `empty sections accepted: ${noDetails.reason}`);
  });

  await runTest('SUMMARY display text: six sections for the new shape, legacy layout unchanged; speech text drops page citations', async () => {
    const { summaryDisplayText, speechTextOf } = await import('../src/services/narration.service');
    const t = summaryDisplayText({ quickOverview: 'Overview (p. 1).', chapters: [{ title: 'Bab 1', summary: 'Isi bab (pp. 2, 3).' }], importantConcepts: [{ title: 'K', explanation: 'E (p. 4).' }], importantDetails: ['D (p. 5).'], keyTakeaways: ['T (p. 6).'], conclusion: 'C (p. 7).' })!;
    const expected = 'Book overview\nOverview (p. 1).\n\nChapter-by-chapter summary\n• Bab 1: Isi bab (pp. 2, 3).\n\nKey concepts\n• K: E (p. 4).\n\nImportant details and examples\n• D (p. 5).\n\nKey takeaways\n• T (p. 6).\n\nConclusion\nC (p. 7).';
    assert(t === expected, JSON.stringify(t));
    const spoken = speechTextOf(t);
    assert(!/\(pp?\./.test(spoken) && spoken.includes('Isi bab.') && spoken.includes('Overview.'), JSON.stringify(spoken));
  });

  await runTest('SUMMARY (stubbed, slow Gemini): long job answers 202 with progress, keeps running, a later request gets the result', async () => {
    await withBigBook(() => withFakeGemini(async () => {
      const realGet = fakeGenAI.getGenerativeModel;
      (fakeGenAI as any).getGenerativeModel = () => {
        const m = realGet();
        return { generateContent: async (prompt: string) => { await new Promise((r) => setTimeout(r, 30)); return m.generateContent(prompt); } };
      };
      try {
        const first = await aiService.requestBookSummary(bigBookId, 'u-owner', true, 10);
        assert(first.state === 'running' && (first as any).progress.phase !== undefined, JSON.stringify(first));
        const joined = await aiService.requestBookSummary(bigBookId, 'u-owner', false, 10);
        assert(joined.state === 'running', 'second request must join the running job');
        let done: any = null;
        for (let i = 0; i < 200 && !done; i++) {
          const r = await aiService.requestBookSummary(bigBookId, 'u-owner', false, 50);
          if (r.state === 'done') done = r.summary;
        }
        assert(done && done.source === 'ai' && done.coverage.toPage === 633, 'result not delivered');
      } finally { (fakeGenAI as any).getGenerativeModel = realGet; }
    }));
  });

  // ---- Summary jobs (summary_jobs table, stubbed in memory) ----
  const jobsOf = (bookId: string) => SUMMARY_JOBS.filter((j) => j.bookId === bookId).sort((a, b) => a.startedAt - b.startedAt);

  await runTest('SUMMARY JOB: lifecycle is persisted stage by stage; COMPLETED links the saved summary; status endpoint hides diagnostics', async () => {
    await withFakeGemini(async () => {
      const n0 = jobsOf(coreBookId).length;
      const res = await fetch(`${baseUrl}/api/ai/summarize/book/${coreBookId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
      assert(res.status === 200, `got ${res.status}`);
      const jobs = jobsOf(coreBookId);
      assert(jobs.length === n0 + 1, `expected exactly one new job, got ${jobs.length - n0}`);
      const job = jobs[jobs.length - 1];
      const stages = (job.diagnostics?.stages || []).map((x: any) => x.stage);
      assert(job.status === 'COMPLETED' && job.activeKey === null && job.finishedAt, JSON.stringify(job).slice(0, 200));
      for (const st of ['QUEUED', 'ANALYZING_CONTENT', 'GENERATING_SUMMARY', 'VALIDATING_SUMMARY', 'SAVING_SUMMARY']) assert(stages.includes(st), `stage ${st} missing: ${stages}`);
      assert(/^sum-\d+$/.test(job.summaryId || ''), `summaryId not linked: ${job.summaryId}`);
      const st = await fetch(`${baseUrl}/api/ai/summary/book/${coreBookId}`, { headers: auth('u-owner') });
      const body: any = await st.json();
      assert(st.status === 200 && body.data.job.status === 'COMPLETED' && body.data.job.id === job.id, JSON.stringify(body).slice(0, 200));
      assert(!('diagnostics' in body.data.job) && !JSON.stringify(body).includes('stages'), 'diagnostics must stay on the server');
    });
  });

  await runTest('SUMMARY JOB isolation: another user cannot read the summary/job status of a private book', async () => {
    const other = await fetch(`${baseUrl}/api/ai/summary/book/${coreBookId}`, { headers: auth('u-other') });
    const text = await other.text();
    assert(other.status === 403 || other.status === 404, `expected 403/404, got ${other.status}`);
    assert(!text.includes('COMPLETED') && !text.includes('job-'), 'job data leaked');
    const anon = await fetch(`${baseUrl}/api/ai/summary/book/${coreBookId}`);
    assert(anon.status === 401 || anon.status === 403 || anon.status === 404, `anonymous got ${anon.status}`);
  });

  await runTest('SUMMARY JOB: daily quota (429) -> one request only (no retry), job FAILED with code + safe diagnostics, nothing saved', async () => {
    await withFakeGemini(async () => {
      providerMode = 'fail';
      prompts.length = 0;
      const saved0 = summaryWrites.filter((w) => w.summaryType === 'book').length;
      const res = await fetch(`${baseUrl}/api/ai/summarize/book/${coreBookId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
      const json: any = await res.json();
      assert(res.status === 429 && json.error === 'AI_QUOTA_EXCEEDED', `got ${res.status} ${json.error}`);
      assert(prompts.length === 1, `quota must not be retried: ${prompts.length} requests`);
      const job = jobsOf(coreBookId).pop();
      assert(job.status === 'FAILED' && job.errorCode === 'AI_QUOTA_EXCEEDED' && job.activeKey === null, JSON.stringify(job).slice(0, 200));
      assert(job.diagnostics?.error?.httpStatus === 429 && job.diagnostics?.failedDuring === 'ANALYZING_CONTENT', JSON.stringify(job.diagnostics?.error));
      assert(!JSON.stringify(job).includes('AIzaSECRET'), 'API key in diagnostics');
      assert(summaryWrites.filter((w) => w.summaryType === 'book').length === saved0, 'nothing may be saved');
      const st: any = await (await fetch(`${baseUrl}/api/ai/summary/book/${coreBookId}`, { headers: auth('u-owner') })).json();
      assert(st.data.job.status === 'FAILED' && st.data.job.errorCode === 'AI_QUOTA_EXCEEDED' && /quota/i.test(st.data.job.errorMessage), JSON.stringify(st.data.job));
    });
  });

  await runTest('SUMMARY JOB: retry after a failure starts a NEW job and completes; the FAILED record is kept', async () => {
    await withFakeGemini(async () => {
      const failed = jobsOf(coreBookId).pop();
      const res = await fetch(`${baseUrl}/api/ai/summarize/book/${coreBookId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
      assert(res.status === 200, `retry got ${res.status}`);
      const latest = jobsOf(coreBookId).pop();
      assert(latest.id !== failed.id && latest.status === 'COMPLETED', 'retry must be a new completed job');
      assert(SUMMARY_JOBS.find((j) => j.id === failed.id).status === 'FAILED', 'failed record changed');
    });
  });

  await runTest('SUMMARY JOB: 503 overloaded is retried (4 requests), then FAILED AI_OVERLOADED (not "unavailable"), nothing saved', async () => {
    await withFakeGemini(async () => {
      const realGet = fakeGenAI.getGenerativeModel;
      let calls = 0;
      (fakeGenAI as any).getGenerativeModel = () => ({ generateContent: async () => {
        calls++;
        throw Object.assign(new Error('[503 Service Unavailable] The model is overloaded. Please try again later.'), { status: 503, errorDetails: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0s' }] });
      } });
      try {
        const saved0 = summaryWrites.filter((w) => w.summaryType === 'book').length;
        const res = await fetch(`${baseUrl}/api/ai/summarize/book/${coreBookId}?refresh=true`, { method: 'POST', headers: auth('u-owner') });
        const json: any = await res.json();
        assert(res.status === 503 && json.error === 'AI_OVERLOADED' && /overloaded/i.test(json.message), `got ${res.status} ${JSON.stringify(json)}`);
        assert(calls === 4, `expected 1 + 3 retries, got ${calls}`);
        const job = jobsOf(coreBookId).pop();
        assert(job.status === 'FAILED' && job.errorCode === 'AI_OVERLOADED' && job.diagnostics.error.httpStatus === 503, JSON.stringify(job.diagnostics?.error));
        assert((job.diagnostics.notes || []).filter((n: string) => /retry/.test(n)).length === 3, 'retries not recorded');
        assert(summaryWrites.filter((w) => w.summaryType === 'book').length === saved0, 'nothing may be saved');
      } finally { (fakeGenAI as any).getGenerativeModel = realGet; }
    });
  });

  await runTest('SUMMARY JOB idempotency: concurrent requests for one book share ONE job row', async () => {
    await withBigBook(() => withFakeGemini(async () => {
      const realGet = fakeGenAI.getGenerativeModel;
      (fakeGenAI as any).getGenerativeModel = () => {
        const m = realGet();
        return { generateContent: async (prompt: string) => { await new Promise((r) => setTimeout(r, 20)); return m.generateContent(prompt); } };
      };
      try {
        const n0 = jobsOf(bigBookId).length;
        const [a, b, c] = await Promise.all([
          aiService.requestBookSummary(bigBookId, 'u-owner', true, 10),
          aiService.requestBookSummary(bigBookId, 'u-owner', true, 10),
          aiService.requestBookSummary(bigBookId, 'u-owner', true, 10),
        ]);
        assert(a.state === 'running' && b.state === 'running' && c.state === 'running', 'all should be running');
        assert(jobsOf(bigBookId).length === n0 + 1, `expected one new job row, got ${jobsOf(bigBookId).length - n0}`);
        assert(SUMMARY_JOBS.filter((j) => j.activeKey === bigBookId).length === 1, 'more than one active job');
        let done = false;
        for (let i = 0; i < 300 && !done; i++) { await new Promise((r) => setTimeout(r, 50)); done = jobsOf(bigBookId).pop().status === 'COMPLETED'; }
        assert(done, 'job did not complete');
        await aiService.requestBookSummary(bigBookId, 'u-owner', false, 10); // collect the outcome
      } finally { (fakeGenAI as any).getGenerativeModel = realGet; }
    }));
  });

  await runTest('SUMMARY JOB: after a backend restart, a job left active is marked FAILED (JOB_INTERRUPTED), not "running" forever', async () => {
    SUMMARY_JOBS.push({ id: 'job-stale', bookId: 'b-private', activeKey: 'b-private', status: 'GENERATING_SUMMARY', startedAt: new Date(0), diagnostics: { stages: [] }, geminiFile: null });
    const n = await aiService.recoverInterruptedSummaryJobs();
    const j = SUMMARY_JOBS.find((x) => x.id === 'job-stale');
    assert(n >= 1 && j.status === 'FAILED' && j.errorCode === 'JOB_INTERRUPTED' && j.activeKey === null, JSON.stringify(j));
    assert(j.diagnostics.interruptedDuring === 'GENERATING_SUMMARY', 'interrupted stage not recorded');
  });

  await runTest('CORE extraction: image-only PDF -> saved as scanned (FAILED, isScanned) with honest OCR message', async () => {
    const res = await coreUpload({}, buildImageOnlyPdf(), 'scan.pdf');
    const json: any = await res.json();
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    assert(json.data.book.isScanned === true && json.data.book.processingStatus === 'FAILED', 'expected scanned/FAILED');
    assert(/scanned pages/i.test(json.data.book.processingError) && /OCR is not available/i.test(json.data.book.processingError), json.data.book.processingError);
    assert((lastCreateData.chapters ?? undefined) === undefined, 'no fake chapters may be created');
  });

  await runTest('CORE extraction: blank PDF is distinguished from a scanned one', async () => {
    const res = await coreUpload({}, buildBlankPdf(), 'blank.pdf');
    const json: any = await res.json();
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    assert(/blank/i.test(json.data.book.processingError), json.data.book.processingError);
  });

  await runTest('CORE extraction: corrupt PDF (valid header, garbage body) -> 400, no book, no orphan file', async () => {
    const before = createdBookCount;
    const filesBefore = filesInUploadDir();
    const res = await coreUpload({}, '%PDF-1.4\n\x00\x01garbage-without-objects', 'corrupt.pdf');
    assert(res.status === 400, `Expected 400, got ${res.status}`);
    assert(createdBookCount === before, 'corrupt PDF must not create a book');
    const added = [...filesInUploadDir()].filter((f) => !filesBefore.has(f));
    assert(added.length === 0, `orphan files: ${added.join(', ')}`);
  });

  await runTest('CORE upload: oversized file -> 400 LIMIT_FILE_SIZE, no orphan file', async () => {
    const filesBefore = filesInUploadDir();
    const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3 * 1024 * 1024, 0x41)]);
    const res = await coreUpload({}, big, 'big.pdf');
    const json: any = await res.json();
    assert(res.status === 400 && json.error === 'LIMIT_FILE_SIZE', `got ${res.status} ${json.error}`);
    assert(String(json.message).includes('2MB'), `message should state configured limit: ${json.message}`);
    const added = [...filesInUploadDir()].filter((f) => !filesBefore.has(f));
    assert(added.length === 0, `orphan files: ${added.join(', ')}`);
  });

  await runTest('CORE upload: cover with image extension but non-image bytes -> 400, no files kept', async () => {
    const filesBefore = filesInUploadDir();
    const fd = new FormData();
    fd.append('title', 'Bad cover');
    fd.append('file', new Blob([corePdf], { type: 'application/pdf' }), 'ok.pdf');
    fd.append('cover', new Blob(['<html><script>alert(1)</script></html>'], { type: 'image/png' }), 'cover.png');
    const res = await fetch(`${baseUrl}/api/books/upload`, { method: 'POST', headers: auth('u-owner'), body: fd });
    const json: any = await res.json();
    assert(res.status === 400 && json.error === 'INVALID_COVER', `got ${res.status} ${json.error}`);
    const added = [...filesInUploadDir()].filter((f) => !filesBefore.has(f));
    assert(added.length === 0, `orphan files: ${added.join(', ')}`);
  });

  await runTest('CORE upload: real PNG cover is accepted and stored', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
    const fd = new FormData();
    fd.append('title', 'Good cover');
    fd.append('file', new Blob([corePdf], { type: 'application/pdf' }), 'ok.pdf');
    fd.append('cover', new Blob([png], { type: 'image/png' }), 'cover.png');
    const res = await fetch(`${baseUrl}/api/books/upload`, { method: 'POST', headers: auth('u-owner'), body: fd });
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    assert(/^\/uploads\/book-.*\.png$/.test(lastCreateData.coverUrl), `coverUrl ${lastCreateData.coverUrl}`);
  });

  await runTest('CORE upload: client-supplied local coverUrl is ignored (cannot hijack another cover)', async () => {
    const res = await coreUpload({ coverUrl: '/uploads/book-private-cover.png' });
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    assert(lastCreateData.coverUrl === null, `coverUrl should be dropped, got ${lastCreateData.coverUrl}`);
  });

  await runTest('CORE upload: client-supplied https coverUrl is kept', async () => {
    const res = await coreUpload({ coverUrl: 'https://images.example.org/c.jpg' });
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    assert(lastCreateData.coverUrl === 'https://images.example.org/c.jpg', `got ${lastCreateData.coverUrl}`);
  });

  // ---------- Step 1: EPUB is rejected, never parsed ----------
  await runTest('EPUB upload -> 415 UNSUPPORTED_FORMAT with a clear message; no file, no book', async () => {
    const before = createdBookCount;
    const filesBefore = filesInUploadDir();
    const zipBytes = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.from('mimetypeapplication/epub+zip'), Buffer.alloc(64, 0)]);
    const fd = new FormData();
    fd.append('title', 'An EPUB');
    fd.append('file', new Blob([zipBytes], { type: 'application/epub+zip' }), 'novel.epub');
    const res = await fetch(`${baseUrl}/api/books/upload`, { method: 'POST', headers: auth('u-owner'), body: fd });
    const json: any = await res.json();
    assert(res.status === 415, `Expected 415, got ${res.status}`);
    assert(json.error === 'UNSUPPORTED_FORMAT', `code ${json.error}`);
    assert(/EPUB files are not supported/.test(json.message) && /PDF/.test(json.message), `message: ${json.message}`);
    assert(!/at \w+ \(|\.ts:\d+/.test(JSON.stringify(json)), 'stack trace leaked');
    assert(createdBookCount === before, 'EPUB must not create a book');
    const added = [...filesInUploadDir()].filter((f) => !filesBefore.has(f));
    assert(added.length === 0, `EPUB left files: ${added.join(', ')}`);
  });

  await runTest('EPUB with an uppercase extension is rejected too', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from('PK\x03\x04', 'latin1')], { type: 'application/octet-stream' }), 'NOVEL.EPUB');
    const res = await fetch(`${baseUrl}/api/books/upload`, { method: 'POST', headers: auth('u-owner'), body: fd });
    assert(res.status === 415, `Expected 415, got ${res.status}`);
  });

  await runTest('EPUB renamed to .pdf is rejected by the PDF signature check (400), no orphan', async () => {
    const filesBefore = filesInUploadDir();
    const res = await coreUpload({}, Buffer.from('PK\x03\x04mimetypeapplication/epub+zip', 'latin1'), 'novel.pdf');
    assert(res.status === 400, `Expected 400, got ${res.status}`);
    const added = [...filesInUploadDir()].filter((f) => !filesBefore.has(f));
    assert(added.length === 0, `orphan files: ${added.join(', ')}`);
  });

  await runTest('Document service refuses to parse EPUB as text', async () => {
    const { documentService } = await import('../src/services/document.service');
    let threw = false;
    try {
      await documentService.parseEpub('ignored', 'x.epub');
    } catch (e: any) {
      threw = e.code === 'UNSUPPORTED_FORMAT';
    }
    assert(threw, 'parseEpub must throw UNSUPPORTED_FORMAT');
  });

  // ---------- Step 2: failure handling around persistence ----------
  await runTest('DB write fails after the file was stored -> 500 generic, PDF + cover removed, no internals leaked', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    const filesBefore = filesInUploadDir();
    const before = createdBookCount;
    failNextBookCreate = true;
    const fd = new FormData();
    fd.append('title', 'DB failure');
    fd.append('file', new Blob([corePdf], { type: 'application/pdf' }), 'dbfail.pdf');
    fd.append('cover', new Blob([png], { type: 'image/png' }), 'cover.png');
    const res = await fetch(`${baseUrl}/api/books/upload`, { method: 'POST', headers: auth('u-owner'), body: fd });
    const text = await res.text();
    const json: any = JSON.parse(text);
    assert(res.status === 500 && json.error === 'UPLOAD_FAILED', `got ${res.status} ${json.error}`);
    assert(!text.includes('prisma') && !text.includes(TMP_UPLOAD_DIR) && !text.includes('internal.ts'), `internals leaked: ${text}`);
    assert(createdBookCount === before, 'no book should exist');
    const added = [...filesInUploadDir()].filter((f) => !filesBefore.has(f));
    assert(added.length === 0, `stored files not cleaned up: ${added.join(', ')}`);
  });

  await runTest('DB write failure marks the attempt failed; a retry with the same id succeeds once', async () => {
    const id = `test-${crypto.randomUUID()}`;
    failNextBookCreate = true;
    const first = await uploadWithId(id);
    assert(first.status === 500, `first expected 500, got ${first.status}`);
    const s = await statusOf(id);
    assert(s.json.data.status === 'failed', `status ${s.json.data.status}`);
    const before = createdBookCount;
    const retry = await uploadWithId(id);
    assert(retry.status === 201 && createdBookCount === before + 1, `retry ${retry.status}, created ${createdBookCount - before}`);
    const again = await uploadWithId(id);
    const againJson: any = await again.json();
    assert(again.status === 200 && againJson.data.deduplicated === true && createdBookCount === before + 1, 'second retry must not duplicate');
  });

  await runTest('Library link fails after the book was created -> still 201 with libraryLinked=false; file kept', async () => {
    failNextUserBookUpsert = true;
    const res = await coreUpload();
    const json: any = await res.json();
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    assert(json.data.libraryLinked === false && Boolean(json.data.book.id), JSON.stringify(json.data).slice(0, 200));
    assert(/appear in your library/.test(json.message), `message: ${json.message}`);
    assert(fs.existsSync(path.join(TMP_UPLOAD_DIR, path.basename(lastCreateData.fileUrl))), 'stored PDF must be kept');
  });

  await runTest('Successful upload reports libraryLinked=true', async () => {
    const res = await coreUpload();
    const json: any = await res.json();
    assert(res.status === 201 && json.data.libraryLinked === true, JSON.stringify(json.data).slice(0, 120));
  });

  await runTest('Cleanup is idempotent: deleting a book whose file is already gone succeeds', async () => {
    BOOKS['b-gone'] = { id: 'b-gone', title: 'Gone', author: 'A', visibility: 'PRIVATE', status: 'APPROVED', uploadedBy: 'u-owner', fileUrl: '/uploads/book-already-gone.pdf', coverUrl: '/uploads/book-already-gone.png' };
    const res = await fetch(`${baseUrl}/api/books/b-gone`, { method: 'DELETE', headers: auth('u-owner') });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
  });

  await runTest('Storage delete refuses traversal and tolerates repeats', async () => {
    const { storageService } = await import('../src/services/storage.service');
    const outside = path.join(path.dirname(TMP_UPLOAD_DIR), `elune-outside-${crypto.randomUUID()}.txt`);
    fs.writeFileSync(outside, 'keep me');
    try {
      await storageService.deleteFile(`../${path.basename(outside)}`);
      assert(fs.existsSync(outside), 'traversal deleted a file outside UPLOAD_DIR');
      fs.writeFileSync(path.join(TMP_UPLOAD_DIR, 'book-twice.pdf'), PDF_BYTES);
      await storageService.deleteFile('book-twice.pdf');
      await storageService.deleteFile('book-twice.pdf'); // second call must not throw
      assert(!fs.existsSync(path.join(TMP_UPLOAD_DIR, 'book-twice.pdf')), 'file should be gone');
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  await runTest('CORE storage: deleting one book keeps a file still referenced by another', async () => {
    const shared = path.join(TMP_UPLOAD_DIR, 'book-shared.pdf');
    assert(fs.existsSync(shared), 'fixture missing');
    const first = await fetch(`${baseUrl}/api/books/b-shared-1`, { method: 'DELETE', headers: auth('u-owner') });
    assert(first.status === 200, `delete 1 got ${first.status}`);
    assert(fs.existsSync(shared), 'shared file deleted while still referenced');
    const second = await fetch(`${baseUrl}/api/books/b-shared-2`, { method: 'DELETE', headers: auth('u-owner') });
    assert(second.status === 200, `delete 2 got ${second.status}`);
    assert(!fs.existsSync(shared), 'file should be removed once unreferenced');
  });

  await runTest('CORE safe errors: unknown book file -> 404 JSON without paths', async () => {
    const res = await fetch(`${baseUrl}/api/books/does-not-exist/file`, { headers: auth('u-owner') });
    const text = await res.text();
    assert(res.status === 404 && !text.includes(TMP_UPLOAD_DIR), `got ${res.status} ${text.slice(0, 120)}`);
  });

  await runTest('CORE safe errors: record exists but stored file is missing -> 404 without paths', async () => {
    BOOKS['b-nofile'] = { id: 'b-nofile', title: 'No file', author: 'A', visibility: 'PRIVATE', status: 'APPROVED', uploadedBy: 'u-owner', fileUrl: '/uploads/book-missing.pdf', coverUrl: null };
    const res = await fetch(`${baseUrl}/api/books/b-nofile/file`, { headers: auth('u-owner') });
    const text = await res.text();
    assert(res.status === 404 && !text.includes(TMP_UPLOAD_DIR), `got ${res.status} ${text.slice(0, 120)}`);
  });

  await runTest('CORE CORS: preflight allows Authorization + Range; range headers are exposed', async () => {
    const pre = await fetch(`${baseUrl}/api/books/${coreBookId}/file`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,range' }
    });
    const allow = (pre.headers.get('access-control-allow-headers') || '').toLowerCase();
    assert(pre.status === 204 && allow.includes('range') && allow.includes('authorization'), `status ${pre.status} allow=${allow}`);
    const get = await fetch(`${baseUrl}/api/books/${coreBookId}/file`, { headers: { ...auth('u-owner'), Origin: 'http://localhost:5173' } });
    const exposed = (get.headers.get('access-control-expose-headers') || '').toLowerCase();
    assert(exposed.includes('content-range') && exposed.includes('accept-ranges'), `exposed=${exposed}`);
  });

  // ---------- F-04: logout route ----------
  await runTest('F-04 POST /api/auth/logout exists and returns 200', async () => {
    const res = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: auth('u-owner') });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
  });

  await runTest('F-04 POST /api/auth/logout without a token still returns 200 (idempotent)', async () => {
    const res = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST' });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
  });

  // ---------- F-06: delete removes files from disk ----------
  await runTest('F-06 non-owner cannot delete a book (control)', async () => {
    const res = await fetch(`${baseUrl}/api/books/b-delete`, { method: 'DELETE', headers: auth('u-other') });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    assert(fs.existsSync(path.join(TMP_UPLOAD_DIR, 'book-delete-me.pdf')), 'File must remain after forbidden delete');
  });

  await runTest('F-06 owner delete removes the book file and cover from disk', async () => {
    const res = await fetch(`${baseUrl}/api/books/b-delete`, { method: 'DELETE', headers: auth('u-owner') });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(!fs.existsSync(path.join(TMP_UPLOAD_DIR, 'book-delete-me.pdf')), 'Book file should be deleted');
    assert(!fs.existsSync(path.join(TMP_UPLOAD_DIR, 'book-delete-me-cover.png')), 'Cover file should be deleted');
  });

  // ---------- F-07: AI / audio endpoints must enforce book access ----------
  const leakChecks: [string, string, string, any?][] = [
    ['POST', '/api/ai/summarize/book/b-private', 'book summary'],
    ['POST', '/api/ai/summarize/chapter/ch-private', 'chapter summary'],
    ['POST', '/api/ai/flashcards/b-private', 'flashcard generation'],
    ['GET', '/api/ai/flashcards/b-private', 'cached flashcards'],
    ['POST', '/api/ai/quiz/b-private', 'quiz generation'],
    ['GET', '/api/ai/quiz/b-private', 'cached quiz'],
    ['POST', '/api/ai/mindmap/b-private', 'mind map'],
    ['GET', '/api/audio/b-private/ch-private', 'audio segments']
  ];
  for (const [method, url, label] of leakChecks) {
    await runTest(`F-07 guest cannot read private ${label} (${method} ${url})`, async () => {
      const res = await fetch(`${baseUrl}${url}`, { method });
      const text = await res.text();
      // POST AI endpoints require authenticateJwt → guests get 401.
      // GET AI endpoints use optionalAuth → guests get 403 (access denied on private book).
      const expected = method === 'POST' ? 401 : 403;
      assert(res.status === expected, `Expected ${expected}, got ${res.status}`);
      assert(!text.includes('PRIVATE-CONTENT-MARKER'), 'Private content leaked in response');
    });
  }

  await runTest('F-07 other user cannot ask questions about a private book', async () => {
    const res = await fetch(`${baseUrl}/api/ai/ask/b-private`, {
      method: 'POST',
      headers: { ...auth('u-other'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'What did the owner write?' })
    });
    const text = await res.text();
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    assert(!text.includes('PRIVATE-CONTENT-MARKER'), 'Private content leaked in response');
  });

  await runTest('F-07 owner passes the access check for their private book summary (control)', async () => {
    // Access is checked before AI configuration: the owner reaches the AI layer (503 without a key), never 403/404.
    const res = await fetch(`${baseUrl}/api/ai/summarize/book/b-private`, { method: 'POST', headers: auth('u-owner') });
    assert(res.status === 503, `Expected 503 (past the access check), got ${res.status}`);
  });

  await runTest('F-07 audio for a chapter that belongs to a different book returns 404', async () => {
    const res = await fetch(`${baseUrl}/api/audio/b-public/ch-private`);
    const text = await res.text();
    assert(res.status === 404, `Expected 404, got ${res.status}`);
    assert(!text.includes('PRIVATE-CONTENT-MARKER'), 'Private content leaked in response');
  });

  // ---------- F-08: bookmark / note anchors must be consistent and accessible ----------
  const postJson = (url: string, userId: string, body: any) =>
    fetch(`${baseUrl}${url}`, { method: 'POST', headers: { ...auth(userId), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  await runTest('F-08 other user cannot bookmark a paragraph of a private book', async () => {
    const res = await postJson('/api/books/b-private/bookmarks', 'u-other', { chapterId: 'ch-private', contentBlockId: 'cb-private' });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
  });

  await runTest('F-08 private paragraph cannot be anchored under a public bookId', async () => {
    const res = await postJson('/api/books/b-public/bookmarks', 'u-other', { chapterId: 'ch-private', contentBlockId: 'cb-private' });
    assert(res.status === 404, `Expected 404, got ${res.status}`);
  });

  await runTest('F-08 other user cannot attach a note to a private paragraph', async () => {
    const res = await postJson('/api/books/b-private/notes', 'u-other', { chapterId: 'ch-private', contentBlockId: 'cb-private', content: 'x' });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
  });

  await runTest('F-08 owner can bookmark and annotate their own private paragraph (control)', async () => {
    const bm = await postJson('/api/books/b-private/bookmarks', 'u-owner', { chapterId: 'ch-private', contentBlockId: 'cb-private' });
    assert(bm.status === 201, `Bookmark expected 201, got ${bm.status}`);
    const note = await postJson('/api/books/b-private/notes', 'u-owner', { chapterId: 'ch-private', contentBlockId: 'cb-private', content: 'mine' });
    assert(note.status === 201, `Note expected 201, got ${note.status}`);
  });

  await runTest('F-08 any user can bookmark a public paragraph (control)', async () => {
    const res = await postJson('/api/books/b-public/bookmarks', 'u-other', { chapterId: 'ch-public', contentBlockId: 'cb-public' });
    assert(res.status === 201, `Expected 201, got ${res.status}`);
  });

  // ---------- F-02: unsafe env defaults ----------
  await runTest('F-02 production without JWT_SECRET is rejected', async () => {
    const errors = validateEnv({ NODE_ENV: 'production' } as any);
    assert(errors.some((e) => e.includes('JWT_SECRET')), `Expected JWT_SECRET error, got ${JSON.stringify(errors)}`);
  });

  await runTest('F-02 unset NODE_ENV without JWT_SECRET is rejected', async () => {
    const errors = validateEnv({} as any);
    assert(errors.some((e) => e.includes('JWT_SECRET')), `Expected JWT_SECRET error, got ${JSON.stringify(errors)}`);
  });

  await runTest('F-02 production with a publicly documented JWT_SECRET is rejected', async () => {
    const errors = validateEnv({ NODE_ENV: 'production', JWT_SECRET: 'elune_super_secure_jwt_secret_key_2026_sanctuary' } as any);
    assert(errors.some((e) => e.includes('JWT_SECRET')), `Expected JWT_SECRET error, got ${JSON.stringify(errors)}`);
  });

  await runTest('F-02 production with a strong JWT_SECRET is accepted', async () => {
    const errors = validateEnv({ NODE_ENV: 'production', JWT_SECRET: crypto.randomBytes(32).toString('hex') } as any);
    assert(errors.length === 0, `Expected no errors, got ${JSON.stringify(errors)}`);
  });

  await runTest('F-02 development without JWT_SECRET is allowed (local dev unaffected)', async () => {
    const errors = validateEnv({ NODE_ENV: 'development' } as any);
    assert(errors.length === 0, `Expected no errors, got ${JSON.stringify(errors)}`);
  });

  await runTest('F-02 control: CORS rejects unknown origins when NODE_ENV is not development', async () => {
    const res = await fetch(`${baseUrl}/api/health`, { headers: { Origin: 'https://evil.example' } });
    assert(res.headers.get('access-control-allow-origin') !== 'https://evil.example', 'Unknown origin must not be echoed');
  });

  // ---------- Highlight & Favorites isolation ----------
  await runTest('Highlight: user can create, list, and delete highlight without leaking into Notes', async () => {
    const createRes = await fetch(`${baseUrl}/api/highlights`, {
      method: 'POST',
      headers: { ...auth('u-owner'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookId: 'b-public',
        chapterId: 'ch-public',
        contentBlockId: 'cb-public',
        pageNumber: 2,
        text: 'Important highlighted passage',
        color: 'sage',
      }),
    });
    assert(createRes.status === 201, `Expected 201, got ${createRes.status}`);
    const createdJson: any = await createRes.json();
    const hlId = createdJson.data?.highlight?.id;
    assert(Boolean(hlId), 'Highlight id must be returned');
    assert(createdJson.data.highlight.color === 'sage', 'Highlight color must be preserved');
    assert(createdJson.data.highlight.pageNumber === 2, 'Highlight pageNumber must be preserved');

    // Owner sees highlight; other user sees empty highlights; Notes do not include highlight
    const ownerListRes = await fetch(`${baseUrl}/api/highlights?bookId=b-public`, { headers: auth('u-owner') });
    assert(ownerListRes.status === 200, `Expected 200, got ${ownerListRes.status}`);
    const ownerList: any = await ownerListRes.json();
    assert(ownerList.data?.highlights?.length === 1 && ownerList.data.highlights[0].id === hlId, `Owner must see own highlight, got ${JSON.stringify(ownerList)}`);

    const otherListRes = await fetch(`${baseUrl}/api/highlights?bookId=b-public`, { headers: auth('u-other') });
    const otherList: any = await otherListRes.json();
    assert(otherList.data?.highlights?.length === 0, 'Other user must not see owner highlights');

    const notesRes = await fetch(`${baseUrl}/api/books/b-public/notes`, { headers: auth('u-owner') });
    const notesJson: any = await notesRes.json();
    assert(notesJson.data?.notes?.length === 0, 'Highlights must not leak into regular Notes');

    // Other user cannot delete owner's highlight
    const otherDel = await fetch(`${baseUrl}/api/highlights/${hlId}`, {
      method: 'DELETE',
      headers: auth('u-other'),
    });
    assert(otherDel.status === 403, `Expected 403 for cross-user delete, got ${otherDel.status}`);

    // Owner deletes own highlight
    const ownerDel = await fetch(`${baseUrl}/api/highlights/${hlId}`, {
      method: 'DELETE',
      headers: auth('u-owner'),
    });
    assert(ownerDel.status === 200, `Expected 200 for owner delete, got ${ownerDel.status}`);
  });

  await runTest('Highlight: user cannot create highlight on another user private book', async () => {
    const res = await fetch(`${baseUrl}/api/highlights`, {
      method: 'POST',
      headers: { ...auth('u-other'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookId: 'b-private',
        text: 'Attempted highlight',
        color: 'amber',
      }),
    });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
  });

  await runTest('Favorites: user cannot favorite another user private book', async () => {
    const res = await fetch(`${baseUrl}/api/library/favorite/b-private`, {
      method: 'POST',
      headers: auth('u-other'),
    });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
  });

  await runTest('Favorites: owner can toggle favorite on public book and persist per user', async () => {
    const res1 = await fetch(`${baseUrl}/api/library/favorite/b-public`, {
      method: 'POST',
      headers: auth('u-other'),
    });
    assert(res1.status === 200, `Expected 200, got ${res1.status}`);
    const j1: any = await res1.json();
    assert(j1.data?.isFavorite === true, 'First toggle sets isFavorite=true');

    const res2 = await fetch(`${baseUrl}/api/library/favorite/b-public`, {
      method: 'POST',
      headers: auth('u-other'),
    });
    assert(res2.status === 200, `Expected 200, got ${res2.status}`);
    const j2: any = await res2.json();
    assert(j2.data?.isFavorite === false, 'Second toggle sets isFavorite=false');
  });

  // ---------- Teardown ----------
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(TMP_UPLOAD_DIR, { recursive: true, force: true });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log('\n------------------------------------------------------');
  console.log(`Isolated results: ${passed} passed, ${failed} failed, ${results.length} total`);
  console.log('------------------------------------------------------\n');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Isolated test runner crashed:', err);
  fs.rmSync(TMP_UPLOAD_DIR, { recursive: true, force: true });
  process.exit(1);
});
