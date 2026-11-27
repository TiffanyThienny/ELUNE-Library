# Elunè Fix Log

Each fix was reproduced first with a failing check, except F-08, which was found by code inspection. Each one was then verified with the isolated suite:

```
cd backend
npx tsx tests/isolated-security-tests.ts      # result after all fixes: 53 passed, 0 failed
npm run build                                  # tsc: PASS
npm --prefix ../frontend run build             # PASS (after F-01 frontend change)
```

Revert any fix with `git diff -- <files>` and then manually undo just those hunks. Several of these files also contain your earlier uncommitted work, so **do not** run `git checkout` on them.

---

## F-01 · Static `/uploads` exposed private book documents (Critical)
- **Date:** session 1
- **Root cause:** `express.static` served the whole `UPLOAD_DIR`. Book documents and covers share that directory.
- **Fix:**
  - `/uploads` now serves only raster cover formats (`.jpg .jpeg .png .webp .gif`). It's an allowlist, so Windows variants like `x.pdf.` and `x.pdf::$DATA` can't get through. Everything else returns 404.
  - Documents are served only through the permission-checked `GET /api/books/:id/file`.
  - The frontend reader now always loads that endpoint. It was already sending the bearer token.
- **Files:** `backend/src/app.ts`, `frontend/src/components/PdfVisualReader.tsx`
- **Regression tests:**
  - F-01 static ×4
  - bypass variants ×5
  - cover control ×1
  - protected-endpoint matrix ×13
- **Verification:** pre-fix 4 FAIL (200 with PDF bytes) → post-fix PASS.

## F-02 · Insecure `JWT_SECRET` fallback (High)
- **Root cause:** `env.ts` fell back to a hardcoded secret that is published in the docs, for any `NODE_ENV`.
- **Fix:**
  - Added an exported `validateEnv()`. Outside `development`/`test`, which includes an unset `NODE_ENV`, startup throws if `JWT_SECRET` is missing, publicly known, or shorter than 32 characters.
  - Removed the unused `DATABASE_URL` credential literal.
- **Files:** `backend/src/config/env.ts`
- **Regression tests:**
  - F-02 ×5 (`validateEnv`)
  - CORS control ×1
  - Manual check: `NODE_ENV=production node -e "require('./dist/config/env')"` → refused to start.
- **Verification:** PASS. Local dev is unaffected because the local `.env` sets `NODE_ENV=development`.

## F-03 · Upload validation (Medium)
- **Root cause:**
  - The book `file` field also accepted image extensions, and covers accepted SVG.
  - Filter errors had no status, so they returned 500.
  - Every early-exit path in `uploadBook` left the multer files on disk.
- **Fix:**
  - `file` now takes documents only, and covers take raster images only (SVG removed).
  - Filter errors carry `statusCode: 400`.
  - `uploadBook` discards every request file in a `finally` unless the Book row was persisted.
- **Files:** `backend/src/middleware/upload.middleware.ts`, `backend/src/controllers/book.controller.ts`
- **Regression tests:** F-03 ×4
- **Verification:** pre-fix 4 FAIL (one returned 500, three left orphan files) → PASS.

## F-04 · Missing logout route (Low)
- **Root cause:** `logout` existed in `auth.controller.ts` but was never routed.
- **Fix:** added `router.post('/logout', logout)`. It is idempotent and needs no token, because the JWT is stateless.
- **Files:** `backend/src/routes/auth.routes.ts`, `backend/src/controllers/auth.controller.ts` (comment only)
- **Regression tests:** F-04 ×2
- **Verification:** pre-fix 404 → PASS.

## F-06 · Book delete left files on disk (Low)
- **Fix:** after the row is deleted, `deleteBook` removes the stored document and the uploaded cover. It only touches multer-generated `book-*` names inside `UPLOAD_DIR`, via `path.basename`, so traversal paths and seed URLs are ignored.
- **Files:** `backend/src/controllers/book.controller.ts`
- **Regression tests:**
  - F-06 owner delete
  - forbidden-delete control
- **Verification:** pre-fix FAIL → PASS.
- **Not done:** the 19 existing PDFs in `backend/uploads/` were not touched. Deleting them needs your approval.

## F-07 · AI and audio endpoints lacked book access checks (High)
- **Fix:**
  - New `ensureBookAccess()` in `utils/bookAccess.util.ts` (404/403 using `canUserAccessBook`). It is applied to:
    - book and chapter summaries
    - ask
    - flashcards (GET and POST)
    - quiz (GET and POST)
    - mindmap
    - chapter audio
  - Chapter audio also checks that the chapter belongs to `:bookId`.
- **Files:** `backend/src/utils/bookAccess.util.ts` (new), `backend/src/controllers/ai.controller.ts`, `backend/src/controllers/audio.controller.ts`
- **Regression tests:**
  - F-07 ×11, including owner control and cross-book chapter
- **Verification:** pre-fix 10 FAIL → PASS.

## F-08 · Bookmark/note paragraph anchor IDOR (Medium)
- **Fix:** `ensureParagraphAnchorAccess()` checks that the content block belongs to the chapter, the chapter belongs to the book, and the user can access that book. It runs before bookmark and note creation.
- **Files:** `backend/src/utils/bookAccess.util.ts`, `backend/src/controllers/bookmark.controller.ts`, `backend/src/controllers/note.controller.ts`
- **Regression tests:** F-08 ×5
- **Verification:** post-fix PASS. The pre-fix behaviour was found by code inspection only and never executed.
- **Compatibility:** the existing `run-tests.ts` creates bookmarks and notes with consistent fixture IDs, so it should still pass. That is UNVERIFIED, because the suite is BLOCKED.

---

# Session 3: PDF upload core flow

Verification commands (all executed this session):
```
npm --prefix backend run build                 # tsc: PASS
npm --prefix frontend run build                # tsc + vite: PASS
npx oxlint                                     # 0 errors, 85 warnings
cd backend && npx tsx tests/isolated-security-tests.ts   # 92 passed, 0 failed (3 consecutive runs)
cd backend && npx tsx ../frontend/tests/unit-tests.ts    # 25 passed, 0 failed
```
None of these touch Postgres; `run-tests.ts` was **not** run.

## F-09 · Upload timeout and duplicate books on retry
- **Root cause:**
  - The client timeout was a fixed 15 s. The transfer alone can take minutes, while the measured server parse time is under 1 s.
  - After a timeout the client couldn't learn the server's outcome, so retrying could duplicate the book.
- **Fix:**
  - `computeUploadTimeoutMs`: 30 s + size at 200 KB/s + 30 s, clamped to 60–290 s. That stays under Node's default 300 s `requestTimeout`.
  - The client sends a `clientUploadId` and reuses it for the same file and metadata.
  - The server keeps an in-memory, per-user registry:
    - A retry while the first attempt is processing gets 409.
    - A retry after completion returns the same book with `deduplicated: true`.
    - A failed attempt can be retried.
  - New owner-scoped endpoint `GET /api/books/upload-status/:clientUploadId`.
  - On `CLIENT_TIMEOUT`, `NETWORK_ERROR` or 409, the UI polls the status (6 × 5 s). It does not resend while the outcome is uncertain, and it never uses mock data in real-backend mode.
- **Files:**
  - `backend/src/services/uploadIdempotency.service.ts` (new)
  - `backend/src/controllers/book.controller.ts`
  - `backend/src/routes/book.routes.ts`
  - `frontend/src/utils/uploadReliability.ts` (new)
  - `frontend/src/services/api.ts`
  - `frontend/src/pages/UploadBookPage.tsx`
- **Tests:** isolated F-09 ×8; unit timeout ×5, fingerprint/id ×3, reconcile ×4.
- **Limitation:** state is in-memory and per-instance. See QA report.

## F-10 · PDF cache isolation
- **Fix:**
  - IndexedDB v2 keys entries by `userId::bookId`. Unscoped v1 entries are dropped on upgrade.
  - Removed the "latest PDF" fallback.
  - Before rendering a cache hit, the reader asks `/processing-status`. A 401, 403 or 404 purges the entry and shows "Access denied". Only a network failure allows the offline copy.
  - The cache is cleared on logout and on any 401.
  - A load sequence guard discards in-flight loads of a previous book.
  - Error states are split into denied, missing, network and invalid.
  - `ReaderContext` no longer falls back to localStorage outside demo mode, and never on 401, 403 or 404.
- **Files:**
  - `frontend/src/utils/pdfCachePolicy.ts` (new)
  - `frontend/src/utils/localBookStorage.ts`
  - `frontend/src/components/PdfVisualReader.tsx`
  - `frontend/src/context/AuthContext.tsx`
  - `frontend/src/context/ReaderContext.tsx`
  - `frontend/src/services/api.ts`
  - `frontend/src/pages/UploadBookPage.tsx`
- **Tests:** unit cache ×8. Browser/IndexedDB behaviour is **UNVERIFIED**.

## F-11 · AI response schema mismatch
- **Fix:** `aiResponse.ts` normalizes both the real backend shapes and the demo mock shapes. `SummaryPanel` and `AIChat` use it and show an explicit error on empty payloads.
- **Tests:** unit ×5.

## F-12 · Cover access policy and resolution
- **Fix:**
  - Non-public covers are served only with an HMAC-SHA256 signed URL (`exp` + `sig`, 6 h, key derived from `JWT_SECRET`). The signed URL is issued only in access-checked responses: book detail, list, my-uploads, library, reader and admin.
  - Unreferenced images return 404.
  - Signed covers are sent with `Cache-Control: private`.
  - The frontend resolves `coverUrl` against the API origin via `resolveAssetUrl`, in four components.
- **Files:**
  - `backend/src/utils/coverUrl.util.ts` (new)
  - `backend/src/app.ts`
  - `backend/src/controllers/{book,admin,reader}.controller.ts`
  - `frontend/src/components/BookCard.tsx`
  - `frontend/src/pages/{BookDetailPage,PersonalLibraryPage,admin/AdminPendingReviewsPage}.tsx`
- **Tests:** isolated F-12 ×10.

## F-14 · Retired Gemini model
- **Fix:** `GEMINI_MODEL` env, default `gemini-2.5-flash`, which Google's deprecations page lists with no shutdown date.
- **Files:** `backend/src/config/env.ts`, `backend/src/services/ai.service.ts`
- **Not done:** `.env.example` is write-protected by the agent config. Add `GEMINI_MODEL=gemini-2.5-flash` there manually.
- **Test:** BLOCKED (no key).

## F-17 · Placeholder AI fallbacks
- **Fix:** the summary, chapter summary, Q&A, flashcard and quiz fallbacks are now extractive from the book's own text. Results are marked `source: 'extractive-fallback'`. The quiz is empty when there are fewer than two chapters.
- **Tests:** isolated CORE AI ×3 (summary, chapter, Q&A). Flashcards and quiz compile but were not executed.

## F-19 / F-20 / F-21 / F-22 / F-23 · Upload and storage hardening
- **F-19:** cover magic-byte check. Client `coverUrl` is accepted only as `https:`.
- **F-20:** delete skips files still referenced by another book.
- **F-21:**
  - CORS allows the `Range` header and exposes `Accept-Ranges`, `Content-Range`, `Content-Length` and `Content-Encoding`.
  - `/file` sends `Content-Type: application/pdf` and `Cache-Control: private, no-store`.
- **F-22:** text-less PDFs are classified IMAGES, VECTOR_ONLY or BLANK, each with an honest message. `isScanned` keeps its meaning of "no selectable text".
- **F-23:**
  - Success requires a persisted book id.
  - Storage names use `crypto.randomBytes`.
  - Size messages use the configured `MAX_FILE_SIZE_MB`.
  - Rejected files are unlinked before the response is flushed.
- **Files:**
  - `backend/src/controllers/book.controller.ts`
  - `backend/src/middleware/{upload,error}.middleware.ts`
  - `backend/src/services/document.service.ts`
  - `backend/src/app.ts`
- **Tests:** CORE ×13.

**Revert:** every change is in the files listed above. All new files are untracked and can simply be removed. For the modified files, undo only these hunks with `git diff -- <file>`. Do not `git checkout` them, because they also contain your earlier uncommitted work.

---

# Session 4: EPUB rejection and upload failure handling

Verification (executed sequentially on the final code, after all edits):
```
npm --prefix backend run build              # tsc: PASS (exit 0)
npm --prefix frontend run build             # tsc + vite: PASS (exit 0)
cd backend && npx tsx tests/isolated-security-tests.ts   # 102 passed, 0 failed
cd backend && npx tsx ../frontend/tests/unit-tests.ts    # 25 passed, 0 failed
npx oxlint                                  # 0 errors, 85 warnings (unchanged)
```
Note: two earlier runs in this session raced with concurrent test-file edits and were discarded. Only the sequential run above counts.

## F-24 · EPUB stored as binary "text"
- **Fix:**
  - `upload.middleware.ts` rejects `.epub` (any case) in the multer filter with 415 `UNSUPPORTED_FORMAT`. The message points users to PDF, TXT or MD. Because the filter runs before multer writes, there is no file on disk, no book, and no idempotency entry.
  - The controller has the same check as defence in depth.
  - `parseEpub` now throws instead of reading ZIP bytes as UTF-8.
  - The upload page refuses `.epub` with the same message, and EPUB was removed from `accept` and the help text.
- **Files:**
  - `backend/src/middleware/upload.middleware.ts`
  - `backend/src/controllers/book.controller.ts`
  - `backend/src/services/document.service.ts`
  - `frontend/src/pages/UploadBookPage.tsx`
- **Tests:** isolated ×4: `.epub` → 415 with no file or book, `.EPUB`, EPUB renamed to `.pdf` → 400 with no orphan, `parseEpub` throws.

## F-27 · Upload failure handling
- **Fix:**
  - **DB write fails after the file was stored.** The response is a generic 500 `UPLOAD_FAILED` with no internal message. The PDF and cover are removed (sync before the response, async as a backstop), and the idempotency attempt is marked `failed` so a retry works.
  - **Library-link (`userBook.upsert`) fails after the book exists.** The response is still 201 with `libraryLinked: false` and a message saying it will appear shortly. The file is kept. `GET /api/library` already re-links every book the user uploaded.
  - **Any other error after persistence.** The response is 201 `{ book: { id }, partial: true }` instead of a false "upload failed".
  - **Cleanup.** `storage.deleteFile` now accepts only bare names, so `../` is ignored, and treats ENOENT as success. Request cleanup uses `rm --force` semantics, so running both cleanup passes is harmless. Cleanup only ever touches files multer created for this request (fresh random names), and book deletion keeps the reference-count check from session 3.
  - **Error handler.** 4xx errors return the stable `code` (for example `UNSUPPORTED_FORMAT`, `INVALID_FILE_TYPE`) and never a stack.
  - **Frontend.** The upload page shows the server's note for `partial` or `libraryLinked: false` results.
- **Files:**
  - `backend/src/controllers/book.controller.ts`
  - `backend/src/services/storage.service.ts`
  - `backend/src/middleware/error.middleware.ts`
  - `frontend/src/pages/UploadBookPage.tsx`
- **Tests:** isolated ×6:
  - DB failure: cleanup and no leak
  - DB failure: then retry once, with no duplicate
  - link failure: 201 + file kept
  - `libraryLinked: true` on success
  - deleting a book whose file is already gone
  - traversal refused + repeated delete
- **Not verified:** a real Postgres failure mode (for example a constraint violation inside the nested create), because the DB suite is still BLOCKED.

---

# Session 5: PDF reading pipeline fixes

Verification (executed sequentially on final code):
```
npm --prefix backend run build              # PASS
npm --prefix frontend run build             # PASS
cd backend && npx tsx tests/isolated-security-tests.ts   # 102 passed, 0 failed
cd backend && npx tsx ../frontend/tests/unit-tests.ts    # 25 passed, 0 failed
```
End-to-end pipeline test (text-based PDF against real DB, cleaned up after):
```
Upload -> 201, READY, isScanned=false, 1 chapter extracted
Reader -> 200, chapter with content blocks, first block text matches PDF
AI summary -> 200, extractive fallback from the book's own text
AI Q&A -> 200, answer quotes the book's content
File download -> 200, application/pdf, exact bytes match
```

## Root causes found and fixed

### Mode switching forced PDF regardless of user choice (Issues 3, 5)
- **Root cause:** `isScannedDocument` was computed independently and OR'd into the
  render condition `{readerMode === 'pdf' || isScannedDocument ? <PdfVisualReader> : <text>}`.
  When it was true (e.g. no chapters), BOTH modes showed the PDF reader.
  A second `useEffect` auto-detected the mode and overrode the user's manual
  selection on every chapter change.
- **Fix:** The render condition now uses only `readerMode`. The auto-detection
  runs once per book (tracked with `lastBookIdRef` and `userSelectedMode`), not
  on every chapter change. Manual mode buttons set `userSelectedMode = true`.
- **Files:** `frontend/src/pages/ReaderPage.tsx`

### PDF zoom didn't enlarge the page (Issue 4)
- **Root cause:** the `<canvas>` had `max-w-full`, which constrained its CSS
  display width to the container. Zooming increased the canvas resolution but
  not the visual size.
- **Fix:** the `maxWidth` style is `none` when zoomed in (scale > 1.2) and
  `100%` otherwise. The container has `overflow-auto` for scrolling.
- **Files:** `frontend/src/components/PdfVisualReader.tsx`

### Audio/TTS never played (Issue 6)
- **Root cause:** `loadChapterAudio` set `audioUrl` to the track's virtual
  `audioUrl` field (`/audio/stream/bookId/chapterId.mp3`), which has no real
  audio file behind it. The HTML5 Audio element failed silently. Because
  `audioUrl` was truthy, the AudioPlayer showed the broken HTML5 player
  instead of the working Web Speech TTS path.
- **Fix:** `loadChapterAudio` now sets `audioUrl` to `null` and clears the
  audio element. The AudioPlayer falls through to the Web Speech TTS path,
  which reads the chapter's content blocks aloud. Audio segments are kept
  for potential future use. Switching books cancels speech and resets audio.
- **Files:** `frontend/src/context/ReaderContext.tsx`

### What was NOT a bug
The user's uploaded book was a 633-page scanned PDF with no selectable text.
For that specific book:
- Text mode correctly shows nothing (no extracted text exists).
- AI correctly returns "This book does not contain readable text."
- Audio correctly shows "Audio Unavailable" (no text to read).
- PDF mode is the only useful mode for scanned PDFs.
This is honest behaviour, not a bug. A text-based PDF was verified to work
end-to-end: upload, extraction, reader, AI summary, Q&A and file download.

---

# Session 6: Reader pipeline — progress, summary cache, cover UI

Verification (sequential, final code):
```
npm --prefix backend run build              # PASS (exit 0)
npm --prefix frontend run build             # PASS
cd backend && npx tsx tests/isolated-security-tests.ts   # 104 passed, 0 failed
cd backend && npx tsx ../frontend/tests/unit-tests.ts    # 25 passed, 0 failed
npx oxlint                                  # 0 errors, 88 warnings
```
Also verified against the real local `elune` DB with the demo account (read-only
checks + one progress/bookmark write that is idempotent and non-destructive).

## F-28 · Reading progress stuck at 0% (field-name mismatch)
- **Root cause (confirmed against real DB):** the reader frontend posts
  `{ chapterId, contentBlockId, pageNumber, progressPercentage }` to
  `POST /api/reader/:id/progress`, but `saveReadingProgress` read
  `currentChapterId / currentContentBlockId / currentPage`. Those were always
  `undefined`, so `currentPage` stayed at 1 and the chapter/block were never
  saved. (The other endpoint, `PUT /api/books/:id/progress`, already used the
  frontend names, so the two disagreed.)
- **Evidence:** posting `pageNumber: 3` then re-reading returned `currentPage: 1`
  before the fix; `currentPage: 7` after.
- **Fix:** `saveReadingProgress` now accepts both naming conventions.
- **Also:** `debouncedSaveProgress` computes a chapter+block-based percentage
  when page-based progress is 0 (common for PDFs with many pages but one
  chapter), so progress advances as the reader moves through paragraphs.
- **Files:** `backend/src/controllers/reader.controller.ts`, `frontend/src/context/ReaderContext.tsx`
- **Tests:** isolated ×2 (both endpoints), plus real-DB verification.

## F-29 · Summaries showed the upload description, not the book
- **Root cause:** `summarizeBook`/`summarizeChapter` cache results in the DB.
  Summaries generated before the session-3 extractive-fallback fix still held
  `book.description`. The frontend had no way to request a fresh one.
- **Evidence:** cached summary `quickOverview` was the "Uploaded volume ..."
  description; with `?refresh=true` it became the book's real Chapter 1 text
  (`source: extractive-fallback`).
- **Fix:** `aiService.summarizeBook/summarizeChapter` take a `refresh` flag; the
  SummaryPanel regenerate button passes `refresh=true` to bypass the stale cache.
- **Files:** `frontend/src/services/api.ts`, `frontend/src/components/SummaryPanel.tsx`

## F-30 · Cover upload box could overflow; no preview
- **Fix:** the cover upload card is `overflow-hidden`, shows a 24×32 preview
  with the file name (wrapped) once a file is chosen, and a "Remove cover"
  action. Long names use `break-all`.
- **Files:** `frontend/src/pages/UploadBookPage.tsx`

## Clarifications (not bugs, confirmed against the real DB)
- **Cover "missing":** every book in the DB has `coverUrl: null` because no cover
  was uploaded. BookCard and the detail pages already render the gradient
  fallback. Uploading a cover now shows a preview and persists.
- **"Untitled Chapter" / empty text / audio unavailable:** the books showing
  these are scanned PDFs (`isScanned: true`, 0 chapters, e.g. "Dokumen Scan
  Fotokopi", "sdvfd"). There is no extractable text, so the honest states are
  correct. A text-based book ("Sejarah Rahasia Kuno") has 1 chapter with real
  text, a working summary, Q&A, and now progress — verified end to end.

---

# Session 7: Single PDF reader + summary-narration audio (BROWSER VERIFIED)

This session is the first with **real browser verification**. A CDP harness drives
the already-installed headless Chrome against the running dev servers — no new
dependency (Node 24's native WebSocket + Chrome DevTools Protocol).

Verification:
```
npm --prefix backend run build              # PASS
npm --prefix frontend run build             # PASS
cd backend && npx tsx tests/isolated-security-tests.ts   # 104 passed, 0 failed
cd backend && npx tsx ../frontend/tests/unit-tests.ts    # 25 passed, 0 failed
npx oxlint                                  # 0 errors, 84 warnings (was 90)
node frontend/tests/browser-smoke.mjs       # 9/9 passed (headless Chrome)
node frontend/tests/browser-audio-check.mjs # summary generated + Listen speaks it
```

## Product change: one PDF reader (Text/PDF toggle removed)
- **Why:** the Teks/PDF-Asli toggle was confusing and, as the baseline browser
  run proved, text-based books defaulted to text mode and never rendered a PDF
  canvas (`canvas=none`). The toggle "removed" check only "passed" earlier
  because the whole reader hadn't rendered.
- **Change:** `ReaderPage` now renders a single `PdfVisualReader`. Removed the
  mode toggle, the text-blocks rendering path, the font-size controls (only
  relevant to text mode), and the `isScannedDocument`/`isDummyBlock` branching.
  Text extraction stays server-side for AI only.
- **Files:** `frontend/src/pages/ReaderPage.tsx`

## PDF render crash on saved page (BROWSER-CAUGHT)
- **Root cause:** the saved reading position (`initialPage`) could exceed the
  loaded PDF's page count, so `doc.getPage(currentPage)` threw
  "Invalid page request" and the canvas stayed at the empty default (300x150).
  Found only via the browser console-error capture; builds and unit tests were green.
- **Fix:** clamp `currentPage` to `[1, doc.numPages]` when the document loads,
  and clamp again inside the render effect.
- **Files:** `frontend/src/components/PdfVisualReader.tsx`
- **After fix (browser):** canvas renders 734x950 (a real page); zoom in 734 -> 826.

## Audio now reads the generated summary (not chapter text)
- **Change:** `AudioPlayer` was rewritten. It reads `ReaderContext.summaryText`
  (published by `SummaryPanel`) via the Web Speech API, chunked by sentence,
  with Listen / Pause / Resume / Stop. It is disabled until a summary exists,
  stops on book switch and unmount, and shows "Audio Unavailable" only when the
  browser has no speech engine. No audio file is generated and none is claimed.
- **Files:** `frontend/src/components/AudioPlayer.tsx`, `frontend/src/components/SummaryPanel.tsx`,
  `frontend/src/context/ReaderContext.tsx`
- **Browser-verified:** with instrumented `speechSynthesis.speak`, clicking
  Listen spoke text starting "Chapter 1: The Hidden" — exactly the on-screen
  summary. Listen is disabled on a scanned book (no summary).

## Page bookmarks for the PDF reader
- **Change:** a header "Bookmark" button toggles a bookmark on the current PDF
  page (`ReaderContext.togglePageBookmark` / `isPageBookmarked`). It reuses the
  existing bookmark API (anchored to the first content block, storing the real
  `pageNumber`). Opening a bookmark navigates with `?page=N`; the reader jumps
  to that page via `setPdfPage`. Verified against the real DB: bookmark persists
  across refresh.

## New browser test harness (no new dependency)
- `frontend/tests/browser-smoke.mjs` — 9 checks: boot, login, reader loads,
  toggle gone, canvas renders, zoom enlarges, summary is real text, audio
  control present, no console errors.
- `frontend/tests/browser-audio-check.mjs` — asserts Listen speaks the summary
  and is disabled without one.
- Both launch headless Chrome/Edge via CDP over Node's native WebSocket.

---

# Session 8: Full-book summary, summary narration, PDF progress (BROWSER VERIFIED)

Verification (sequential, final code; dev servers running and serving the updated files via Vite HMR):
```
npm --prefix backend run build                 # PASS
npm --prefix frontend run build                # PASS
cd backend && npx tsx tests/isolated-security-tests.ts   # 104 passed, 0 failed
cd backend && npx tsx ../frontend/tests/unit-tests.ts    # 27 passed, 0 failed (+2 progress)
node frontend/tests/browser-reader-check.mjs   # 16/16 (headless Chrome, real backend + local DB)
node frontend/tests/browser-smoke.mjs          # 9/9
npx oxlint                                     # 0 errors, 85 warnings
```

## F-31 · "Failed to summarize book" — root cause
- Reproduced on the 633-page book "sdvfd": `POST /api/ai/summarize/book/:id` → HTTP 500.
  Backend log: `This book does not contain readable text`.
- A read-only probe of the stored PDF: 30 of 633 pages sampled, **0 characters of text,
  all 30 pages paint raster images**. It is a scanned document with no text layer.
- No OCR engine exists: no `tesseract`/`ocrmypdf` on PATH, no `tesseract.js`, no `canvas`.
- The controller turned this expected condition into a generic 500 "Failed to summarize book".
- Separately, `GEMINI_API_KEY` is a placeholder (checked without printing it), so even
  text books get the labelled extractive fallback, not an AI summary.
- **Fix:** a typed 422 `NEEDS_OCR` (or `NO_EXTRACTABLE_TEXT`) with an honest message;
  other failures return a generic 500 with no internals.

## F-32 · Full-book summary
- Summarizes **every** chapter (was `take: 6`, 1500 chars each).
- With Gemini: bounded map-reduce (12,000-char chunks, at most 12, sampled evenly
  across the whole book), then one combined JSON summary.
- Without Gemini: an extractive summary sampling sentences across the whole book,
  tagged `source: 'extractive-fallback'` with a `fallbackReason`. It never falls back
  to the title or upload description.
- Cached summaries without a `source` tag (old placeholder logic) are ignored and regenerated.
- UI: one "Generate Book Summary" button, a regenerate icon, a source label
  ("AI-generated" vs "Extractive summary — not AI-written"), the "needs OCR" state,
  and a guard against a late response for a previous book.
- **Files:** `backend/src/services/ai.service.ts`, `backend/src/controllers/ai.controller.ts`,
  `frontend/src/components/SummaryPanel.tsx`

## F-33 · Progress stuck at 0% on the PDF
- **Root cause:** the save effect ran only `if (book && currentChapter)`. A scanned PDF
  has 0 chapters, so progress was never computed or saved, whatever page you were on.
  The percentage also updated only inside a 3.5 s debounce, and `onPageChange` fired
  only after a page render finished (fast navigation cancelled renders).
- **Fix:**
  - `progress = floor(page / totalPages × 100)`, clamped 0–100, using the page count
    reported by pdf.js (`utils/readingProgress.ts`).
  - The indicator updates immediately. Saves are debounced (1.2 s) and the pending save
    is flushed, never dropped, on book switch or unmount.
  - Tracking starts only after the saved position is restored, so the initial load never
    overwrites it with page 1. Per-book page state is reset on book switch.
  - `PdfVisualReader` reports every page change immediately with the real page count.
  - `chapterId` is optional in the progress payload.
- **Files:** `frontend/src/context/ReaderContext.tsx`, `frontend/src/components/PdfVisualReader.tsx`,
  `frontend/src/utils/readingProgress.ts` (new), `frontend/src/services/api.ts`

## Browser evidence (`browser-reader-check.mjs`)
- Scanned book: single summary button; "This PDF needs OCR" message; Listen disabled.
- Page 18/633 → 2%; Next → 19 → 3%; Prev → 18; jump to 317 → 50%; backend row shows
  `currentPage: 317, progressPercentage: 50`; after a browser reload page 317 and 50% are
  restored. The original saved position was restored at the end of the test.
- Switching to another book starts at that book's own page (1), not 317.
- Text book: summary built from the book text, labelled `extractive-fallback`; regenerate
  returns book content; Listen narrates exactly the displayed summary (479 chars).

## Known follow-ups
- Legacy `run-tests.ts` asserts 400/500 for a text-less summary; it is now 422. Not run
  (shared DB), so not updated without being able to verify it.
- OCR for scanned PDFs needs approval (options in `TEST_PLAN.md`).
- A real AI summary needs a valid `GEMINI_API_KEY` in `backend/.env` (user action).

---

# Session 9: Production "Access denied", AI honesty, notes UI (ELUNE-Library-main, BROWSER VERIFIED)

Worked only in `C:\1.PROJECT\ELUNE-Library-main`. The PAPER project, its backend (port 5000) and
its database `elune` were not modified.

## F-34 · "Access denied — You no longer have access to this book" (production)
- The live build has `API_BASE_URL="http://localhost:5000"` and `MOCK_FALLBACK_ENABLED=true`:
  Vercel has no `VITE_API_URL`, so the site runs in browser-only demo mode; `uploaded-<ts>` ids
  exist only in the visitor's browser.
- `PdfVisualReader.probeBookAccess` used a raw `fetch` to `http://localhost:5000/.../processing-status`.
  On a machine where Chrome allows local-network access and any server listens on 5000 (here: the
  PAPER backend), that server answers 404 -> classified "denied" -> the cached PDF was deleted.
- Reproduced on https://elune-gis.vercel.app (`tests/browser-demo-access-check.mjs`: HTTP 404,
  "Access denied", cache purged). Fixed build: 9/9, no localhost request, PDF kept.
- **Fix:** `resolveAccessAuthority` (pdfCachePolicy.ts): in demo mode the demo store decides for its
  own books; an https page never calls an http://localhost API. Real-backend mode is unchanged
  (401/403/404 still purge).
- The purge already removed the affected user's local copy: it must be re-selected once in the reader.

## F-35 · No fabricated AI output
- Demo store: summary / Q&A / flashcards / mind map returned canned or invented text; now 503
  `AI_BACKEND_NOT_CONFIGURED`. Demo progress was a hard-coded 20%; now stored per user+book.
- Backend: without `GEMINI_API_KEY` Q&A returned a passage as the answer (and saved it as history),
  the summary substituted an extractive one, the mind map invented nodes. Now 503 `AI_NOT_CONFIGURED`
  (names the variable) or 502 `AI_PROVIDER_ERROR` (sanitized); nothing is cached on failure; only
  `source: 'ai'` summaries are served from cache.

## F-36 · Notes could not be created in the PDF reader
- `addPageNote` existed but no UI used it. NotePanel now has add (page-level, empty and double-submit
  guarded, success/error messages), edit, delete, and "Jump" (PdfVisualReader honours `pageRequest`).

## F-37 · Smaller fixes
- Bookmarks / Notes pages showed the placeholder "Book Title" (API returns flat `bookTitle`).
- Per-book note/bookmark lists now check book access (they embed paragraph text).
- Demo reader matched books by digits only (`replace(/\D/g, '')`); exact id now.
- Bookmark button errors are shown instead of being unhandled rejections.
- Baseline migration `20261004140558_init` was stale (old schema); regenerated from schema.prisma and
  verified with `migrate deploy` on an empty DB (zero drift).
- Startup log printed a hard-coded database name; now the real target (no credentials).

## Verification (local, isolated DB `elune_library_main`, backend :5050, frontend :5173)
```
backend build / frontend build / prisma validate      PASS
isolated-security-tests.ts                            107/107
frontend unit-tests.ts                                32/32
run-tests.ts (DB integration, isolated DB)            17/17 suites
browser-e2e-local.mjs                                 60/60
browser-e2e-local.mjs PHASE=verify (after restart)    6/6
browser-demo-access-check.mjs (fixed build, https)    9/9
```

## Known follow-ups
- Production has no backend. Needs: hosted backend + PostgreSQL + persistent file storage,
  `VITE_API_URL` on Vercel, `GEMINI_API_KEY`.
- OCR uses the Windows OCR engine; it cannot run on a Linux host.
- Notes/bookmarks require a content block (NOT NULL schema): none on a scanned PDF before OCR.
- Upload trusts client `extractedChapters` when server extraction finds no text.
- The reader does not poll while a book is PROCESSING (refresh needed after OCR).

---

# Session 10: The three browser failures from the 57/60 run (BROWSER VERIFIED)

## My Library title / My Library cover: test timing, plus real robustness gaps
- Cold-backend timeline of the first render: `loading@776ms -> listed@982ms`. The original
  check read the page immediately after the redirect, i.e. during the correct loading state;
  it could not be reproduced warm (title rendered 2 ms after the redirect). The wait in
  browser-e2e-local.mjs is therefore justified; it now logs this timeline as evidence.
- Real gaps fixed: errors were swallowed (a failed or 401 request showed "You haven't uploaded
  any books"); `Promise.all` dropped both lists if one failed; a failed cover image stayed broken;
  `GET /api/library` ran one sequential upsert per upload on every call.
- Fix: `Promise.allSettled`, error banner with "Try again" / "Sign in", `CoverImage` component
  (title placeholder on missing or failed cover, never an unsigned retry) in My Library,
  BookCard and the detail page, `createMany({ skipDuplicates })` in library.controller.ts.

## Switching books: two real bugs
1. OCR resume used the last page WITH TEXT, so a trailing blank page never counted as done:
   every re-run re-OCR'd it, set the book back to PROCESSING (reader stuck on "Preparing your
   book...") and added an empty "Pages 3–3" chapter (DB rows confirmed). Fix:
   `lastProcessedPage` from the batch ranges; a finished book is a 200 no-op. The reader now
   polls processing status and reloads when processing ends.
2. `loadBook` had no guard against late responses. Reproduced with a 3 s delayed reader
   response for book A after opening B: URL /read/B showed A (title, 400 pages) and A's
   progress was overwritten (317 -> 1). Fix: load sequence number in ReaderContext (also for
   audio segments). After: B stays B, A keeps 317.

## Verification
```
browser-switch-library-check.mjs (new)   before guard: 25/28 (race reproduced), after: 28/28
browser-e2e-local.mjs                     60/60
browser-demo-access-check.mjs             9/9
isolated-security-tests.ts                108/108   unit-tests.ts 32/32   run-tests.ts 17/17
backend + frontend builds                 PASS
```
Leftover test data: empty "Pages 3–3" chapters on earlier test books in elune_library_main
(created by the bug; not deleted).

---

# Session 11: OCR, Gemini diagnostics, Q&A retrieval, generated audio, categories (BROWSER VERIFIED)

Approved by the user: Tesseract 5 install (winget, per-user) + `ind` traineddata; new table
`book_pages` (additive migration 20261119140000_add_book_pages, applied to elune_library_main only);
Gemini TTS for generated audio.

## OCR (page level)
- Engine: Tesseract 5.4 `ind+eng` (Windows OCR on this PC: en-US/en-GB only). Pages rendered with
  Windows.Data.Pdf (scripts/render-pages-windows.ps1). PaddleOCR not used (second runtime, ~1 GB).
- `book_pages`: one row per page (PENDING/DONE/EMPTY/FAILED, source TEXT_LAYER/OCR, attempts, error,
  engine, language, fileHash). Text stays in content_blocks with its page number.
- Only pages without a text layer are OCR'd (mixed PDFs now work; before, OCR refused any PDF with a
  text layer). Atomic claim per page -> no duplicate text. Failed pages retried up to OCR_MAX_ATTEMPTS.
  Restart releases a book stuck in PROCESSING; the next start resumes the remaining pages.
- Optional page range; the UI (new OcrPanel in the Summary tab; before, NO OCR button existed although
  messages referred to one) asks for confirmation above 50 pages.
- Reader no longer blocks while OCR runs (banner + polling).
- Verified on real output: Indonesian/English pages exact; blank page EMPTY; text-layer page untouched;
  broken language -> FAILED attempts 1 -> retry DONE attempts 2; kill at 10/12 pages -> resume 2 -> 12
  pages, one block each.

## Gemini
- One classifier: AI_NOT_CONFIGURED / INVALID_KEY / PERMISSION_DENIED / MODEL_UNAVAILABLE /
  QUOTA_EXCEEDED / RATE_LIMITED (per-minute vs per-day from QuotaFailure details) / TIMEOUT /
  NETWORK_ERROR / SERVICE_UNAVAILABLE. Keys redacted. Timeout GEMINI_TIMEOUT_MS on every call (none before).
- Diagnostics: `npm run ai:check [-- --generate]`, `GET /api/admin/ai/diagnostics` (admin). Real request
  with a fake key -> HTTP 400 -> AI_INVALID_KEY.
- Test seam GEMINI_API_BASE (non-production, localhost only) + tests/gemini-standin.mjs (NOT Gemini).

## Q&A retrieval
- Page chunks (1200 chars, overlap 200) with page + chapter, BM25, id+en stopwords. No match -> "could
  not be found in the book" without an AI call (before: opening pages were sent). Citations verified
  against the supplied pages; invented ones removed; `sources` returned. Unused retrieval functions that
  fell back to title/description removed.

## Audio
- Placeholder TTS provider (fake URL saved as audio) removed. Gemini TTS narration of the AI summary,
  WAV cached per (model, voice, text) hash, served only via access-checked endpoint. Player: generate,
  play, pause, resume, stop; browser voice kept as labelled fallback with id/en voice selection.

## Categories
- Delete in use -> 409 unless `reassignTo` (books moved in one transaction); duplicate -> 409; slug
  follows renames; upload validates categoryId. Admin UI: edit + delete with reassignment.

## Other
- `?page=N` links (Bookmarks/Notes pages) opened at the saved position instead of N; fixed.
- Failed summary regeneration kept the old summary on screen; Notes/Bookmarks page delete errors shown.
- Vite build warns when VITE_API_URL is missing / localhost / not https.

## Verification
```
isolated 119/119  unit 32/32  integration 17/17  builds PASS
ocr-live-check.mjs (setup/small/rest/fail/retry/interrupt/resume)   all PASS
browser-e2e-local 60/60  switch/library 28/28  demo access 9/9
browser-ai-standin-check 30/30 (LOCAL STAND-IN, NOT GEMINI)
browser-categories-consistency-check 20/20   browser-ocr-ui-check 9/9
```
Real Gemini (summary, Q&A, TTS): BLOCKED — GEMINI_API_KEY is empty.

---

# Session 12 — Categories, whole-book summary, AI timeouts, scanned-book notes/bookmarks (2026-11-19)

## Root causes found
- Category dropdown empty: the isolated DB `elune_library_main` never had categories; only 3 leftovers of the category browser test ("QA Tujuan …"). The upload page also swallowed load errors (console only).
- AI Summary / Q&A failed in the browser: the API client aborts every request after 6 s unless a timeout is passed; AI calls passed none. Real Gemini calls take longer, so the UI showed "The server took too long to respond" while the backend kept working. (The stand-in answers instantly, so earlier browser tests did not see it.)
- Full-book summary read ~13% of a 633-page book: chunks of 12,000 chars, capped at 12 and sampled evenly. Chapter summaries used only the first 5,000 chars.
- Notes/bookmarks on the scanned book: impossible before OCR (they must point at a content block); OCR of "Hai" (started by its owner in the OCR panel, 08:29–09:03 UTC) created one block per page.
- Long OCR jobs exhausted the 300-requests/15-min API limit through status polling (panel 2.5 s + reader 3 s), after ~7 minutes.
- Notes could be deleted without confirmation; Notes/Bookmarks pages hid load errors; uncategorized books were shown under a non-existent "General" category.

## Data changes (approved)
- Created 6 categories (Philosophy, Psychology, Self Development, Technology, Literature, History), upsert by slug.
- Removed the 3 "QA Tujuan" test categories; their 4 test-account books moved to no category.

## Code
- backend/src/services/ai.service.ts: `chunkPagesForSummary` (every page, 60k-char parts, `[p. N]` markers, page ranges); map-reduce with hierarchical merge (>20 parts); part summaries stored as `summaries` rows `summaryType='book-part'` (keyed by sha256 of model+text) and reused; `generateText` retries per-minute rate limits / 5xx up to 3 times using Google's retryDelay (cap 65 s); `requestBookSummary` background job per book (waits 20 s, else 202 + progress; later requests join; errors delivered to the next request); `coverage` in the result; chapter summary uses the whole chapter (map-reduce when > one part).
- backend/src/controllers/ai.controller.ts: 202 `{state:'running', progress}`.
- backend/src/middleware/rateLimiter.middleware.ts + app.ts: GET `/books/:id/ocr` and `/books/:id/processing-status` skip the general limiter; own limit 120/min.
- book/reader/user controllers: "General" → "Uncategorized".
- frontend api.ts: AI timeouts (summary 60 s per poll, chapter 180 s, Q&A/flashcards/quiz/mind map 120 s); `summarizeBookComplete` polls the job.
- SummaryPanel: progress ("Summarizing part 7 of 19"), coverage line; new ChapterSummaryPanel (labels OCR page ranges as sections).
- UploadBookPage: loading / empty / error (+ Try again) states, "No category" option.
- NotePanel + NotesPage: inline delete confirmation; Notes/Bookmarks pages show load errors.
- Tests: isolated +5 (633-page coverage, hierarchical, reuse, retry, 202 job); new browser-scanned-book-check.mjs; stand-in understands page-range labels and merge prompts, counts rejected calls; categories test confirms deletion and cleans up its categories/book.

## Evidence
- OCR sample (test account, copy of "Hai", pages 1–15): 83 s (5.5 s/page; owner's full run ≈3.2 s/page), 14 text + 1 blank, 618 pending untouched, 16,290 chars; text identical to the owner's run for all 14 pages. Page 300 compared to the rendered scan: word-for-word except header ornament read as "&", printed page number (289) included, two line-break hyphens kept.
- Retrieval on the real OCR text: Dante/Troubador → pp. 385–404 (+ TOC p. 10); Joan of Arc → pp. 401–402; Osiris/Mithras → pp. 122–126; 0.5–1 s per question.

## Verification (final code)
```
backend isolated 124/124   integration 17 suites (28/28)   frontend unit 32/32   both builds OK
browser-e2e-local 60/60    switch/library 28/28    categories/consistency 22/22
browser-ocr-ui-check 9/9   browser-scanned-book-check 24/24 (real Tesseract, pages 1-15 of a 633-page scan)
browser-ai-standin-check 29/29 (LOCAL STAND-IN, NOT GEMINI)
browser-demo-access-check 9/9 (demo build over HTTPS on 127.0.0.1:8443)
```
Real Gemini (summary, chapter summary, Q&A, TTS): BLOCKED — GEMINI_API_KEY is empty.

## Session 13 — Generic / hallucinated book summary (2026-11-20)

### Root causes (verified)
1. **The reported text is not produced by this codebase.** The text "mme explores foundational principles…" / "Small consistent reading habits yield profound intellectual compounding" is hardcoded in `C:\1.PROJECT\PAPER\frontend\src\services\mockFallback.ts`. That mock builds a "summary" from title and author when there is no backend. The live bundle at https://elune-gis.vercel.app (`assets/index-r0RzjPMZ.js`) contains this string, so the live site is a stale build of that code. This folder's demo mode returns 503 AI_BACKEND_NOT_CONFIGURED for every AI endpoint, and the local DB has no "knk" book and no summary containing that text. Fix for the live site: deploy this folder (needs approval).
2. **Real Gemini could not answer:** `GEMINI_MODEL=gemini-2.5-flash` (backend/.env) returns 404 "no longer available to new users" for the new `AQ.` key; Google suggests `gemini-3.8-flash`. The free tier allows 20 requests/day per model.
3. **Gaps in this code:** nothing checked the summary against the book; page citations were not requested; there was no direct PDF input (a scanned book without OCR got 422).

### Changes
- `backend/src/services/summary-grounding.ts` (new): the grounding gate.
  - Every `(p. N)` must be a real page with text; invalid pages are removed.
  - Cited statements must share distinctive book words (words on 1–10% of pages) with the cited page ±1.
  - At least 70% of content words must occur in the book; title and author words are ignored.
  - At least 3 cited pages are required.
- `backend/src/services/ai.service.ts`:
  - Input `auto` (default) = original PDF via the Gemini Files API, which is 1 request and reads scanned pages too. It is deleted from Gemini right after use.
  - Fallback: the stored OCR/extracted text (map-reduce, ~1 request per 60k characters). There is no fallback on key, quota, rate or model errors.
  - Gate with one retry; then 502 AI_UNGROUNDED_SUMMARY and nothing saved.
  - Prompts forbid metadata-only and generic statements, require citations, and use PDF page positions.
  - Retries apply to upload and PDF calls as well. The part-cache key is now v2. Output from a test endpoint (GEMINI_API_BASE) is never cached.
  - Forced-input runs are diagnostics and are not saved.
- `backend/src/config/env.ts`: `SUMMARY_INPUT=auto|text|pdf`.
- `backend/src/services/gemini.util.ts`: redacts `AQ.` keys; a 404 names Google's suggested replacement model.
- `frontend/src/components/SummaryPanel.tsx`: shows what Gemini read and the grounding result; explicit titles for PDF_UNREADABLE / AI_UNGROUNDED_SUMMARY.
- Tests:
  - isolated: +2 (generic summary rejected and not saved; wrong-page and invalid-page checks); the stub now follows prompts.
  - stand-in: Files API emulation; it answers `{"readable": false}` to PDFs.
  - run-tests: scanned-without-text expectation updated.

### Data
19 `book-part` rows containing stand-in text were created on "Hai" by a local pipeline test and deleted right after. Hai then had 0 summary rows, as before. No other data was changed.

### Evidence (real Gemini, gemini-3.7-flash, PDF input, Hai, not saved)
- One upload of 31,756,262 bytes / 633 pages, 155 s.
- The summary names the real book (*The Secret History of the World*, Jonathan Black = Mark Booth); the DB metadata says "Hai" by "dnbs". "nama pena dari Mark Booth" appears only on PDF p. 632, which is cited.
- Gate: 89 cited pages (pp. 7–632), 20/21 cited statements supported, word ratio 0.99.
- Spot-checked on the cited pages:
  - 3500 (p. 212)
  - Lentera Osiris (pp. 112, 128)
  - apes (p. 120)
  - Ahriman (pp. 598–600)
  - Sufism (pp. 343–344)
  - Rabelais (p. 404)

### Results
- isolated 126/126
- grounding calibration on Hai text 6/6
- browser AI stand-in 31/31 (NOT Gemini)
- integration: all pass except 3 real-AI tests, which fail with 503 AI_MODEL_UNAVAILABLE because of GEMINI_MODEL=gemini-2.5-flash
- both typechecks and the frontend build OK

## Session 14 — Production architecture and deployment preparation (2026-11-20)

### Production root cause (verified)
- https://elune-gis.vercel.app is built by Vercel from GitHub `TiffanyThienny/ELUNE-Library` `main` @ `8c188fb` (2026-10-28), last built 2026-11-18. The build is `vercel.json` → `frontend/`.
- The live bundle's API base is `http://localhost:5000`. No `VITE_API_URL` is set, so the site runs in browser-only demo mode. **No production backend exists**: there is no hosted API URL in the code, the configs or the bundle.
- In that commit, `frontend/src/services/mockFallback.ts` produces the fake summary ("…intellectual compounding"). Gemini was never involved.
- This folder = that commit (ZIP from 2026-11-10) + all fixes from sessions 1–14 (174 changed, 22 new files). None of it has been pushed. `C:\1.PROJECT\PAPER` is a git clone at the older `4e54162`.

### Changes
- `backend/src/services/gemini.util.ts`: a 429 with a per-day quota id (Google also sends a RetryInfo of about 13 h) is now AI_QUOTA_EXCEEDED, not AI_RATE_LIMITED. Before, each call was retried 3 more times, wasting quota. The message states the reset time.
- `backend/src/services/ocr.service.ts` + `env.ts` (`PDFTOPPM_PATH`): OCR on Linux/macOS through `pdftoppm` + Tesseract. Before, OCR was Windows-only, so it was impossible on any hosting provider. Windows is unchanged. **The Linux path is NOT TESTED** (no Docker or WSL on this machine).
- `backend/src/app.ts` + `env.ts` (`TRUST_PROXY`): `trust proxy` behind a host's proxy. Off locally.
- `frontend/src/services/mockFallback.ts`: the demo audio-tracks endpoint returned fake `.mp3` URLs as a success; it is now an explicit 503.
- New: `backend/Dockerfile` (Tesseract ind+eng, poppler, `/data` volume, no secrets, no automatic migrations), `backend/.dockerignore`, `backend/production.env.example` (names only), `DEPLOYMENT.md` (runbook).
- Tests: two classifier cases with the real Google 429 shape; an AQ.-key redaction case. The e2e and OCR-UI expectations are updated for PDF input (a scanned book with AI configured is read from the PDF, not rejected with NEEDS_OCR).

### Verification
- `ai:check -- --generate` with `gemini-3.7-flash`: key and model OK. Generation got 429, the daily free-tier quota (20/day; Google reports the `gemini-3.8-flash` quota for this model). The reset is about 13 h later.
- Production start path: `npm run build` + `NODE_ENV=production node dist/server.js` works. CORS allows elune-gis.vercel.app and blocks other origins. Production ignores `GEMINI_API_BASE`.
- Production-bound frontend build (VITE_API_URL set): none of the fake-summary strings, no `localhost:5000`, no key-shaped string.
- Tests:
  - isolated 126/126; integration 17/17 suites (no key)
  - browser: switch 28/28, categories 22/22, scanned book (notes/bookmarks) 24/24, demo 9/9, AI stand-in 31/31 (NOT Gemini)
  - e2e and OCR-UI re-run without a key (see the final report)
- The first e2e/OCR-UI run used the real key. Real requests went to Google (synthetic test PDFs uploaded, then deleted), and all were refused with the daily quota error. Test suites now run with `GEMINI_API_KEY=` unless real AI is intended.
- Data: "Hai" unchanged (633 page records, 630 DONE + 3 EMPTY, 1,126,703 chars, text sha256 prefix `059d1aaf654c9593`). The pre-existing 11 notes / 11 bookmarks are unchanged; new rows belong only to `@test.local` test accounts.

## Session 15 — AI summary job, error mapping, real Gemini PDF summary + TTS (2026-11-26)

### Root cause of "AI provider unavailable" on book "fs" (cmwwuqp8d0001aw8o0ht0xcrv)
- The message is AI_SERVICE_UNAVAILABLE: ANY Gemini HTTP >= 500 after 3 retries was collapsed into one text. The request reached Gemini; Gemini answered 5xx (most likely 503 "overloaded", which this model returned again on 2026-11-26 after ~200 s of processing the same 633-page PDF). The exact status was only printed to a console that no longer exists; nothing was stored.
- The summary job lived only in memory; the backend stopped at 08:21 WIB (OCR of "fs" stuck at 20/633, book left PROCESSING). Nothing survived, nothing was visible on reopen.
- Further defects found: summaries refused while OCR runs (409) although the PDF is read directly; grounding treated 20 OCR pages as the whole book (PDF summary citations to other pages would be stripped -> rejected); the text fallback would have accepted a summary of 3% of the book; 401/403/500/503/504 shared messages; a saved summary was only shown after clicking Generate; the 5-minute PDF request limit is shorter than the ~6 min the real 633-page request took; TTS chunks were never retried and a long narration did not fit one HTTP request.

### Changes
- DB (additive migration 20261126090000_add_summary_jobs): table summary_jobs + enum SummaryJobStatus (QUEUED, UPLOADING, READING_PDF, ANALYZING_CONTENT, GENERATING_SUMMARY, VALIDATING_SUMMARY, SAVING_SUMMARY, COMPLETED, FAILED). Unique activeKey = one active job per book. Server-only diagnostics (stage timings, HTTP status, redacted provider message, retries, token usage). Restart -> active jobs FAILED (JOB_INTERRUPTED), uploaded Gemini file deleted.
- gemini.util.ts: 401 AI_INVALID_KEY, 403 AI_PERMISSION_DENIED, 404 AI_MODEL_UNAVAILABLE, 429 quota/rate, 503 AI_OVERLOADED, 504 AI_TIMEOUT, 500 AI_SERVICE_UNAVAILABLE ("internal error (HTTP 500)"), 400 AI_BAD_REQUEST, bad JSON AI_INVALID_RESPONSE.
- ai.service.ts: DB-backed job runner; PDF input while OCR runs; text fallback only with >= 90% page coverage and only after PDF-specific failures (not 503/quota); PDF_PROCESSING_FAILED / SOURCE_PDF_UNAVAILABLE; responseMimeType JSON + one retry on malformed JSON; 10-min PDF request limit; six-section summary (overview, chapters, key concepts, details/examples, takeaways, conclusion); prompt says app title/author may be placeholders.
- summary-grounding.ts: 'partial-text' mode; whole-book citation spread; all six sections required.
- New GET /api/ai/summary/book/:id (saved summary + public job status; exempt from AI rate limit).
- narration.service.ts: reads the saved summary (summaryId returned), citations not spoken, per-chunk retry (no audio / 5xx / per-minute 429), finished chunks cached on disk, background synthesis with 202 + chunk progress, 180 s per chunk.
- Frontend: SummaryPanel (loads saved summary + running/failed job on open, real stage labels, one title per error code, Try again), ReaderContext loads the saved summary for narration, api.ts polling, AudioPlayer chunk progress.

### Tests
- isolated 135/135; integration 17/17 (no key); frontend unit 32/32; both typechecks; build.
- Stand-in (NOT Gemini): browser AI 49/49; PDF pipeline (633-page copy, 0 OCR) 17/17. Regression: scanned-book notes/bookmarks/progress 24/24, library switch 28/28. browser-reader-check.mjs is stale (PAPER :5000 + PAPER book ids) and not applicable here.

### Real Gemini (gemini-3.7-flash), one run, test-account copy cmwwyh4p60001awxcryglojdx (same PDF bytes as "fs", 15/633 OCR'd)
- 407 s: upload 37 s, one 503 overloaded after ~200 s, retry answered in 363 s (349,329 prompt tokens, 7,556 output). Grounding partial-text passed: 373 cited pages (pp. 12-631), 6/7 checkable statements matched. Saved as summary cmwwys9mu0003aw3o4a6o0ogo.
- Content: names the real book (Sejarah Dunia yang Disembunyikan, Jonathan Black), 32 chapters with printed titles, details agree with the 2026-11-20 spot checks. importantDetails/keyTakeaways were empty -> prompt + gate now require them (verified with stand-in only).
- Real TTS (gemini-2.5-flash-preview-tts): 14 chunks needed. Run 1: chunk 3 HTTP 200 without audio (no retry then). Run 2: chunk 6 no audio -> retry succeeded; chunks 1-8 cached (~12 min real speech); chunk 9 -> daily TTS quota 429 (not retried). Narration not yet complete.

## Session 16 — "Gemini unreachable", OCR audit, structured summary output (2026-11-26)

### Root cause of "Gemini unreachable" (book "fs", job cmwx09o1y000jawzsa8ogz6gu)
- Upload OK -> first PDF request 503 -> retry failed with SDK message "fetch failed" 309 s later -> deleting the file on Google worked right after. Not a network outage.
- Node's global fetch (undici 7.29, Node 24) aborts when response headers have not arrived after 300 s (headersTimeout). Reproduced locally: stock fetch fails after 307 s with cause UND_ERR_HEADERS_TIMEOUT although an AbortController allowed 600 s. Gemini answers a 633-page PDF request after 290-363 s.
- The Gemini SDK keeps only err.message ("fetch failed") and drops err.cause, so the classifier could only say "network error".
- Network checks: no proxy variables; DNS 7 ms; TLS 1.3 valid Google certificate; HTTPS model lookup 197 ms; countTokens 200. Key (53 chars) and model load at runtime.

### Changes
- New backend/src/config/http.ts (installed from gemini.util.ts): global undici Agent (headers/body 15 min, connect 30 s; real limits stay the per-request AbortControllers) and the fetch failure cause appended to the message. Dependency undici@7.29.0 (= Node's bundled version).
- gemini.util.ts: transport failures separated: response timeout (AI_TIMEOUT), DNS failure, connection refused, connection reset, connection timeout, TLS/certificate (AI_NETWORK_ERROR with networkCause), unknown network error.
- ai.service.ts: job status writes serialized (a race could leave READING_PDF stored while the job was generating); responseSchema (required fields, minItems) for the summary — in 3 of 3 real runs Gemini left importantDetails/keyTakeaways empty with a prompt-only JSON request.
- OcrPanel: EMPTY pages are "without text (blank or image-only)": page 27 is blank, page 5 is a full-page 1614 engraving.
- New test backend/tests/http-transport-check.ts (refused / reset / DNS / timeout / TLS classification; --long: a 310 s answer arrives).

### OCR "fs"
- Ran in the background, persisted per page, resumed only the batch interrupted by the crash (pages 21-30, attempts 2), pages 1-20 attempted once, no duplicate blocks. Finished 04:19 UTC: 630 DONE, 3 EMPTY, READY. Sections ("Pages X–Y", 12 at the check; also Hai 64): no overlap, no empty sections, every block inside its range.

### Real Gemini (fs, as owner, one job)
- Upload 21 s; PDF request 1 answered after 314 s (> 300 s: would have failed before the fix), grounding: 111 cited statements, 97 supported, word ratio 0.96 — rejected only because importantDetails/keyTakeaways were empty; attempt 2 (after per-minute 429s) same; text fallback: parts 1-6 done (cached), then 503s. Job FAILED AI_OVERLOADED, nothing saved.
- Then the daily free-tier quota (GenerateRequestsPerDayPerProjectPerModel-FreeTier) was used up; the schema change is NOT yet verified with real Gemini.

### Tests
- isolated 135/135, integration 17/17, transport check all pass (incl. 310 s), stand-in browser AI 49/49, stand-in PDF pipeline 17/17, frontend unit 32/32, build OK.

## Session 17 — Real verification on "fs" (2026-11-26, afternoon)

- Backend :5050 runs the real configuration (no GEMINI_API_BASE); OCR "fs" READY 630 DONE + 3 EMPTY of 633; no summary saved yet; 6 text parts cached.
- TTS: chunk size 1500 -> 3000 chars (a full summary needed ~14 requests, more than the ~12 TTS requests/day observed on the free tier; now ~7), per-chunk timeout 300 s. isolated 135/135.
- Real Gemini (gemini-3.7-flash), after the 08:00 UTC daily reset:
  - 12:29 UTC job (PDF): upload 80 s, 4/4 attempts HTTP 503 "high demand". Nothing saved, file deleted.
  - 13:22 UTC job (PDF): upload 56 s, 4/4 attempts 503 (one after ~5 min of processing).
  - 13:29 UTC job (SUMMARY_INPUT=text, parts 1-6 reused): part 7 4/4 503.
  - Probe, single requests without retry: part 8 -> 503 after 7 s, part 7 -> 503 after 66 s. Not content-specific: general overload of gemini-3.7-flash for this key.
  - The responseSchema (six required sections) is therefore still NOT verified with real Gemini; TTS for "fs" not started (needs a saved summary).
- Verification scripts kept for the next run: backend/scripts/_real_fs_tmp.ts (one summary job), _verify_summary_tmp.ts (six sections, page references, grounding re-check, reopen path), _verify_audio_tmp.ts (real TTS with chunk resume + browser playback of the WAV).
