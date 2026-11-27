import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { sendSuccess, sendError } from '../utils/response.util';

/**
 * Categories. Reading is public; create / edit / delete are ADMIN only (route level).
 * Deleting a category that books still use is refused unless the admin names a
 * replacement category: the books are moved and the category removed in one
 * transaction, so no book silently loses its category.
 */

export const slugify = (name: string) =>
  name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

const NAME_MAX = 60;
const DESCRIPTION_MAX = 500;

function validate(body: any, partial: boolean): { name?: string; description?: string | null; error?: string } {
  const out: { name?: string; description?: string | null; error?: string } = {};
  if (body.name !== undefined || !partial) {
    const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
    if (!name) return { error: 'Category name is required.' };
    if (name.length > NAME_MAX) return { error: `Category name must be at most ${NAME_MAX} characters.` };
    if (!slugify(name)) return { error: 'Category name must contain letters or digits.' };
    out.name = name;
  }
  if (body.description !== undefined) {
    if (body.description !== null && typeof body.description !== 'string') return { error: 'Description must be text.' };
    const d = (body.description || '').trim();
    if (d.length > DESCRIPTION_MAX) return { error: `Description must be at most ${DESCRIPTION_MAX} characters.` };
    out.description = d || null;
  }
  return out;
}

/** Map Prisma errors to clean responses (never leak internals). */
function prismaFailure(res: Response, error: any, what: string): void {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') { sendError(res, 'A category with this name already exists.', 'CATEGORY_EXISTS', 409); return; }
    if (error.code === 'P2025') { sendError(res, 'Category not found.', 'NOT_FOUND', 404); return; }
  }
  console.error(`${what} error:`, error?.code || error?.name || error);
  sendError(res, `Failed to ${what.replace(/([A-Z])/g, ' $1').toLowerCase()}.`, 'CATEGORY_ERROR', 500);
}

export const getCategories = async (_req: Request, res: Response): Promise<void> => {
  try {
    const categories = await prisma.category.findMany({
      include: { _count: { select: { books: true } } },
      orderBy: { name: 'asc' }
    });
    sendSuccess(res, { categories }, 'Categories retrieved');
  } catch (error: any) {
    prismaFailure(res, error, 'getCategories');
  }
};

export const createCategory = async (req: Request, res: Response): Promise<void> => {
  const v = validate(req.body || {}, false);
  if (v.error) { sendError(res, v.error, 'VALIDATION_ERROR', 400); return; }
  try {
    const category = await prisma.category.create({
      data: { name: v.name!, slug: slugify(v.name!), description: v.description ?? null },
      include: { _count: { select: { books: true } } }
    });
    sendSuccess(res, { category }, 'Category created', 201);
  } catch (error: any) {
    prismaFailure(res, error, 'createCategory');
  }
};

export const updateCategory = async (req: Request, res: Response): Promise<void> => {
  const v = validate(req.body || {}, true);
  if (v.error) { sendError(res, v.error, 'VALIDATION_ERROR', 400); return; }
  if (v.name === undefined && v.description === undefined) { sendError(res, 'Nothing to update.', 'VALIDATION_ERROR', 400); return; }
  try {
    // Books reference the category by id, so renaming keeps every relationship.
    const category = await prisma.category.update({
      where: { id: req.params.id },
      data: {
        ...(v.name !== undefined ? { name: v.name, slug: slugify(v.name) } : {}),
        ...(v.description !== undefined ? { description: v.description } : {})
      },
      include: { _count: { select: { books: true } } }
    });
    sendSuccess(res, { category }, 'Category updated');
  } catch (error: any) {
    prismaFailure(res, error, 'updateCategory');
  }
};

export const deleteCategory = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const reassignTo = typeof req.query.reassignTo === 'string' && req.query.reassignTo ? req.query.reassignTo : null;
  try {
    const category = await prisma.category.findUnique({ where: { id }, include: { _count: { select: { books: true } } } });
    if (!category) { sendError(res, 'Category not found.', 'NOT_FOUND', 404); return; }
    const bookCount = category._count.books;

    if (bookCount > 0 && !reassignTo) {
      sendError(res, `"${category.name}" is used by ${bookCount} book(s). Choose another category to move them to before deleting it.`, 'CATEGORY_IN_USE', 409);
      return;
    }
    if (reassignTo) {
      if (reassignTo === id) { sendError(res, 'Choose a different category to move the books to.', 'VALIDATION_ERROR', 400); return; }
      const target = await prisma.category.findUnique({ where: { id: reassignTo }, select: { id: true } });
      if (!target) { sendError(res, 'The category to move the books to does not exist.', 'NOT_FOUND', 404); return; }
    }

    const moved = await prisma.$transaction(async (tx) => {
      const r = reassignTo ? await tx.book.updateMany({ where: { categoryId: id }, data: { categoryId: reassignTo } }) : { count: 0 };
      // Guard against a book added to this category between the check and the delete.
      const left = await tx.book.count({ where: { categoryId: id } });
      if (left > 0) throw Object.assign(new Error('in use'), { inUse: left });
      await tx.category.delete({ where: { id } });
      return r.count;
    });
    sendSuccess(res, { id, movedBooks: moved, reassignedTo: reassignTo }, moved ? `Category deleted; ${moved} book(s) moved` : 'Category deleted');
  } catch (error: any) {
    if (error?.inUse) { sendError(res, 'Books were added to this category meanwhile; try again.', 'CATEGORY_IN_USE', 409); return; }
    prismaFailure(res, error, 'deleteCategory');
  }
};
