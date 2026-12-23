// Central environment handling. Secrets are never defaulted: a missing or placeholder
// JWT_SECRET is a startup error, never a silent fallback.

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'super-secret-jwt-key-replace-this',
  'your-jwt-secret',
  'changeme',
  'secret',
]);

export class ConfigError extends Error {}

export const getJwtSecret = (): string => {
  const raw = (process.env.JWT_SECRET || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) {
    throw new ConfigError('JWT_SECRET is not set. Refusing to sign or verify tokens.');
  }
  if (KNOWN_PLACEHOLDER_SECRETS.has(raw.toLowerCase())) {
    throw new ConfigError('JWT_SECRET is a known placeholder value. Set a strong random secret.');
  }
  if (raw.length < 16) {
    throw new ConfigError('JWT_SECRET is too short (minimum 16 characters).');
  }
  return raw;
};

/** Called once at process start. Throws ConfigError when the server must not boot. */
export const validateEnv = (): void => {
  getJwtSecret();
};

export const isProduction = (): boolean => process.env.NODE_ENV === 'production';

// ---- Demo / quick-login --------------------------------------------------------------
// The login page has one-click demo pills that submit these emails with the demo password.
// Demo access stays ON by default so the client demo keeps working. Set DEMO_MODE=false
// to disable it (recommended for a production tenant holding real client data).

const DEFAULT_DEMO_EMAILS = [
  'superadmin@babelglobal.com',
  'admin@babelglobal.com',
  'writer@babelglobal.com',
  'reviewer@babelglobal.com',
  'test@gmail.com',
];

export const isDemoModeEnabled = (): boolean =>
  (process.env.DEMO_MODE || 'true').trim().toLowerCase() !== 'false';

export const getDemoPassword = (): string => (process.env.DEMO_PASSWORD || 'password123').trim();

export const getDemoEmails = (): string[] => {
  const fromEnv = (process.env.DEMO_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
  return fromEnv.length ? fromEnv : DEFAULT_DEMO_EMAILS;
};

export const isDemoEmail = (email: string): boolean =>
  isDemoModeEnabled() && getDemoEmails().includes(email.trim().toLowerCase());

export const getDemoStaff = (email: string): { name: string; role: string } | null => {
  const map: Record<string, { name: string; role: string }> = {
    'superadmin@babelglobal.com': { name: 'Super Administrator', role: 'superadmin' },
    'admin@babelglobal.com': { name: 'Case Administrator', role: 'admin' },
    'writer@babelglobal.com': { name: 'Petition Drafter 1', role: 'writer' },
    'reviewer@babelglobal.com': { name: 'Senior Reviewer', role: 'reviewer' },
  };
  return map[email.trim().toLowerCase()] || null;
};
