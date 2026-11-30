import { Request, Response } from 'express';
import { prisma } from '../config/prisma';
import { sendSuccess, sendError, sendServerError } from '../utils/response.util';
import { ensureBookAccess, ensureParagraphAnchorAccess } from '../utils/bookAccess.util';

export const HIGHLIGHT_PREFIX = '__ELUNE_HL__:';
const ALLOWED_COLORS = ['amber', 'sage', 'rose', 'sky'] as const;
export type HighlightColor = (typeof ALLOWED_COLORS)[number];

interface HighlightPayload {
  color: HighlightColor;
  text: string;
  startOffset?: number;
  endOffset?: number;
}

function encodeHighlight(payload: HighlightPayload): string {
  return `${HIGHLIGHT_PREFIX}${JSON.stringify(payload)}`;
}

function decodeHighlight(raw: string): HighlightPayload {
  if (!raw.startsWith(HIGHLIGHT_PREFIX)) {
    return { color: 'amber', text: raw };
  }
  try {
    const parsed = JSON.parse(raw.slice(HIGHLIGHT_PREFIX.length));
    const color = ALLOWED_COLORS.includes(parsed?.color) ? parsed.color : 'amber';
    return {
      color,
      text: typeof parsed?.text === 'string' ? parsed.text : '',
      startOffset: typeof parsed?.startOffset === 'number' ? parsed.startOffset : undefined,
      endOffset: typeof parsed?.endOffset === 'number' ? parsed.endOffset : undefined,
    };
  } catch {
    return { color: 'amber', text: raw.slice(HIGHLIGHT_PREFIX.length) };
  }
}

export const getHighlights = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      sendError(res, 'Authentication required', 'UNAUTHORIZED', 401);
      return;
    }

    const bookId = typeof req.query.bookId === 'string' && req.query.bookId.trim() ? req.query.bookId.trim() : undefined;
    if (bookId && !(await ensureBookAccess(req, res, bookId))) return;

    const rows = await prisma.note.findMany({
      where: {
        userId,
        ...(bookId ? { bookId } : {}),
        content: { startsWith: HIGHLIGHT_PREFIX },
      },
      include: {
        book: { select: { title: true } },
        chapter: { select: { title: true } },
      },
      orderBy: [{ pageNumber: 'asc' }, { createdAt: 'desc' }],
    });

    const formatted = rows.map((n) => {
      const payload = decodeHighlight(n.content);
      return {
        id: n.id,
        bookId: n.bookId,
        bookTitle: n.book.title,
        chapterId: n.chapterId,
        chapterTitle: n.chapter.title,
        contentBlockId: n.contentBlockId,
        pageNumber: n.pageNumber,
        text: payload.text,
        color: payload.color,
        startOffset: payload.startOffset,
        endOffset: payload.endOffset,
        createdAt: n.createdAt,
      };
    });

    sendSuccess(res, { highlights: formatted }, 'Highlights retrieved');
  } catch (error: any) {
    console.error('getHighlights error:', error);
    sendServerError(res, 'Failed to fetch highlights', error, 'HIGHLIGHTS_FETCH_FAILED');
  }
};

export const createHighlight = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    const { bookId, chapterId, contentBlockId, pageNumber, text, color, startOffset, endOffset } = req.body;

    if (!userId) {
      sendError(res, 'Authentication required', 'UNAUTHORIZED', 401);
      return;
    }

    const cleanText = typeof text === 'string' ? text.trim() : '';
    if (!bookId || !cleanText) {
      sendError(res, 'bookId and text are required', 'VALIDATION_ERROR', 400);
      return;
    }
    if (cleanText.length > 2000) {
      sendError(res, 'Highlighted text must be 2000 characters or less', 'VALIDATION_ERROR', 400);
      return;
    }

    const chosenColor: HighlightColor = ALLOWED_COLORS.includes(color) ? color : 'amber';
    const targetPage = pageNumber ? Math.max(1, Number(pageNumber)) : 1;

    if (!(await ensureBookAccess(req, res, bookId))) return;

    let targetChapterId = chapterId as string | undefined;
    let targetContentBlockId = contentBlockId as string | undefined;

    if (targetChapterId && targetContentBlockId) {
      if (!(await ensureParagraphAnchorAccess(req, res, bookId, targetChapterId, targetContentBlockId))) return;
    } else {
      // Find an anchor block on or before targetPage for this book
      const chapters = await prisma.chapter.findMany({
        where: { bookId },
        orderBy: { chapterNumber: 'asc' },
        include: {
          contentBlocks: {
            orderBy: { blockIndex: 'asc' },
            select: { id: true, pageNumber: true },
          },
        },
      });
      let best: { chapterId: string; contentBlockId: string; pageNumber: number } | null = null;
      let first: { chapterId: string; contentBlockId: string; pageNumber: number } | null = null;
      for (const ch of chapters) {
        for (const b of ch.contentBlocks) {
          const cand = { chapterId: ch.id, contentBlockId: b.id, pageNumber: b.pageNumber || 1 };
          if (!first || cand.pageNumber < first.pageNumber) first = cand;
          if (cand.pageNumber <= targetPage && (!best || cand.pageNumber >= best.pageNumber)) best = cand;
        }
      }
      const anchor = best || first;
      if (!anchor) {
        sendError(res, 'No text content blocks found to anchor highlight for this book', 'NOT_FOUND', 404);
        return;
      }
      targetChapterId = anchor.chapterId;
      targetContentBlockId = anchor.contentBlockId;
    }

    const payload: HighlightPayload = {
      color: chosenColor,
      text: cleanText,
      ...(typeof startOffset === 'number' ? { startOffset } : {}),
      ...(typeof endOffset === 'number' ? { endOffset } : {}),
    };

    const created = await prisma.note.create({
      data: {
        userId,
        bookId,
        chapterId: targetChapterId,
        contentBlockId: targetContentBlockId,
        pageNumber: targetPage,
        content: encodeHighlight(payload),
      },
      include: {
        book: { select: { title: true } },
        chapter: { select: { title: true } },
      },
    });

    sendSuccess(
      res,
      {
        highlight: {
          id: created.id,
          bookId: created.bookId,
          bookTitle: created.book.title,
          chapterId: created.chapterId,
          chapterTitle: created.chapter.title,
          contentBlockId: created.contentBlockId,
          pageNumber: created.pageNumber,
          text: payload.text,
          color: payload.color,
          startOffset: payload.startOffset,
          endOffset: payload.endOffset,
          createdAt: created.createdAt,
        },
      },
      'Highlight created',
      201
    );
  } catch (error: any) {
    console.error('createHighlight error:', error);
    sendServerError(res, 'Failed to create highlight', error, 'HIGHLIGHT_CREATE_FAILED');
  }
};

export const deleteHighlight = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      sendError(res, 'Authentication required', 'UNAUTHORIZED', 401);
      return;
    }

    const existing = await prisma.note.findUnique({ where: { id } });
    if (!existing || !existing.content.startsWith(HIGHLIGHT_PREFIX)) {
      sendError(res, 'Highlight not found', 'NOT_FOUND', 404);
      return;
    }

    if (existing.userId !== userId) {
      sendError(res, 'Unauthorized to delete this highlight', 'FORBIDDEN', 403);
      return;
    }

    await prisma.note.delete({ where: { id } });
    sendSuccess(res, { id }, 'Highlight deleted');
  } catch (error: any) {
    console.error('deleteHighlight error:', error);
    sendServerError(res, 'Failed to delete highlight', error, 'HIGHLIGHT_DELETE_FAILED');
  }
};
