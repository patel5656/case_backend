import dotenv from 'dotenv';
dotenv.config();

import { createApp } from './appFactory.js';
import { validateEnv, isDemoModeEnabled, getDemoEmails } from './config/env.js';
import { seed } from './config/seed.js';

// Fail safely: never boot with a missing/placeholder JWT secret.
try {
  validateEnv();
} catch (err: any) {
  console.error(`[STARTUP] Refusing to start: ${err.message}`);
  process.exit(1);
}

if (isDemoModeEnabled()) {
  console.warn(`[STARTUP] DEMO_MODE is ON: quick-login is enabled for ${getDemoEmails().join(', ')}. Set DEMO_MODE=false for a production tenant with real client data.`);
}

// Safe initialization on startup (preserves existing data)
seed(false).catch(err => console.warn('Database initialization warning:', err.message || err));

const app = createApp({ seedHandler: async () => { await seed(false); } });
const port = process.env.PORT || 5000;

app.listen(Number(port), '0.0.0.0', () => {
  console.log(`Server is running on port ${port}`);
});

export default app;
