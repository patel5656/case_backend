import nodemailer from 'nodemailer';
import crypto from 'crypto';
import { isProduction } from '../config/env.js';

// ---- OTP store -------------------------------------------------------------------
// In-memory (per process). Codes are stored as salted hashes, are single use, expire in
// 10 minutes, lock after MAX_ATTEMPTS wrong guesses, and re-issuing is throttled.
// There is no fixed/test code: the old '123456' bypass has been removed.

interface OtpEntry {
  hash: string;
  salt: string;
  expiresAt: number;
  attempts: number;
  issuedAt: number;
}

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

const otpStore = new Map<string, OtpEntry>();

const hashCode = (code: string, salt: string) =>
  crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');

const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Returns the plain code (to be emailed), or null if a code was issued too recently. */
export const generateOtp = (email: string): string | null => {
  const key = normalizeEmail(email);
  const existing = otpStore.get(key);
  const now = Date.now();
  if (existing && now - existing.issuedAt < OTP_RESEND_COOLDOWN_MS && existing.expiresAt > now) {
    return null;
  }
  const code = crypto.randomInt(100000, 1000000).toString();
  const salt = crypto.randomBytes(16).toString('hex');
  otpStore.set(key, { hash: hashCode(code, salt), salt, expiresAt: now + OTP_TTL_MS, attempts: 0, issuedAt: now });
  return code;
};

export const verifyOtp = (email: string, inputOtp: string): boolean => {
  const key = normalizeEmail(email);
  const entry = otpStore.get(key);
  if (!entry) return false;

  if (Date.now() > entry.expiresAt || entry.attempts >= MAX_ATTEMPTS) {
    otpStore.delete(key);
    return false;
  }

  entry.attempts += 1;
  const candidate = Buffer.from(hashCode(String(inputOtp ?? '').trim(), entry.salt));
  const expected = Buffer.from(entry.hash);
  const ok = candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  if (ok) otpStore.delete(key); // single use
  return ok;
};

export const clearOtpStore = () => otpStore.clear();


const getTransporter = () => {
  const host = process.env.SMTP_HOST || process.env.EMAIL_HOST;
  const port = Number(process.env.SMTP_PORT || process.env.EMAIL_PORT || 587);
  const user = process.env.SMTP_USER || process.env.EMAIL_USER || process.env.GMAIL_USER;
  const pass = process.env.SMTP_PASS || process.env.EMAIL_PASS || process.env.GMAIL_PASS;

  if (!user || !pass) {
    return null;
  }

  if (host) {
    return nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass }
    });
  }

  // Fallback to gmail service if user looks like gmail
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass }
  });
};

export const sendOtpEmail = async (email: string, otpCode: string): Promise<boolean> => {
  const cleanEmail = email.trim().toLowerCase();
  const transporter = getTransporter();

  if (!transporter) {
    // OTPs are never logged by default. For local development without SMTP only, set
    // DEV_LOG_OTP=true to print codes to the server console (never honoured in production).
    if (process.env.DEV_LOG_OTP === 'true' && !isProduction()) {
      console.warn(`[EMAIL SERVICE] DEV_LOG_OTP: code for ${cleanEmail}: ${otpCode}`);
    } else {
      console.warn(`[EMAIL SERVICE] SMTP is not configured; password reset email to ${cleanEmail} could not be sent.`);
    }
    return false;
  }

  const fromEmail = process.env.SMTP_FROM || process.env.EMAIL_FROM || process.env.SMTP_USER || 'no-reply@babelglobal.com';

  const mailOptions = {
    from: `"Babel Global Case Management" <${fromEmail}>`,
    to: cleanEmail,
    subject: 'Your Password Reset OTP Code - Babel Global',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff;">
        <div style="text-align: center; margin-bottom: 20px;">
          <h2 style="color: #1e3a8a; margin: 0;">Babel Global</h2>
          <p style="color: #64748b; font-size: 14px; margin-top: 4px;">Immigration Case Management System</p>
        </div>
        <hr style="border: none; border-top: 1px solid #f1f5f9; margin: 15px 0;" />
        <h3 style="color: #0f172a; margin-top: 0;">Password Reset Request</h3>
        <p style="color: #334155; font-size: 14px; line-height: 1.5;">
          You requested a password reset for your account (<strong>${cleanEmail}</strong>). Use the verification code below to complete your reset:
        </p>
        <div style="text-align: center; margin: 25px 0;">
          <span style="font-size: 32px; font-weight: bold; letter-spacing: 6px; color: #2563eb; background-color: #eff6ff; padding: 12px 24px; border-radius: 8px; display: inline-block;">
            ${otpCode}
          </span>
        </div>
        <p style="color: #64748b; font-size: 13px; line-height: 1.4;">
          This OTP code is valid for 10 minutes. If you did not request a password reset, please ignore this email.
        </p>
        <hr style="border: none; border-top: 1px solid #f1f5f9; margin: 20px 0;" />
        <p style="color: #94a3b8; font-size: 11px; text-align: center;">
          &copy; 2026 Babel Global Inc. All rights reserved.
        </p>
      </div>
    `
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log(`[EMAIL SERVICE] OTP email sent successfully to ${cleanEmail}: ${info.messageId}`);
    return true;
  } catch (err: any) {
    console.error(`[EMAIL SERVICE] Failed to send email to ${cleanEmail}:`, err.message || err);
    return false;
  }
};
