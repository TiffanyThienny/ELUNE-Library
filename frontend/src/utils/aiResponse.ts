/**
 * Normalize AI endpoint payloads. The real backend and the demo mock return
 * different shapes; consumers must handle both instead of silently rendering
 * nothing. Pure functions (unit-tested in Node).
 *
 * Real backend:
 *   POST /api/ai/summarize/book/:id     -> data = { quickOverview, mainIdeas[], keyTakeaways[], importantConcepts[] }
 *   POST /api/ai/summarize/chapter/:id  -> data = { summary: string, keyPoints[] }
 *   POST /api/ai/ask/:id                -> data = { question, answer }
 * Demo mock:
 *   summaries -> data = { summary: { content } }, ask -> data = { chat: { answer } }
 */

const bullets = (items: unknown, label: string): string => {
  if (!Array.isArray(items)) return '';
  const lines = items
    .map((i: any) => (typeof i === 'string' ? i : i?.title ? `${i.title}: ${i.explanation ?? ''}` : ''))
    .map((s) => s.trim())
    .filter(Boolean);
  return lines.length ? `\n\n${label}\n${lines.map((l) => `• ${l}`).join('\n')}` : '';
};

/** Displayable summary text, or null when the payload contains no summary. */
export function summaryTextFromResponse(data: any): string | null {
  if (!data) return null;
  if (typeof data.summary?.content === 'string' && data.summary.content.trim()) return data.summary.content;
  if (typeof data.summary === 'string' && data.summary.trim()) {
    return `${data.summary.trim()}${bullets(data.keyPoints, 'Key points')}`;
  }
  const book = data.summary && typeof data.summary === 'object' ? data.summary : data;
  if (typeof book.quickOverview === 'string' && book.quickOverview.trim()) {
    // Keep identical to backend narration.service.ts summaryDisplayText (the audio reads this text).
    if (Array.isArray(book.chapters) && book.chapters.length) {
      const chapters = book.chapters.map((c: any) => ({ title: c?.title, explanation: c?.summary }));
      return (
        `Book overview\n${book.quickOverview.trim()}` +
        bullets(chapters, 'Chapter-by-chapter summary') +
        bullets(book.importantConcepts, 'Key concepts') +
        bullets(book.importantDetails, 'Important details and examples') +
        bullets(book.keyTakeaways, 'Key takeaways') +
        (typeof book.conclusion === 'string' && book.conclusion.trim() ? `\n\nConclusion\n${book.conclusion.trim()}` : '')
      );
    }
    return (
      book.quickOverview.trim() +
      bullets(book.mainIdeas, 'Main ideas') +
      bullets(book.keyTakeaways, 'Key takeaways') +
      bullets(book.importantConcepts, 'Important concepts')
    );
  }
  return null;
}

/** Headline for a failed summary (by the server's error code). One message per cause, never a catch-all. */
export function summaryErrorTitle(code?: string | null): string {
  switch (code) {
    case 'AI_QUOTA_EXCEEDED': return 'Gemini daily quota reached';
    case 'AI_RATE_LIMITED': return 'Gemini rate limit reached';
    case 'AI_OVERLOADED': return 'Gemini temporarily overloaded';
    case 'AI_TIMEOUT': return 'Processing timeout';
    case 'AI_INVALID_KEY': return 'Invalid API authentication';
    case 'AI_PERMISSION_DENIED': return 'API permission denied';
    case 'AI_MODEL_UNAVAILABLE': return 'Configured Gemini model unavailable';
    case 'AI_NOT_CONFIGURED':
    case 'AI_BACKEND_NOT_CONFIGURED': return 'AI is not configured';
    case 'SOURCE_PDF_UNAVAILABLE': return 'Source PDF unavailable';
    case 'PDF_PROCESSING_FAILED':
    case 'PDF_UNREADABLE': return 'PDF processing failed';
    case 'AI_UNGROUNDED_SUMMARY': return 'Summary could not be verified';
    case 'NETWORK_ERROR':
    case 'CLIENT_TIMEOUT': return 'Backend unavailable';
    case 'AI_NETWORK_ERROR': return 'Gemini unreachable';
    case 'AI_SERVICE_UNAVAILABLE': return 'Gemini internal error';
    case 'AI_INVALID_RESPONSE':
    case 'AI_BAD_REQUEST':
    case 'AI_PROVIDER_ERROR': return 'Gemini returned an unusable answer';
    case 'JOB_INTERRUPTED': return 'Summary job interrupted';
    case 'NEEDS_OCR': return 'This PDF needs OCR';
    case 'NO_EXTRACTABLE_TEXT': return 'No text in this book';
    case 'BOOK_PROCESSING': return 'Book is still being processed';
    case 'AI_RATE_LIMIT_EXCEEDED':
    case 'RATE_LIMIT_EXCEEDED': return 'Too many requests to the server';
    default: return 'Summary unavailable';
  }
}

/** What the job is really doing (server stage). No percentages: only counts the server reports. */
export function summaryStageLabel(job: { status: string; input?: string | null; partsDone?: number; partsTotal?: number; partsReused?: number } | null): string {
  if (!job) return 'Starting...';
  switch (job.status) {
    case 'QUEUED': return 'Queued on the server...';
    case 'UPLOADING': return 'Uploading the original PDF to Gemini...';
    case 'READING_PDF': return 'Gemini is processing the PDF file...';
    case 'ANALYZING_CONTENT':
      return job.partsTotal
        ? `Summarizing the book text: part ${Math.min((job.partsDone || 0) + 1, job.partsTotal)} of ${job.partsTotal}${job.partsReused ? ` (${job.partsReused} reused)` : ''}...`
        : 'Summarizing the book text...';
    case 'GENERATING_SUMMARY':
      return job.input === 'pdf' ? 'Gemini is reading the whole PDF and writing the summary...' : 'Writing the full-book summary from all parts...';
    case 'VALIDATING_SUMMARY': return 'Checking the summary against the book...';
    case 'SAVING_SUMMARY': return 'Saving the summary...';
    default: return 'Working...';
  }
}

/** Answer text from an ask response, or null. */
export function answerFromResponse(data: any): string | null {
  const answer = data?.chat?.answer ?? data?.answer;
  return typeof answer === 'string' && answer.trim() ? answer : null;
}
