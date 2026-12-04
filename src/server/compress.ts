import type { NextFunction, Request, Response } from 'express';
import zlib from 'zlib';

const MIN_COMPRESS_BYTES = 1024;

export function jsonGzipMiddleware(req: Request, res: Response, next: NextFunction): void {
  const acceptEncoding = req.headers['accept-encoding'] || '';
  if (typeof acceptEncoding !== 'string' || !acceptEncoding.includes('gzip')) {
    next();
    return;
  }

  const originalJson = res.json.bind(res);

  res.json = ((body: unknown) => {
    const payload = JSON.stringify(body);
    const byteLength = Buffer.byteLength(payload, 'utf8');

    if (byteLength < MIN_COMPRESS_BYTES || res.headersSent) {
      return originalJson(body);
    }

    const compressed = zlib.gzipSync(payload, { level: 6 });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', String(compressed.length));
    return res.send(compressed);
  }) as Response['json'];

  next();
}
