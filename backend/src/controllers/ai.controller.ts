import { Request, Response } from 'express';
import { aiService } from '../services/ai.service';
import { prisma } from '../config/prisma';
import { sendSuccess, sendError, sendServerError } from '../utils/response.util';
import { ensureBookAccess } from '../utils/bookAccess.util';
import { narrationService } from '../services/narration.service';
import { publicJob } from '../services/summary-job.store';

export const summarizeBook = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    const forceRefresh = req.query.refresh === 'true';
    const userId = req.user?.id;

    if (!(await ensureBookAccess(req, res, bookId))) return;

    // Long books are summarized in the background: 202 + progress while the job runs,
    // the client asks again (the request joins the running job) until it is done.
    const outcome = await aiService.requestBookSummary(bookId, userId, forceRefresh);
    if (outcome.state === 'running') {
      sendSuccess(res, { state: 'running', progress: outcome.progress, jobId: outcome.jobId }, 'The summary is being generated', 202);
      return;
    }
    sendSuccess(res, outcome.summary, 'Book summary generated/retrieved successfully');
  } catch (error: any) {
    // Expected, user-actionable failures (no text / needs OCR / not found) keep
    // their status and message. Anything else is a generic 500 without internals.
    if (error?.statusCode && error?.code) { // typed, sanitized service errors (4xx, 502 provider, 503 not configured)
      sendError(res, error.message, error.code || 'SUMMARY_UNAVAILABLE', error.statusCode);
      return;
    }
    console.error('summarizeBook error:', error);
    sendError(res, 'The summary could not be generated. Please try again.', 'SUMMARY_FAILED', 500);
  }
};

/** The book's saved AI summary (or null) and its latest summary job (status only, no diagnostics). */
export const getBookSummary = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    if (!(await ensureBookAccess(req, res, bookId))) return;
    const [summary, job] = await Promise.all([aiService.getSavedBookSummary(bookId), aiService.summaryJobStatus(bookId)]);
    res.setHeader('Cache-Control', 'private, no-store');
    sendSuccess(res, { summary, job: publicJob(job) }, summary ? 'Saved summary' : 'No saved summary');
  } catch (error: any) {
    console.error('getBookSummary error:', error?.name || error);
    sendError(res, 'The summary status could not be loaded.', 'SUMMARY_STATUS_FAILED', 500);
  }
};

export const summarizeChapter = async (req: Request, res: Response): Promise<void> => {
  try {
    const { chapterId } = req.params;
    const forceRefresh = req.query.refresh === 'true';
    const userId = req.user?.id;

    const chapter = await prisma.chapter.findUnique({ where: { id: chapterId } });
    if (!chapter) {
      sendError(res, 'Chapter not found', 'NOT_FOUND', 404);
      return;
    }
    if (!(await ensureBookAccess(req, res, chapter.bookId))) return;

    const summary = await aiService.summarizeChapter(chapterId, userId, forceRefresh);
    sendSuccess(res, summary, 'Chapter summary generated/retrieved successfully');
  } catch (error: any) {
    if (error?.statusCode && error?.code) { // typed, sanitized service errors (4xx, 502 provider, 503 not configured)
      sendError(res, error.message, error.code || 'SUMMARY_UNAVAILABLE', error.statusCode);
      return;
    }
    console.error('summarizeChapter error:', error);
    sendError(res, 'The chapter summary could not be generated. Please try again.', 'SUMMARY_FAILED', 500);
  }
};

export const askBookQuestion = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    const { question } = req.body;
    const userId = req.user?.id;

    if (!question || question.trim().length === 0) {
      sendError(res, 'Question cannot be empty', 'VALIDATION_ERROR', 400);
      return;
    }

    // Require user
    if (!userId) {
      sendError(res, 'Authentication required to ask AI questions', 'UNAUTHORIZED', 401);
      return;
    }

    if (!(await ensureBookAccess(req, res, bookId))) return;

    const result = await aiService.askBookQuestion(bookId, question.trim(), userId);
    sendSuccess(res, { question, ...result }, result.found ? 'AI answer generated successfully' : 'The book does not answer this question');
  } catch (error: any) {
    if (error?.statusCode) {
      sendError(res, error.message, error.code || 'QA_FAILED', error.statusCode);
      return;
    }
    console.error('askBookQuestion error:', error);
    sendError(res, 'The answer could not be generated. Please try again.', 'QA_FAILED', 500);
  }
};

export const getBookChatHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    const userId = req.user?.id;

    if (!userId) {
      sendError(res, 'Authentication required', 'UNAUTHORIZED', 401);
      return;
    }

    if (!(await ensureBookAccess(req, res, bookId))) return;

    const chats = await prisma.aIChat.findMany({
      where: { userId, bookId },
      orderBy: { createdAt: 'asc' },
      take: 50
    });

    sendSuccess(res, { chats }, 'Chat history retrieved');
  } catch (error: any) {
    console.error('getBookChatHistory error:', error);
    sendServerError(res, 'Failed to fetch chat history', error, 'CHAT_HISTORY_FAILED');
  }
};

export const generateFlashcards = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    const userId = req.user?.id;

    if (!(await ensureBookAccess(req, res, bookId))) return;

    const flashcards = await aiService.generateFlashcards(bookId, userId);
    sendSuccess(res, { flashcards }, 'Flashcards generated successfully');
  } catch (error: any) {
    if (error?.statusCode && error?.code) { // typed, sanitized service errors (4xx, 502 provider, 503 not configured)
      sendError(res, error.message, error.code || 'FLASHCARDS_UNAVAILABLE', error.statusCode);
      return;
    }
    console.error('generateFlashcards error:', error);
    sendServerError(res, 'Failed to generate flashcards', error, 'FLASHCARDS_FAILED');
  }
};

export const getFlashcards = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;

    if (!(await ensureBookAccess(req, res, bookId))) return;

    // Filter by userId when authenticated so users only see their own generated content
    const userId = req.user?.id;
    const flashcards = await prisma.flashcard.findMany({
      where: { bookId, ...(userId ? { userId } : {}) },
      orderBy: { createdAt: 'desc' }
    });

    sendSuccess(res, { flashcards }, 'Flashcards retrieved');
  } catch (error: any) {
    console.error('getFlashcards error:', error);
    sendServerError(res, 'Failed to fetch flashcards', error, 'FLASHCARDS_FETCH_FAILED');
  }
};

export const generateQuiz = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    const userId = req.user?.id;

    if (!(await ensureBookAccess(req, res, bookId))) return;

    const quiz = await aiService.generateQuiz(bookId, userId);
    sendSuccess(res, { quiz }, 'Quiz generated successfully');
  } catch (error: any) {
    if (error?.statusCode && error?.code) { // typed, sanitized service errors (4xx, 502 provider, 503 not configured)
      sendError(res, error.message, error.code || 'QUIZ_UNAVAILABLE', error.statusCode);
      return;
    }
    console.error('generateQuiz error:', error);
    sendServerError(res, 'Failed to generate quiz', error, 'QUIZ_FAILED');
  }
};

export const getQuiz = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;

    if (!(await ensureBookAccess(req, res, bookId))) return;

    // Filter by userId when authenticated so users only see their own generated content
    const userId = req.user?.id;
    const quizzes = await prisma.quiz.findMany({
      where: { bookId, ...(userId ? { userId } : {}) },
      orderBy: { createdAt: 'desc' }
    });

    const parsedQuizzes = quizzes.map((q) => {
      let options: string[] = [];
      try {
        options = JSON.parse(q.options);
      } catch {
        options = [q.options];
      }
      return {
        id: q.id,
        question: q.question,
        options,
        correctAnswer: q.correctAnswer,
        explanation: q.explanation
      };
    });

    sendSuccess(res, { quiz: parsedQuizzes }, 'Quiz retrieved');
  } catch (error: any) {
    console.error('getQuiz error:', error);
    sendServerError(res, 'Failed to fetch quiz', error, 'QUIZ_FETCH_FAILED');
  }
};

export const generateMindMap = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    if (!(await ensureBookAccess(req, res, bookId))) return;
    const mindmap = await aiService.generateMindMap(bookId);
    sendSuccess(res, mindmap, 'Mind map generated successfully');
  } catch (error: any) {
    if (error?.statusCode && error?.code) { // typed, sanitized service errors (4xx, 502 provider, 503 not configured)
      sendError(res, error.message, error.code || 'MINDMAP_UNAVAILABLE', error.statusCode);
      return;
    }
    console.error('generateMindMap error:', error);
    sendServerError(res, 'Failed to generate mind map', error, 'MINDMAP_FAILED');
  }
};

/** Generate (or reuse) the audio narration of the book's AI summary. */
export const narrateBookSummary = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    if (!(await ensureBookAccess(req, res, bookId))) return;
    const r = await narrationService.narrateBookSummary(bookId, req.user?.id);
    if ('state' in r) {
      // Long narration: synthesis continues on the server; the client asks again for the result.
      sendSuccess(res, r, `Generating narration audio: ${r.chunksDone} of ${r.chunksTotal} parts done`, 202);
      return;
    }
    sendSuccess(
      res,
      { ...r, audioUrl: `/api/ai/narration/book/${encodeURIComponent(bookId)}/audio?h=${r.hash}`, kind: 'generated-audio-file' },
      r.cached ? 'Narration audio reused (summary unchanged)' : 'Narration audio generated'
    );
  } catch (error: any) {
    if (error?.statusCode && error?.code) {
      sendError(res, error.message, error.code, error.statusCode);
      return;
    }
    console.error('narrateBookSummary error:', error?.name || error);
    sendError(res, 'The narration could not be generated. Please try again.', 'NARRATION_FAILED', 500);
  }
};

/** Stream a generated narration (access-checked; Range supported for seeking). */
export const getNarrationAudio = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    if (!(await ensureBookAccess(req, res, bookId))) return;
    const media = await narrationService.narrationFile(bookId, String(req.query.h || ''));
    if (!media) {
      sendError(res, 'Narration audio not found for this book.', 'NOT_FOUND', 404);
      return;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.sendFile(media.filePath, { headers: { 'Content-Type': media.contentType } });
  } catch (error: any) {
    console.error('getNarrationAudio error:', error?.name || error);
    sendError(res, 'Failed to serve narration audio', 'NARRATION_FAILED', 500);
  }
};

/**
 * Read-only narration job status (no AI trigger). Used by the frontend to poll
 * progress after the initial POST without re-triggering synthesis.
 */
export const getNarrationStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookId } = req.params;
    if (!(await ensureBookAccess(req, res, bookId))) return;
    // Attempt a zero-wait narrate: if synthesis is running, we get { state:'running', ... };
    // if already done, we get the full result. waitMs=0 ensures immediate return.
    const outcome = await narrationService.narrateBookSummary(bookId, req.user?.id, 0);
    if ('state' in outcome) {
      sendSuccess(res, outcome, `Narration in progress: ${outcome.chunksDone} of ${outcome.chunksTotal} parts done`, 202);
    } else {
      sendSuccess(res, {
        ...outcome,
        audioUrl: `/api/ai/narration/book/${encodeURIComponent(bookId)}/audio?h=${outcome.hash}`,
        kind: 'generated-audio-file',
      }, outcome.cached ? 'Narration audio ready (cached)' : 'Narration audio ready');
    }
  } catch (error: any) {
    if (error?.statusCode && error?.code) {
      sendError(res, error.message, error.code, error.statusCode);
      return;
    }
    console.error('getNarrationStatus error:', error?.name || error);
    sendError(res, 'Failed to check narration status', 'NARRATION_STATUS_FAILED', 500);
  }
};
