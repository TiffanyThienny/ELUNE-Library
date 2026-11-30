import { Request, Response } from 'express';
import { prisma } from '../config/prisma';
import { formatBookForResponse } from './book.controller';
import { sendSuccess, sendError, sendServerError } from '../utils/response.util';
import { canUserAccessBook } from '../utils/permission.util';

export const getLibrary = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      sendError(res, 'Authentication required to access personal library', 'UNAUTHORIZED', 401);
      return;
    }

    // Ensure all books uploaded by this user are registered in their library
    const uploadedBooks = await prisma.book.findMany({
      where: { uploadedBy: userId },
      select: { id: true }
    });
    // One statement instead of one sequential upsert per upload on every GET.
    if (uploadedBooks.length > 0) {
      await prisma.userBook.createMany({
        data: uploadedBooks.map((ub) => ({ userId, bookId: ub.id })),
        skipDuplicates: true
      });
    }

    const userBooks = await prisma.userBook.findMany({
      where: { userId },
      include: {
        book: {
          include: {
            category: true,
            uploader: { select: { id: true, name: true } },
            chapters: {
              select: { id: true, chapterNumber: true, title: true, _count: { select: { contentBlocks: true } } },
              orderBy: { chapterNumber: 'asc' }
            },
            summaries: {
              where: { summaryType: 'book' },
              take: 1
            },
            readingProgress: {
              where: { userId },
              take: 1
            }
          }
        }
      },
      orderBy: { addedAt: 'desc' }
    });

    // STRICT FILTER: User can only see PUBLIC+APPROVED or their own uploads
    const authorizedItems = userBooks.filter((ub) => ub.book && canUserAccessBook(ub.book, req.user));

    const libraryItems = authorizedItems.map((ub) => ({
      ...formatBookForResponse(ub.book, ub.book.readingProgress[0]),
      isFavorite: ub.isFavorite,
      addedAt: ub.addedAt
    }));

    sendSuccess(res, { library: libraryItems }, 'Personal library retrieved');
  } catch (error: any) {
    console.error('getLibrary error:', error);
    sendServerError(res, 'Failed to fetch personal library', error, 'LIBRARY_FETCH_FAILED');
  }
};

export const addToLibrary = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    const { bookId } = req.params;

    if (!userId) {
      sendError(res, 'Authentication required', 'UNAUTHORIZED', 401);
      return;
    }

    const book = await prisma.book.findUnique({ where: { id: bookId } });
    if (!book) {
      sendError(res, `Book not found with ID ${bookId}`, 'NOT_FOUND', 404);
      return;
    }

    if (!canUserAccessBook(book, req.user)) {
      sendError(res, 'Access denied. You cannot add a private or unapproved volume to your library.', 'FORBIDDEN', 403);
      return;
    }

    const userBook = await prisma.userBook.upsert({
      where: {
        userId_bookId: {
          userId,
          bookId
        }
      },
      update: {},
      create: {
        userId,
        bookId
      }
    });

    sendSuccess(res, userBook, 'Book added to personal library', 201);
  } catch (error: any) {
    console.error('addToLibrary error:', error);
    sendServerError(res, 'Failed to add book to library', error, 'LIBRARY_ADD_FAILED');
  }
};

export const removeFromLibrary = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    const { bookId } = req.params;

    if (!userId) {
      sendError(res, 'Authentication required', 'UNAUTHORIZED', 401);
      return;
    }

    await prisma.userBook.deleteMany({
      where: {
        userId,
        bookId
      }
    });

    sendSuccess(res, { bookId }, 'Book removed from personal library');
  } catch (error: any) {
    console.error('removeFromLibrary error:', error);
    sendServerError(res, 'Failed to remove book from library', error, 'LIBRARY_REMOVE_FAILED');
  }
};

export const toggleFavorite = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    const { bookId } = req.params;

    if (!userId) {
      sendError(res, 'Authentication required', 'UNAUTHORIZED', 401);
      return;
    }

    const book = await prisma.book.findUnique({ where: { id: bookId } });
    if (!book) {
      sendError(res, `Book not found with ID ${bookId}`, 'NOT_FOUND', 404);
      return;
    }

    if (!canUserAccessBook(book, req.user)) {
      sendError(res, 'Access denied. You cannot favorite a private or unapproved volume.', 'FORBIDDEN', 403);
      return;
    }

    const userBook = await prisma.userBook.findUnique({
      where: {
        userId_bookId: {
          userId,
          bookId
        }
      }
    });

    let isFavorite = true;
    if (userBook) {
      isFavorite = !userBook.isFavorite;
      await prisma.userBook.update({
        where: { id: userBook.id },
        data: { isFavorite }
      });
    } else {
      await prisma.userBook.create({
        data: {
          userId,
          bookId,
          isFavorite: true
        }
      });
    }

    sendSuccess(res, { bookId, isFavorite }, `Book favorite status set to ${isFavorite}`);
  } catch (error: any) {
    console.error('toggleFavorite error:', error);
    sendServerError(res, 'Failed to toggle favorite status', error, 'FAVORITE_TOGGLE_FAILED');
  }
};
