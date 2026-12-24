import { readFileSync } from 'node:fs';

const text = (name: string, fallback?: string) => {
  const v = (process.env[name] ?? '').trim() || fallback;
  if (v === undefined) throw new Error(`Missing setting: ${name}. See .env.example.`);
  return v;
};
const url = (name: string) => text(name).replace(/\/+$/, '');
const list = (name: string) => text(name, '').split(',').map((s) => s.trim()).filter(Boolean);
const caFile = text('DATABASE_CA_FILE', '');

export const config = {
  port: Number(text('PORT', '4000')),
  databaseUrl: text('DATABASE_URL'),
  databaseCa: caFile ? readFileSync(caFile, 'utf8') : null,
  supabaseUrl: url('SUPABASE_URL'),
  supabaseKey: text('SUPABASE_SECRET_KEY'),
  supabaseJwtSecret: text('SUPABASE_JWT_SECRET', ''),
  paystackKey: text('PAYSTACK_SECRET_KEY'),
  paystackUrl: text('PAYSTACK_URL', 'https://api.paystack.co'),
  expoPushUrl: text('EXPO_PUSH_URL', 'https://exp.host/--/api/v2/push/send'),
  apiUrl: url('PUBLIC_API_URL'),
  webOrigins: list('WEB_URL').map((u) => new URL(u).origin),
  /** Address of the admin dashboard */
  adminOrigins: list('ADMIN_URL').map((u) => new URL(u).origin),
  allowExpoGo: text('ALLOW_EXPO_GO', 'false') === 'true',
  trustProxy: Number(text('TRUST_PROXY', '0')),
  admins: new Set(list('ADMIN_USER_IDS')),
  adminEmails: list('ADMIN_EMAILS').map((e) => e.toLowerCase()),
  requireVerifiedHosts: text('REQUIRE_VERIFIED_HOSTS', 'false') === 'true',
  runJobs: text('RUN_JOBS', 'true') === 'true',
  rateLimits: text('RATE_LIMITS', 'on') === 'on',
};
