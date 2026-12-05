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

function sanitizeLogValue(value: unknown, key = ''): unknown {
  if (/(^|[-_])(url|token|secret|password|authorization|cookie|api[-_]?key)([-_]|$)/i.test(key) || /^(url|token|secret|password|authorization|cookie|apiKey)$/i.test(key)) {
    return '[REDACTED]';
  }

  if (typeof value === 'string') {
    return value.length > 240 ? `${value.slice(0, 240)}…[truncated]` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeLogValue(item));
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 40)
        .map(([childKey, childValue]) => [childKey, sanitizeLogValue(childValue, childKey)])
    );
  }
  return String(value);
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const existing = res.locals.requestId;
  const supplied = req.header('x-request-id');
  res.locals.requestId = existing ?? (
    supplied && /^[a-zA-Z0-9._-]{1,80}$/.test(supplied) ? supplied : randomUUID()
  );
  res.setHeader('X-Request-Id', res.locals.requestId);
  next();
}

/**
 * Logs every incoming HTTP request once the response completes. Query values are
 * included for debugging, while credentials and URL parameters are redacted.
 * Request bodies are represented by field names only (never raw body values).
 */
export function requestLoggingMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();
  const requestId = String(res.locals.requestId ?? randomUUID());
  const requestDetails = {
    requestId,
    method: req.method,
    path: req.path,
    query: sanitizeLogValue(req.query),
  };

  const writeLog = (event: 'http_request_completed' | 'http_request_aborted', statusCode: number) => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const level = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      event,
      ...requestDetails,
      bodyFields: req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? Object.keys(req.body as Record<string, unknown>)
        : [],
      statusCode,
      durationMs: Math.round(durationMs * 100) / 100,
    }));
  };

  res.once('finish', () => writeLog('http_request_completed', res.statusCode));
  res.once('close', () => {
    if (!res.writableFinished) writeLog('http_request_aborted', res.statusCode);
  });

  next();
}

/** Writes structured error details to stdout/stderr, correlated by request ID. */
export function logApiError(req: Request, error: unknown, context: string): void {
  const requestId = String(req.res?.locals.requestId ?? 'no-request-id');
  const details = error instanceof Error
    ? {
        name: error.name,
        message: error.message.slice(0, 2000),
        stack: error.stack?.slice(0, 12000),
      }
    : { value: sanitizeLogValue(error) };

  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: 'error',
    event: 'api_error',
    requestId,
    method: req.method,
    path: req.path,
    context,
    error: details,
  }));
}

export function apiErrorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) return next(err);
  if (err instanceof ApiError) {
    logApiError(req, err, 'api_error_handler');
    sendApiError(res, err.status, err.code, err.message, err.details);
    return;
  }
  logApiError(req, err, 'unhandled_api_error');
  sendApiError(res, 500, 'INTERNAL_ERROR', 'Внутренняя ошибка сервера',
    process.env.NODE_ENV === 'development' && err instanceof Error ? { reason: err.message } : undefined);
}
