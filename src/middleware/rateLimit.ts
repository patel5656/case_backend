import { Request, Response, NextFunction } from 'express';

interface Bucket { count: number; resetAt: number }

/**
 * Small in-memory fixed-window limiter (no extra dependency). State is per process,
 * which is correct for the current single-instance deployment; use a shared store
 * (Redis) if the API is ever scaled horizontally.
 */
export const createRateLimiter = (opts: {
  windowMs: number;
  max: number;
  keyFn: (req: Request) => string;
  message?: string;
}) => {
  const buckets = new Map<string, Bucket>();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  }, Math.max(opts.windowMs, 60_000));
  sweep.unref?.();

  const middleware = (req: Request, res: Response, next: NextFunction) => {
    const key = opts.keyFn(req);
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + opts.windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > opts.max) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        success: false,
        error: opts.message || 'Too many attempts. Please try again later.',
        retryAfterSeconds: retryAfter
      });
    }
    next();
  };

  /** Forget a key (e.g. after a successful login). */
  (middleware as any).reset = (key: string) => buckets.delete(key);
  (middleware as any).clear = () => buckets.clear();
  return middleware as typeof middleware & { reset: (key: string) => void; clear: () => void };
};

const clientIp = (req: Request): string => req.ip || req.socket?.remoteAddress || 'unknown';
const emailOf = (req: Request): string =>
  String((req.body && req.body.email) || '').trim().toLowerCase();

const WINDOW = 15 * 60 * 1000;

export const loginIpLimiter = createRateLimiter({ windowMs: WINDOW, max: 60, keyFn: r => `login-ip:${clientIp(r)}` });
export const loginAccountLimiter = createRateLimiter({ windowMs: WINDOW, max: 10, keyFn: r => `login:${clientIp(r)}:${emailOf(r)}` });
export const otpRequestLimiter = createRateLimiter({ windowMs: WINDOW, max: 3, keyFn: r => `otp-req:${emailOf(r)}`, message: 'Too many reset requests for this account. Please wait before trying again.' });
export const otpRequestIpLimiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 10, keyFn: r => `otp-req-ip:${clientIp(r)}` });
export const otpVerifyLimiter = createRateLimiter({ windowMs: WINDOW, max: 5, keyFn: r => `otp-verify:${clientIp(r)}:${emailOf(r)}`, message: 'Too many verification attempts. Please request a new code later.' });
export const refreshLimiter = createRateLimiter({ windowMs: WINDOW, max: 30, keyFn: r => `refresh:${clientIp(r)}` });

export const clearAllAuthLimiters = () =>
  [loginIpLimiter, loginAccountLimiter, otpRequestLimiter, otpRequestIpLimiter, otpVerifyLimiter, refreshLimiter].forEach(l => l.clear());
