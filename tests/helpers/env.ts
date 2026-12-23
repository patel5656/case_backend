// MUST be the first import of every test file: configures env and injects the fake database
// before any application module is loaded.
import { FakePrisma } from './fakePrisma.js';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'unit-test-secret-0123456789abcdef';
process.env.DEMO_MODE = 'true';
delete process.env.DEMO_PASSWORD;
delete process.env.DEMO_EMAILS;

export const db = new FakePrisma();
(globalThis as any).__TEST_PRISMA__ = db;
