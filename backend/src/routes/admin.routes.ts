import { Router } from 'express';
import {
  getStatistics,
  getPendingBooks,
  approveBook,
  rejectBook,
  reviewBook,
  toggleBookVisibility,
  getAllBooks,
  getUsers,
  updateUserRole
} from '../controllers/admin.controller';
import { authenticateJwt, authorizeRole } from '../middleware/auth.middleware';
import { Role } from '@prisma/client';
import { runGeminiDiagnostics } from '../services/gemini.util';
import { sendSuccess, sendError } from '../utils/response.util';

const router = Router();

// Restrict entire admin router to ADMIN role
router.use(authenticateJwt);
router.use(authorizeRole([Role.ADMIN]));

router.get('/statistics', getStatistics);
router.get('/books/pending', getPendingBooks);
router.put('/books/:id/approve', approveBook);
router.put('/books/:id/reject', rejectBook);
router.post('/books/:id/review', reviewBook);
router.post('/books/:id/toggle-visibility', toggleBookVisibility);
router.get('/books', getAllBooks);
router.get('/users', getUsers);
router.put('/users/:id/role', updateUserRole);

// Backend-only Gemini connectivity check (admin). Reports whether the key is loaded
// (never its value), model availability, and - with ?generate=true - one tiny real
// generation request.
router.get('/ai/diagnostics', async (req, res) => {
  try {
    const report = await runGeminiDiagnostics({ generate: req.query.generate === 'true' });
    sendSuccess(res, report, report.ok ? 'Gemini is reachable and configured' : 'Gemini is not fully available');
  } catch (err: any) {
    console.error('AI diagnostics error:', err?.name || err);
    sendError(res, 'The diagnostics could not run.', 'DIAGNOSTICS_FAILED', 500);
  }
});

export default router;
