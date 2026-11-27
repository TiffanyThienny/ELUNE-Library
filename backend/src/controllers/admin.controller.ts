import { Request, Response } from 'express';
import { prisma } from '../config/prisma';
import { sendSuccess, sendError, sendServerError } from '../utils/response.util';
import { BookStatus, Visibility, Role, ReviewAction } from '@prisma/client';
import { withPresentedCover } from '../utils/coverUrl.util';

export const getStatistics = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [
      totalUsers,
      totalBooks,
      publicBooks,
      privateBooks,
      pendingUploads,
      approvedBooks,
      rejectedBooks,
      totalAiChats,
      totalSummaries,
      activeReaders
    ] = await Promise.all([
      prisma.user.count(),
      prisma.book.count(),
      prisma.book.count({ where: { visibility: Visibility.PUBLIC } }),
      prisma.book.count({ where: { visibility: Visibility.PRIVATE } }),
      prisma.book.count({ where: { status: BookStatus.PENDING } }),
      prisma.book.count({ where: { status: BookStatus.APPROVED } }),
      prisma.book.count({ where: { status: BookStatus.REJECTED } }),
      prisma.aIChat.count(),
      prisma.summary.count(),
      prisma.readingProgress.count({
        where: {
          lastReadAt: {
            gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
          }
        }
      })
    ]);

    sendSuccess(
      res,
      {
        totalUsers,
        totalBooks,
        publicBooks,
        privateBooks,
        pendingUploads,
        approvedBooks,
        rejectedBooks,
        totalAiRequests: totalAiChats + totalSummaries,
        activeReaders
      },
      'Admin statistics retrieved'
    );
  } catch (error: any) {
    console.error('getStatistics error:', error);
    sendServerError(res, 'Failed to fetch admin statistics', error, 'ADMIN_STATS_FAILED');
  }
};

export const getPendingBooks = async (_req: Request, res: Response): Promise<void> => {
  try {
    const pending = await prisma.book.findMany({
      where: {
        status: BookStatus.PENDING,
        visibility: Visibility.PUBLIC
      },
      include: {
        category: true,
        uploader: { select: { id: true, name: true, email: true, role: true } },
        _count: { select: { chapters: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    sendSuccess(res, { books: pending.map(withPresentedCover) }, 'Pending uploads retrieved');
  } catch (error: any) {
    console.error('getPendingBooks error:', error);
    sendServerError(res, 'Failed to fetch pending books', error, 'PENDING_BOOKS_FAILED');
  }
};

export const approveBook = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const reviewerId = req.user?.id;

    const existing = await prisma.book.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'Book not found', 'NOT_FOUND', 404);
      return;
    }

    const [updatedBook, reviewRecord] = await prisma.$transaction([
      prisma.book.update({
        where: { id },
        data: {
          status: BookStatus.APPROVED,
          visibility: Visibility.PUBLIC,
          rejectionReason: null
        }
      }),
      prisma.bookUploadReview.create({
        data: {
          bookId: id,
          reviewerId: reviewerId || 'system',
          action: ReviewAction.APPROVED,
          notes: req.body.notes || 'Approved by administrator'
        }
      })
    ]);

    sendSuccess(res, { book: withPresentedCover(updatedBook), review: reviewRecord }, 'Book approved and published to Explore');
  } catch (error: any) {
    console.error('approveBook error:', error);
    sendServerError(res, 'Failed to approve book', error, 'APPROVE_FAILED');
  }
};

export const rejectBook = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const reviewerId = req.user?.id;
    const { reason, notes, rejectionReason: bodyRejectionReason } = req.body;
    const rejectionReason = reason || notes || bodyRejectionReason || 'Submission does not meet catalog guidelines.';

    const existing = await prisma.book.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'Book not found', 'NOT_FOUND', 404);
      return;
    }

    const [updatedBook, reviewRecord] = await prisma.$transaction([
      prisma.book.update({
        where: { id },
        data: {
          status: BookStatus.REJECTED,
          visibility: Visibility.PUBLIC,
          rejectionReason
        }
      }),
      prisma.bookUploadReview.create({
        data: {
          bookId: id,
          reviewerId: reviewerId || 'system',
          action: ReviewAction.REJECTED,
          notes: rejectionReason
        }
      })
    ]);

    sendSuccess(res, { book: withPresentedCover(updatedBook), review: reviewRecord }, 'Book has been rejected with feedback');
  } catch (error: any) {
    console.error('rejectBook error:', error);
    sendServerError(res, 'Failed to reject book', error, 'REJECT_FAILED');
  }
};

export const reviewBook = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { action, notes, reason, rejectionReason: bodyRejectionReason } = req.body;
    const reviewerId = req.user?.id;

    if (!reviewerId) {
      sendError(res, 'Admin authentication required', 'UNAUTHORIZED', 401);
      return;
    }

    const rawAction = String(action || '').toUpperCase();
    const isApproved = rawAction === 'APPROVE' || rawAction === 'APPROVED';
    const isRejected = rawAction === 'REJECT' || rawAction === 'REJECTED';

    if (!isApproved && !isRejected) {
      sendError(res, 'Action must be APPROVE or REJECT', 'VALIDATION_ERROR', 400);
      return;
    }

    const existing = await prisma.book.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'Book not found', 'NOT_FOUND', 404);
      return;
    }

    const rejectionReason = isApproved ? null : (reason || notes || bodyRejectionReason || 'Submission does not meet catalog guidelines.');

    const [updatedBook, reviewRecord] = await prisma.$transaction([
      prisma.book.update({
        where: { id },
        data: {
          status: isApproved ? BookStatus.APPROVED : BookStatus.REJECTED,
          visibility: isApproved ? Visibility.PUBLIC : existing.visibility,
          rejectionReason
        }
      }),
      prisma.bookUploadReview.create({
        data: {
          bookId: id,
          reviewerId,
          action: isApproved ? ReviewAction.APPROVED : ReviewAction.REJECTED,
          notes: rejectionReason || (isApproved ? 'Approved by admin' : null)
        }
      })
    ]);

    sendSuccess(
      res,
      { book: withPresentedCover(updatedBook), review: reviewRecord },
      `Book has been ${isApproved ? 'approved' : 'rejected'} successfully`
    );
  } catch (error: any) {
    console.error('reviewBook error:', error);
    sendServerError(res, 'Failed to review book', error, 'REVIEW_FAILED');
  }
};

export const toggleBookVisibility = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const existing = await prisma.book.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'Book not found', 'NOT_FOUND', 404);
      return;
    }

    const newVisibility = existing.visibility === Visibility.PUBLIC ? Visibility.PRIVATE : Visibility.PUBLIC;
    const newStatus = newVisibility === Visibility.PUBLIC ? BookStatus.APPROVED : existing.status;

    const updated = await prisma.book.update({
      where: { id },
      data: {
        visibility: newVisibility,
        status: newStatus
      }
    });

    sendSuccess(res, { book: withPresentedCover(updated) }, `Book visibility updated to ${newVisibility}`);
  } catch (error: any) {
    console.error('toggleBookVisibility error:', error);
    sendServerError(res, 'Failed to update visibility', error, 'VISIBILITY_FAILED');
  }
};

export const getAllBooks = async (req: Request, res: Response): Promise<void> => {
  try {
    const status = req.query.status as BookStatus | undefined;
    const visibility = req.query.visibility as Visibility | undefined;

    const where: any = {};
    if (status) where.status = status;
    if (visibility) where.visibility = visibility;

    const books = await prisma.book.findMany({
      where,
      include: {
        category: true,
        uploader: { select: { id: true, name: true, email: true } },
        _count: { select: { chapters: true, userBooks: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    sendSuccess(res, { books: books.map(withPresentedCover) }, 'All books retrieved');
  } catch (error: any) {
    console.error('getAllBooks error:', error);
    sendServerError(res, 'Failed to fetch books', error, 'ADMIN_BOOKS_FAILED');
  }
};

export const getUsers = async (_req: Request, res: Response): Promise<void> => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        avatar: true,
        createdAt: true,
        _count: {
          select: {
            uploadedBooks: true,
            bookmarks: true,
            notes: true,
            userBooks: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    sendSuccess(res, { users }, 'Users list retrieved');
  } catch (error: any) {
    console.error('getUsers error:', error);
    sendServerError(res, 'Failed to retrieve users', error, 'ADMIN_USERS_FAILED');
  }
};

export const updateUserRole = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { role } = req.body;

    if (!role || ![Role.USER, Role.ADMIN].includes(role)) {
      sendError(res, 'Role must be USER or ADMIN', 'VALIDATION_ERROR', 400);
      return;
    }

    const updated = await prisma.user.update({
      where: { id },
      data: { role },
      select: { id: true, name: true, email: true, role: true }
    });

    sendSuccess(res, { user: updated }, `User role updated to ${role}`);
  } catch (error: any) {
    console.error('updateUserRole error:', error);
    sendServerError(res, 'Failed to update user role', error, 'USER_ROLE_FAILED');
  }
};
