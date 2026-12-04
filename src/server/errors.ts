import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export type ApiErrorCode = 'VALIDATION_ERROR' | 'SOURCE_UNAVAILABLE' | 'UPSTREAM_ERROR' | 'NOT_FOUND' | 'RATE_LIMITED' | 'DOWNLOAD_FAILED' | 'STORAGE_ERROR' | 'PAYLOAD_TOO_LARGE' | 'INTERNAL_ERROR';

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code: ApiErrorCode, public readonly details?: unknown) {
    super(message); this.name = 'ApiError';
  }
}

export function sendApiError(res: Response, status: number, code: ApiErrorCode, message: string, details?: unknown): void {
  const error: Record<string, unknown> = { code, message, requestId: String(res.locals.requestId ?? randomUUID()) };
  if (details !== undefined) error.details = details;
  res.status(status).json({ error });
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const supplied = req.header('x-request-id');
  res.locals.requestId = supplied && /^[a-zA-Z0-9._-]{1,80}$/.test(supplied) ? supplied : randomUUID();
  res.setHeader('X-Request-Id', res.locals.requestId);
  next();
}

export function apiErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) return next(err);
  if (err instanceof ApiError) { sendApiError(res, err.status, err.code, err.message, err.details); return; }
  console.error(`[${String(res.locals.requestId ?? 'no-request-id')}]`, err);
  sendApiError(res, 500, 'INTERNAL_ERROR', 'Внутренняя ошибка сервера',
    process.env.NODE_ENV === 'development' && err instanceof Error ? { reason: err.message } : undefined);
}
