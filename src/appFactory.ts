import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import authRoutes from './routes/authRoutes.js';
import clientRoutes from './routes/clientRoutes.js';
import caseRoutes from './routes/caseRoutes.js';
import docRoutes from './routes/docRoutes.js';
import taskRoutes from './routes/taskRoutes.js';
import reviewRoutes from './routes/reviewRoutes.js';
import aiRoutes from './routes/aiRoutes.js';
import paymentRoutes from './routes/paymentRoutes.js';
import messageRoutes from './routes/messageRoutes.js';
import appointmentRoutes from './routes/appointmentRoutes.js';
import dashboardRoutes from './routes/dashboardRoutes.js';
import templateRoutes from './routes/templateRoutes.js';
import settingRoutes from './routes/settingRoutes.js';
import userRoutes from './routes/userRoutes.js';
import reportRoutes from './routes/reportRoutes.js';
import { authMiddleware } from './middleware/authMiddleware.js';
import { uploadsGuard } from './middleware/uploadsGuard.js';
import { roleMiddleware } from './middleware/roleMiddleware.js';
import { prisma } from './config/db.js';
import { isProduction } from './config/env.js';

const DEFAULT_ORIGINS = [
  'https://casemanagementproject1.netlify.app',
  'https://casemanagementcode.netlify.app',
  'https://thriving-sunburst-6e4b14.netlify.app',
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:5174',
  'http://localhost:5000',
  'http://localhost:5001',
  'http://localhost:5005'
];

export const getAllowedOrigins = (): string[] => {
  const origins = new Set(DEFAULT_ORIGINS);
  const extra = [process.env.FRONTEND_URL || '', ...(process.env.CORS_ORIGINS || '').split(',')];
  extra.map(o => o.trim().replace(/\/$/, '')).filter(Boolean).forEach(o => origins.add(o));
  return [...origins];
};

export const createApp = (opts: { seedHandler?: () => Promise<void> } = {}) => {
  const app = express();
  app.set('trust proxy', 1); // behind Railway's proxy: req.ip must be the real client for rate limits
  app.disable('x-powered-by');

  // Only known frontends receive CORS headers. The old code reflected ANY origin with credentials,
  // and advertised the (now removed) X-User-Role header.
  const allowed = getAllowedOrigins();
  app.use(cors({
    origin: (origin, callback) => callback(null, !origin || allowed.includes(origin)),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
    optionsSuccessStatus: 200
  }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  const uploadsDir = path.join(process.cwd(), 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  app.use(express.json({ limit: '1mb' }));
  // Uploaded files are private: signed link or Bearer token with case access (see uploadsGuard).
  app.use('/uploads', uploadsGuard, express.static(uploadsDir, { index: false, dotfiles: 'deny' }));

  // Malformed JSON => 400 instead of 500
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err && (err as any).status === 400) {
      return res.status(400).json({ success: false, error: 'Invalid JSON payload in request body.' });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ success: false, error: 'Request body too large' });
    }
    next(err);
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/clients', clientRoutes);
  app.use('/api/cases', caseRoutes);
  app.use('/api/documents', docRoutes);
  app.use('/api/tasks', taskRoutes);
  app.use('/api/reviews', reviewRoutes);
  app.use('/api/ai', aiRoutes);
  app.use('/api/payments', paymentRoutes);
  app.use('/api/messages', messageRoutes);
  app.use('/api/appointments', appointmentRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/templates', templateRoutes);
  app.use('/api/settings', settingRoutes);
  app.use('/api/reports', reportRoutes);
  app.use('/api/users', userRoutes);

  // Seed endpoint: previously public, and it ran `prisma db push --accept-data-loss`.
  // Now superadmin-only and it never touches the schema; it only runs the (idempotent) seed.
  app.get('/api/seed', authMiddleware, roleMiddleware(['superadmin']), async (_req, res) => {
    try {
      if (opts.seedHandler) await opts.seedHandler();
      const counts = {
        users: await prisma.user.count(),
        clients: await prisma.client.count(),
        cases: await prisma.case.count(),
        recommenders: await prisma.recommender.count(),
        documents: await prisma.document.count(),
        tasks: await prisma.task.count(),
        payments: await prisma.payment.count(),
        messages: await prisma.message.count(),
        appointments: await prisma.appointment.count()
      };
      return res.json({ success: true, message: 'Database seeded / checked successfully.', counts });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: 'Seed failed' });
    }
  });

  app.get('/', (_req, res) => {
    res.json({ message: 'Case Management System Backend API is active.' });
  });

  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(err.stack || err);
    res.status(500).json({ success: false, error: isProduction() ? 'Internal Server Error' : (err.message || 'Internal Server Error') });
  });

  return app;
};
