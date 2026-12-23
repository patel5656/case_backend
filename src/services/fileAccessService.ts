import crypto from 'crypto';
import { Request } from 'express';
import { getJwtSecret } from '../config/env.js';

/**
 * Local uploads are no longer public. Every /uploads/<file> request needs either a Bearer token
 * with access to the file's case, or a short-lived signed link (?exp=&sig=) that the API only
 * hands out to users who may view the document. Signed links keep browser features that cannot
 * send headers (links, <iframe>, downloads) working with the existing fileUrl fields.
 */

export const SIGNED_URL_TTL_SECONDS = 60 * 60;

const key = () => crypto.createHash('sha256').update(`uploads-link:${getJwtSecret()}`).digest();

const mac = (fileName: string, exp: number) =>
  crypto.createHmac('sha256', key()).update(`${fileName}\n${exp}`).digest('hex');

export const signUpload = (fileName: string, ttlSeconds = SIGNED_URL_TTL_SECONDS) => {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  return { exp, sig: mac(fileName, exp) };
};

export const verifyUploadSignature = (fileName: string, exp: unknown, sig: unknown): boolean => {
  const e = Number(exp);
  if (!Number.isFinite(e) || e < Math.floor(Date.now() / 1000) || typeof sig !== 'string') return false;
  const expected = Buffer.from(mac(fileName, e));
  const given = Buffer.from(sig);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
};

/** "/uploads/<name>" (optionally with host / query) -> "<name>", else null (e.g. external URLs). */
export const extractUploadName = (fileUrl?: string | null): string | null => {
  if (!fileUrl) return null;
  const m = fileUrl.match(/\/uploads\/([^/?#]+)(?:[?#].*)?$/);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
};

export const requestBaseUrl = (req: Request): string => `${req.protocol}://${req.get('host')}`;

/** Rebuilds a document's fileUrl against the current host with a fresh signature. */
export const signDocumentUrl = (fileUrl: string | null | undefined, baseUrl: string): string | null | undefined => {
  const name = extractUploadName(fileUrl);
  if (!name) return fileUrl; // external storage URL: untouched
  const { exp, sig } = signUpload(name);
  return `${baseUrl}/uploads/${encodeURIComponent(name)}?exp=${exp}&sig=${sig}`;
};

export const withSignedUrl = <T extends { fileUrl?: string | null }>(doc: T, baseUrl: string): T =>
  ({ ...doc, fileUrl: signDocumentUrl(doc.fileUrl, baseUrl) });

// Content that browsers would execute if served inline from our origin.
const ACTIVE_CONTENT = /\.(html?|xhtml|svg|xml|js|mjs)$/i;
const BLOCKED_UPLOAD = /\.(html?|xhtml|svg|js|mjs|exe|bat|cmd|com|scr|msi|dll|sh|php\d?|jsp|asp|aspx|ps1|vbs|jar)$/i;

export const isBlockedUpload = (fileName: string) => BLOCKED_UPLOAD.test(fileName);
export const mustDownload = (fileName: string) => ACTIVE_CONTENT.test(fileName);
