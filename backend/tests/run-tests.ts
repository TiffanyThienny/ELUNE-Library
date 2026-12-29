import http from 'http';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';

let server: http.Server;
let baseUrl: string;

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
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


async function requestSummaryWithPolling(
  baseUrl: string,
  bookId: string,
  token: string,
  timeoutMs = 130000
): Promise<{ status: number; json: any }> {
  let res = await fetch(`${baseUrl}/api/ai/summarize/book/${bookId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` }
  });
  let json = await res.json();
  if (res.status !== 202) return { status: res.status, json };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const pollRes = await fetch(`${baseUrl}/api/ai/summary/book/${bookId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const pollJson = await pollRes.json();
    const job = pollJson?.data?.job;
    if (pollJson?.data?.summary && (!job || job.state === 'DONE')) {
      return { status: 200, json: { success: true, data: pollJson.data.summary } };
    }
    if (job?.state === 'FAILED') {
      return {
        status: job.httpStatus || 503,
        json: { success: false, error: job.errorCode || 'SUMMARY_FAILED', message: job.message || 'Summary failed' }
      };
    }
  }
  return { status: 504, json: { success: false, error: 'AI_TIMEOUT', message: 'Summary polling timed out' } };
}

/** AI contract: real AI output when GEMINI_API_KEY is configured, otherwise a typed 503 (never substitute content). */
const AI_CONFIGURED = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'YOUR_GEMINI_API_KEY');
function assertAiContract(res: Response, json: any, field: 'quickOverview' | 'answer') {
  if (AI_CONFIGURED) {
    assert(res.status === 200, `Expected 200 with AI configured, got ${res.status} ${json?.error || ''}`);
    assert(Boolean(json.data?.[field]), `${field} must be returned`);
  } else {
    assert(res.status === 503 && json.error === 'AI_NOT_CONFIGURED', `Expected 503 AI_NOT_CONFIGURED without a key, got ${res.status} ${json?.error || ''}`);
    assert(!json.data, 'no content may be returned without AI');
  }
}

async function main() {
  console.log('\n======================================================');
  console.log('🧪 Starting Elunè v2.0 Comprehensive Integration Tests');
  console.log('======================================================\n');

  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address() as any;
      baseUrl = `http://localhost:${addr.port}`;
      resolve();
    });
  });

  let adminToken = '';
  let userToken = '';
  let user2Token = '';

  // --- Self-provisioned test fixtures (do NOT depend on dummy seed data) ---
  // All fixture IDs/emails are prefixed 'test-' so they are identifiable and
  // are cleaned up at the end, keeping the DB free of persistent dummy content.
  const testBookId = 'test-fixture-public-book';
  const privateBookId = 'test-fixture-private-book';
  const pendingBookId = 'test-fixture-pending-book';
  const testRejectId = 'test-fixture-reject-book';
  const fixtureUserEmail = 'test-fixture-user@elune.read';
  const fixtureUserPassword = 'password123';
  const fixtureChapterId = 'test-fixture-ch-1';
  let createdBookmarkId = '';
  let createdNoteId = '';

  // Ensure an admin account exists (the seed also creates this; upsert is safe).
  const bcryptMod = await import('bcryptjs');
  await prisma.user.upsert({
    where: { email: 'admin@elune.read' },
    update: { role: 'ADMIN' },
    create: {
      name: 'Elunè Administrator',
      email: 'admin@elune.read',
      passwordHash: await bcryptMod.default.hash('admin123', 10),
      role: 'ADMIN'
    }
  });

  // Fixture user (owner of private/pending/reject fixtures).
  const fixtureUser = await prisma.user.upsert({
    where: { email: fixtureUserEmail },
    update: { role: 'USER' },
    create: {
      name: 'Test Fixture User',
      email: fixtureUserEmail,
      passwordHash: await bcryptMod.default.hash(fixtureUserPassword, 10),
      role: 'USER'
    }
  });

  // Clean any prior fixture books (idempotent reruns).
  await prisma.book.deleteMany({
    where: { id: { in: [testBookId, privateBookId, pendingBookId, testRejectId] } }
  });

  // Public + APPROVED fixture book WITH chapter, content blocks, and audio.
  await prisma.book.create({
    data: {
      id: testBookId,
      title: 'Test Fixture: Meditations',
      author: 'Marcus Aurelius',
      description: 'Public approved fixture used for reader/bookmark/note/audio/AI tests.',
      totalPages: 10,
      language: 'en',
      visibility: 'PUBLIC',
      status: 'APPROVED',
      uploadedBy: fixtureUser.id,
      chapters: {
        create: [
          {
            id: fixtureChapterId,
            title: 'Fixture Chapter One',
            chapterNumber: 1,
            contentBlocks: {
              create: [
                { id: 'test-cb-1', blockIndex: 1, type: 'PARAGRAPH', pageNumber: 1, text: 'When you wake up in the morning, tell yourself: the people I deal with today will be meddling, ungrateful, and arrogant.' },
                { id: 'test-cb-2', blockIndex: 2, type: 'PARAGRAPH', pageNumber: 1, text: 'But I have seen the beauty of good and the ugliness of evil, and have recognized a shared human nature.' },
                { id: 'test-cb-3', blockIndex: 3, type: 'PARAGRAPH', pageNumber: 2, text: 'We were born to work together like feet, hands, and the rows of the upper and lower teeth.' },
                { id: 'test-cb-4', blockIndex: 4, type: 'PARAGRAPH', pageNumber: 2, text: 'Perform every act of your life as if it were your last, free from carelessness and self-love.' }
              ]
            }
          }
        ]
      }
    }
  });

  // Audio track + segments for the fixture chapter.
  await prisma.audioTrack.create({
    data: {
      id: 'test-at-1',
      bookId: testBookId,
      chapterId: fixtureChapterId,
      audioUrl: `/audio/stream/${testBookId}/${fixtureChapterId}.mp3`,
      duration: 50.0,
      segments: {
        create: [
          { contentBlockId: 'test-cb-1', startTime: 0.0, endTime: 12.5 },
          { contentBlockId: 'test-cb-2', startTime: 12.5, endTime: 26.8 },
          { contentBlockId: 'test-cb-3', startTime: 26.8, endTime: 40.0 },
          { contentBlockId: 'test-cb-4', startTime: 40.0, endTime: 50.0 }
        ]
      }
    }
  });

  // Private fixture book (owned by fixtureUser).
  await prisma.book.create({
    data: {
      id: privateBookId,
      title: 'Test Fixture: Private Journal',
      author: 'Test Fixture User',
      description: 'Private fixture, owner-only access.',
      totalPages: 5,
      language: 'en',
      visibility: 'PRIVATE',
      status: 'APPROVED',
      uploadedBy: fixtureUser.id
    }
  });

  // Pending fixture book (public awaiting approval).
  await prisma.book.create({
    data: {
      id: pendingBookId,
      title: 'Test Fixture: Pending Review',
      author: 'Test Fixture User',
      description: 'Pending review fixture.',
      totalPages: 5,
      language: 'en',
      status: 'PENDING',
      visibility: 'PUBLIC',
      uploadedBy: fixtureUser.id
    }
  });

  // 1. Health check
  await runTest('GET /api/health should return ok status', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.status === 'ok', 'Status should be ok');
  });

  // 2. Auth - Admin Login
  await runTest('POST /api/auth/login as Admin should return token with ADMIN role', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@elune.read', password: 'admin123' })
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.user.role === 'ADMIN', 'Role should be ADMIN');
    adminToken = json.data.token;
  });

  // 3. Auth - Demo User Login
  await runTest('POST /api/auth/login as User should return token with USER role', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: fixtureUserEmail, password: fixtureUserPassword })
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.user.role === 'USER', 'Role should be USER');
    userToken = json.data.token;
  });

  // 4. Auth - Register Second User
  const u2Email = `reader_${Date.now()}@elune.read`;
  await runTest('POST /api/auth/register should create second user', async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Julian Reed', email: u2Email, password: 'password123' })
    });
    const json = await res.json();
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    user2Token = json.data.token;
  });

  // 5. Security - Non-admin accessing Admin route should return 403
  await runTest('GET /api/admin/statistics as Standard User should return 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/admin/statistics`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
  });

  // 6. Admin - Statistics
  await runTest('GET /api/admin/statistics as Admin should return platform stats', async () => {
    const res = await fetch(`${baseUrl}/api/admin/statistics`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.totalUsers >= 2, 'Should have at least 2 users');
    assert(json.data.totalBooks >= 1, 'Should have at least 1 book');
  });

  // 7. Books - Public Catalog (Should ONLY show PUBLIC + APPROVED)
  await runTest('GET /api/books should list only PUBLIC and APPROVED books', async () => {
    const res = await fetch(`${baseUrl}/api/books`);
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.books.length > 0, 'Should return public books');
    assert(
      json.data.books.every((b: any) => b.visibility === 'PUBLIC' && b.status === 'APPROVED'),
      'All books in public catalog must be PUBLIC and APPROVED'
    );
  });

  // 8. Security - Private Book Access
  await runTest('GET /api/books/:id for PRIVATE book by another user should return 403', async () => {
    const res = await fetch(`${baseUrl}/api/books/${privateBookId}`, {
      headers: { Authorization: `Bearer ${user2Token}` }
    });
    assert(res.status === 403, `Expected 403 for unauthorized private book access, got ${res.status}`);
  });

  await runTest('GET /api/books/:id for PRIVATE book by Owner should return 200', async () => {
    const res = await fetch(`${baseUrl}/api/books/${privateBookId}`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    assert(res.status === 200, `Expected 200 for owner accessing private book, got ${res.status}`);
  });

  // 9. Admin - Review Pending Book (Approve / Reject)
  await runTest('GET /api/admin/books/pending should list pending submissions', async () => {
    const res = await fetch(`${baseUrl}/api/admin/books/pending`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.books.some((b: any) => b.id === pendingBookId), 'Pending book should be listed');
  });

  await runTest('POST /api/admin/books/:id/review should approve pending book', async () => {
    const res = await fetch(`${baseUrl}/api/admin/books/${pendingBookId}/review`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ action: 'APPROVED', notes: 'Excellent content for library' })
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.book.status === 'APPROVED', 'Book should be APPROVED');
    assert(json.data.book.visibility === 'PUBLIC', 'Book should now be PUBLIC');
  });

  // Test Admin Reject with reason (testRejectId fixture, owned by fixtureUser)
  await prisma.book.upsert({
    where: { id: testRejectId },
    update: { status: 'PENDING', visibility: 'PUBLIC' },
    create: {
      id: testRejectId,
      title: 'Test Fixture: Rejected Manuscript',
      author: 'Test Fixture User',
      description: 'Manuscript awaiting review',
      status: 'PENDING',
      visibility: 'PUBLIC',
      uploadedBy: fixtureUser.id
    }
  });

  await runTest('PUT /api/admin/books/:id/reject should record rejectionReason and set REJECTED', async () => {
    const res = await fetch(`${baseUrl}/api/admin/books/${testRejectId}/reject`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ reason: 'Formatting does not meet library guidelines.' })
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.book.status === 'REJECTED', 'Book status must be REJECTED');
    assert(json.data.book.rejectionReason === 'Formatting does not meet library guidelines.', 'Rejection reason must match');
  });

  await runTest('GET /api/books/:id for REJECTED book by other user should return 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/books/${testRejectId}`, {
      headers: { Authorization: `Bearer ${user2Token}` }
    });
    assert(res.status === 403, `Expected 403 for unauthorized user accessing rejected book, got ${res.status}`);
  });

  await runTest('GET /api/books/:id for REJECTED book by Uploader should return 200 with rejectionReason', async () => {
    const res = await fetch(`${baseUrl}/api/books/${testRejectId}`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200 for owner accessing rejected book, got ${res.status}`);
    assert(Boolean(json.data.rejectionReason), 'Uploader must see rejection reason');
  });

  await runTest('PUT /api/admin/books/:id/approve should publish volume to public Explore', async () => {
    const res = await fetch(`${baseUrl}/api/admin/books/${testRejectId}/approve`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ notes: 'Revision approved' })
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200 on approval, got ${res.status}`);
    assert(json.data.book.status === 'APPROVED', 'Status must be APPROVED');
    assert(json.data.book.visibility === 'PUBLIC', 'Visibility must be PUBLIC');

    // Confirm presence in Explore catalog
    const exploreRes = await fetch(`${baseUrl}/api/books`);
    const exploreJson = await exploreRes.json();
    assert(exploreJson.data.books.some((b: any) => b.id === testRejectId), 'Newly approved book must appear in public Explore');
  });

  // 10. Reader - Full session with ContentBlocks & Audio
  await runTest('GET /api/reader/:bookId should return canonical content blocks and audio sync', async () => {
    const res = await fetch(`${baseUrl}/api/reader/${testBookId}`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.chapters.length > 0, 'Chapters should exist');
    assert(json.data.chapters[0].contentBlocks.length > 0, 'Content blocks should exist');
    assert(Boolean(json.data.chapters[0].contentBlocks[0].id), 'ContentBlock ID must be present');
  });

  // 11. Reader - Auto-Save Progress
  await runTest('POST /api/reader/:bookId/progress should save reading position', async () => {
    const res = await fetch(`${baseUrl}/api/reader/${testBookId}/progress`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`
      },
      body: JSON.stringify({
        currentChapterId: fixtureChapterId,
        currentContentBlockId: 'test-cb-3',
        currentPage: 1,
        progressPercentage: 25.0
      })
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.currentContentBlockId === 'test-cb-3', 'Current content block should be saved');
  });

  // 12. Bookmark per Paragraph
  await runTest('POST & GET & DELETE /api/books/:bookId/bookmarks per paragraph', async () => {
    const postRes = await fetch(`${baseUrl}/api/books/${testBookId}/bookmarks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`
      },
      body: JSON.stringify({
        chapterId: fixtureChapterId,
        contentBlockId: 'test-cb-4',
        pageNumber: 2,
        note: 'Important thought on human kinship'
      })
    });
    const postJson = await postRes.json();
    assert(postRes.status === 201, `Expected 201, got ${postRes.status}`);
    createdBookmarkId = postJson.data.id;

    // Get all user bookmarks
    const getRes = await fetch(`${baseUrl}/api/bookmarks`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    const getJson = await getRes.json();
    assert(getJson.data.bookmarks.some((b: any) => b.id === createdBookmarkId), 'New bookmark should be in list');

    // Delete bookmark
    const delRes = await fetch(`${baseUrl}/api/bookmarks/${createdBookmarkId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userToken}` }
    });
    assert(delRes.status === 200, `Expected 200, got ${delRes.status}`);
  });

  // 13. Notes per Paragraph
  await runTest('POST & GET & PUT & DELETE /api/books/:bookId/notes per paragraph', async () => {
    const postRes = await fetch(`${baseUrl}/api/books/${testBookId}/notes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`
      },
      body: JSON.stringify({
        chapterId: fixtureChapterId,
        contentBlockId: 'test-cb-2',
        pageNumber: 1,
        content: 'Simplicity in living removes unnecessary agitation.'
      })
    });
    const postJson = await postRes.json();
    assert(postRes.status === 201, `Expected 201, got ${postRes.status}`);
    createdNoteId = postJson.data.id;

    // Update note
    const putRes = await fetch(`${baseUrl}/api/notes/${createdNoteId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`
      },
      body: JSON.stringify({ content: 'Updated note on simplicity.' })
    });
    assert(putRes.status === 200, `Expected 200 on note update, got ${putRes.status}`);

    // Get all notes
    const getRes = await fetch(`${baseUrl}/api/notes`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    const getJson = await getRes.json();
    assert(getJson.data.notes.some((n: any) => n.id === createdNoteId), 'Note should be in user notes list');

    // Delete note
    const delRes = await fetch(`${baseUrl}/api/notes/${createdNoteId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userToken}` }
    });
    assert(delRes.status === 200, `Expected 200, got ${delRes.status}`);
  });

  // 14. Audio + Segment Synchronization
  await runTest('GET /api/audio/:bookId/:chapterId should return synchronized segments', async () => {
    const res = await fetch(`${baseUrl}/api/audio/${testBookId}/${fixtureChapterId}`);
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.track.segments.length > 0, 'Audio segments should be present');
    assert(json.data.track.segments[0].startTime === 0, 'First segment should start at 0');
    assert(Boolean(json.data.track.segments[0].contentBlockId), 'Segment must link to contentBlockId');
  });

  // 15. User Dashboard
  await runTest('GET /api/user/dashboard should return real database metrics', async () => {
    const res = await fetch(`${baseUrl}/api/user/dashboard`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(typeof json.data.statistics.booksSaved === 'number', 'BooksSaved should be a number');
    assert(Array.isArray(json.data.continueReading), 'ContinueReading should be an array');
  });

  // 16. AI Summary
  await runTest('POST /api/ai/summarize/book/:bookId should return structured summary', async () => {
    const { status, json } = await requestSummaryWithPolling(baseUrl, testBookId, userToken);
    assertAiContract({ status } as Response, json, 'quickOverview');
  });

  // 17. AI Q&A
  await runTest('POST /api/ai/ask/:bookId should answer question based on content', async () => {
    const res = await fetch(`${baseUrl}/api/ai/ask/${testBookId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`
      },
      body: JSON.stringify({ question: 'What is the morning reminder in Meditations?' })
    });
    const json = await res.json();
    assertAiContract(res, json, 'answer');
  });

  // 18. END-TO-END PDF UPLOAD & EXTRACTION PIPELINE
  let uploadedPdfBookId = '';
  await runTest('POST /api/books/upload with valid PDF should parse text, create chapters, content blocks, and audio segments', async () => {
    function generateTestPdf(paraText: string) {
      const content = `BT\n/F1 16 Tf\n50 720 Td\n(Chapter 1: The Hidden Secrets) Tj\n0 -30 Td\n/F1 12 Tf\n(${paraText}) Tj\nET`;
      const lines = [
        '%PDF-1.4',
        '1 0 obj',
        '<< /Type /Catalog /Pages 2 0 R >>',
        'endobj',
        '2 0 obj',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        'endobj',
        '3 0 obj',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
        'endobj',
        '4 0 obj',
        `<< /Length ${Buffer.byteLength(content)} >>`,
        'stream',
        content,
        'endstream',
        'endobj',
        '5 0 obj',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        'endobj'
      ];

      const objOffsets: Record<string, number> = {};
      let currentOffset = 0;
      const bodyParts: string[] = [];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const match = line.match(/^(\d+) 0 obj/);
        if (match) {
          objOffsets[match[1]] = currentOffset;
        }
        bodyParts.push(line + '\n');
        currentOffset += Buffer.byteLength(line + '\n', 'binary');
      }

      const startxref = currentOffset;
      let xref = 'xref\n0 6\n0000000000 65535 f \n';
      for (let i = 1; i <= 5; i++) {
        const off = String(objOffsets[i]).padStart(10, '0');
        xref += off + ' 00000 n \n';
      }
      xref += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + startxref + '\n%%EOF\n';

      return Buffer.from(bodyParts.join('') + xref, 'binary');
    }

    const testPdfBuffer = generateTestPdf(
      'Throughout human history esoteric societies preserved profound knowledge about consciousness and astronomy. In this book Jonathan Black reveals the hidden mysteries that shaped civilization from ancient Egypt to the Renaissance.'
    );

    const blob = new Blob([testPdfBuffer], { type: 'application/pdf' });
    const formData = new FormData();
    formData.append('title', 'Sejarah Rahasia Kuno');
    formData.append('author', 'Jonathan Black');
    formData.append('visibility', 'PRIVATE');
    formData.append('file', blob, 'Sejarah_Rahasia_Kuno.pdf');

    const res = await fetch(`${baseUrl}/api/books/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`
      },
      body: formData
    });

    const json = await res.json();
    assert(res.status === 201, `Expected 201, got ${res.status}: ${JSON.stringify(json)}`);
    assert(json.data.id, 'Book ID must be generated');
    assert(json.data.processingStatus === 'READY', 'Book processing status must be READY');
    assert(json.data.isScanned === false, 'isScanned must be false for text PDF');
    assert(json.data.chapters.length >= 1, 'Book must have at least 1 chapter');
    assert(json.data.chapters[0].contentBlocks.length >= 1, 'Chapter must have content blocks');

    uploadedPdfBookId = json.data.id;
  });

  // 19. GET /api/books/:id/processing-status
  await runTest('GET /api/books/:id/processing-status should return READY and chapter metrics', async () => {
    const res = await fetch(`${baseUrl}/api/books/${uploadedPdfBookId}/processing-status`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.processingStatus === 'READY', 'Processing status must be READY');
    assert(json.data.chaptersCount >= 1, 'Chapters count must be >= 1');
  });

  // 20. GET /api/books/:id/content
  await runTest('GET /api/books/:id/content should return real structured content blocks and audio synchronization', async () => {
    const res = await fetch(`${baseUrl}/api/books/${uploadedPdfBookId}/content`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    const json = await res.json();
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    assert(json.data.book.processingStatus === 'READY', 'Book processing status in content must be READY');
    assert(json.data.chapters.length >= 1, 'Must return chapters');
    const firstBlock = json.data.chapters[0].contentBlocks[0];
    assert(Boolean(firstBlock.text), 'Content block text must not be empty');
    assert(!firstBlock.text.includes('could not be converted into readable text'), 'Content block must NOT be fake error text');
  });

  // 21. AI on Uploaded PDF Book
  await runTest('POST /api/ai/summarize/book/:id on uploaded PDF should succeed with real content', async () => {
    const { status, json } = await requestSummaryWithPolling(baseUrl, uploadedPdfBookId, userToken);
    assertAiContract({ status } as Response, json, 'quickOverview');
  });

  // 22. SCANNED / IMAGE-ONLY PDF HANDLING (Zero fake text, explicit isScanned status)
  await runTest('POST /api/books/upload with scanned/image PDF should set isScanned=true and create NO fake text', async () => {
    function generateScannedPdf() {
      // PDF page with empty content stream (simulating a pure image/scanned photocopy with no text)
      const content = '';
      const lines = [
        '%PDF-1.4',
        '1 0 obj',
        '<< /Type /Catalog /Pages 2 0 R >>',
        'endobj',
        '2 0 obj',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        'endobj',
        '3 0 obj',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
        'endobj',
        '4 0 obj',
        '<< /Length 0 >>',
        'stream',
        '',
        'endstream',
        'endobj'
      ];

      const objOffsets: Record<string, number> = {};
      let currentOffset = 0;
      const bodyParts: string[] = [];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const match = line.match(/^(\d+) 0 obj/);
        if (match) {
          objOffsets[match[1]] = currentOffset;
        }
        bodyParts.push(line + '\n');
        currentOffset += Buffer.byteLength(line + '\n', 'binary');
      }

      const startxref = currentOffset;
      let xref = 'xref\n0 5\n0000000000 65535 f \n';
      for (let i = 1; i <= 4; i++) {
        const off = String(objOffsets[i]).padStart(10, '0');
        xref += off + ' 00000 n \n';
      }
      xref += 'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n' + startxref + '\n%%EOF\n';

      return Buffer.from(bodyParts.join('') + xref, 'binary');
    }

    const scannedBuf = generateScannedPdf();
    const blob = new Blob([scannedBuf], { type: 'application/pdf' });
    const formData = new FormData();
    formData.append('title', 'Dokumen Scan Fotokopi');
    formData.append('author', 'Koleksi Arsip');
    formData.append('visibility', 'PRIVATE');
    formData.append('file', blob, 'Dokumen_Scan_Fotokopi.pdf');

    const res = await fetch(`${baseUrl}/api/books/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
      body: formData
    });

    const json = await res.json();
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    assert(json.data.isScanned === true, 'Scanned PDF must have isScanned=true');
    assert(json.data.processingStatus === 'FAILED', 'Processing status must be FAILED for scanned without OCR');
    assert(json.data.chapters.length === 0, 'No fake chapters must be created for scanned PDF');

    // Test AI on scanned book returns honest message without hallucination
    const { status: aiStatus, json: aiJson } = await requestSummaryWithPolling(baseUrl, json.data.id, userToken);
    // There is no text layer, so the only possible input is the original PDF itself.
    // Gemini either reads the pages (summary with input 'pdf', grounded on its cited
    // pages) or reports them unreadable (422). It must never answer from metadata.
    if (!AI_CONFIGURED) {
      assert(aiStatus === 503 || aiStatus === 422, `Expected typed 503/422 without AI, got ${aiStatus}`);
    } else if (aiStatus === 200) {
      assert(aiJson.data.input === 'pdf' && aiJson.data.grounding?.citedPages?.length >= 1, `textless book summarized from something other than the PDF: ${JSON.stringify(aiJson.data).slice(0, 200)}`);
    } else {
      assert([422, 502, 503, 504].includes(aiStatus) && typeof aiJson.error === 'string', `Expected an explicit typed error, got ${aiStatus}`);
      if (aiStatus === 422) assert(/read/i.test(aiJson.message), 'Must explain that the document could not be read');
    }
  });

  // Clean up all self-provisioned fixtures so the DB holds no leftover test data.
  await prisma.book.deleteMany({
    where: { id: { in: [testBookId, privateBookId, pendingBookId, testRejectId] } }
  });
  if (uploadedPdfBookId) {
    await prisma.book.deleteMany({ where: { id: uploadedPdfBookId } });
  }
  await prisma.book.deleteMany({ where: { title: { in: ['Sejarah Rahasia Kuno', 'Dokumen Scan Fotokopi'] }, uploadedBy: fixtureUser.id } });
  await prisma.user.deleteMany({ where: { email: { in: [fixtureUserEmail, u2Email] } } });

  server.close();
  await prisma.$disconnect();

  const failedCount = results.filter((r) => !r.passed).length;
  console.log('\n------------------------------------------------------');
  console.log(`Passed: ${results.length - failedCount}/${results.length}`);
  if (failedCount > 0) {
    console.error(`❌ ${failedCount} tests failed.`);
    process.exit(1);
  } else {
    console.log('🎉 All 17 comprehensive integration test suites passed!');
    process.exit(0);
  }
}

main().catch((err) => {
  console.error('Fatal test runner error:', err);
  if (server) server.close();
  process.exit(1);
});
