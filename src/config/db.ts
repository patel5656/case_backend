import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { PrismaClient } from '@prisma/client';

// Resolve .env relative to this file's directory (Backend/.env)
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// Test seam: automated tests inject an in-memory fake so they can never touch a real database.
// Only honoured when NODE_ENV === 'test'.
const testOverride = process.env.NODE_ENV === 'test' ? (globalThis as any).__TEST_PRISMA__ : undefined;

export const prisma: PrismaClient = testOverride ?? new PrismaClient();
