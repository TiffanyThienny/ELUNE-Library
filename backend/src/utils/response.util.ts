import { Response } from 'express';

export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  message?: string;
  error?: string;
}

export const sendSuccess = <T>(
  res: Response,
  data?: T,
  message: string = 'Operation successful',
  statusCode: number = 200
): Response => {
  return res.status(statusCode).json({
    success: true,
    data,
    message
  });
};

export const sendError = (
  res: Response,
  message: string = 'An error occurred',
  error?: string,
  statusCode: number = 400
): Response => {
  return res.status(statusCode).json({
    success: false,
    message,
    error: error || message
  });
};

/**
 * Send a 5xx response without leaking internal database, filesystem, or stack
 * details outside local development.
 */
export const sendServerError = (
  res: Response,
  publicMessage: string,
  err: unknown,
  code: string = 'INTERNAL_ERROR',
  statusCode: number = 500
): Response => {
  const detail =
    process.env.NODE_ENV === 'development' && err instanceof Error && err.message
      ? err.message
      : code;
  return sendError(res, publicMessage, detail, statusCode);
};
