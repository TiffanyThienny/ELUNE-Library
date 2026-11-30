import { Router } from 'express';
import {
  summarizeBook,
  getBookSummary,
  summarizeChapter,
  askBookQuestion,
  getBookChatHistory,
  generateFlashcards,
  getFlashcards,
  generateQuiz,
  getQuiz,
  generateMindMap,
  narrateBookSummary,
  getNarrationAudio,
  getNarrationStatus
} from '../controllers/ai.controller';
import { authenticateJwt, optionalAuth } from '../middleware/auth.middleware';
import { aiRateLimiter } from '../middleware/rateLimiter.middleware';

const router = Router();

// Apply AI rate limiter to all AI endpoints
router.use(aiRateLimiter);

// --- POST endpoints that trigger Gemini API calls require authentication ---
// This prevents anonymous users from consuming the AI quota.
router.post('/summarize/book/:bookId', authenticateJwt, summarizeBook);
// Saved summary + latest job status (no AI request; polled while a job runs).
router.get('/summary/book/:bookId', optionalAuth, getBookSummary);
router.post('/summarize/chapter/:chapterId', authenticateJwt, summarizeChapter);
router.post('/ask/:bookId', authenticateJwt, askBookQuestion);
router.get('/chat/:bookId', authenticateJwt, getBookChatHistory);
router.post('/flashcards/:bookId', authenticateJwt, generateFlashcards);
router.get('/flashcards/:bookId', optionalAuth, getFlashcards);
router.post('/quiz/:bookId', authenticateJwt, generateQuiz);
router.get('/quiz/:bookId', optionalAuth, getQuiz);
router.post('/mindmap/:bookId', authenticateJwt, generateMindMap);
router.post('/narration/book/:bookId', authenticateJwt, narrateBookSummary);
router.get('/narration/book/:bookId/status', authenticateJwt, getNarrationStatus);
router.get('/narration/book/:bookId/audio', authenticateJwt, getNarrationAudio);

export default router;
