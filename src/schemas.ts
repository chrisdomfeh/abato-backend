import { z } from 'zod';
import { config } from './config.js';
import { storagePrefix } from './supabase.js';

const words = (min: number, max: number, message: string) => z.string(message).trim().min(min, message).max(max, message);
const upTo = (max: number, what: string) => z.string().trim().max(max, `${what} can have up to ${max} characters.`).default('');
export const topic = z.enum(['business', 'campus', 'music', 'fashion', 'sports', 'community', 'tech', 'food']);
/** Only photos from our own storage, or a Google profile photo. Otherwise anyone could point the app at any address. */
const photo = z.string().max(500).refine((u) => u.startsWith(storagePrefix) || u.startsWith('https://lh3.googleusercontent.com/'), 'Upload the photo first.').nullable().default(null);
const phone = z.string().transform((s) => s.replace(/[\s-]/g, '')).refine((s) => s === '' || /^(0|\+?233)\d{9}$/.test(s), 'Enter a Ghana number with 10 digits, such as 024 000 0000.');

export const profilePatch = z.object({
  name: words(2, 50, 'Your name needs 2 to 50 characters.'), phone, bio: z.string().trim().max(200, 'Your bio can have up to 200 characters.'), avatarUrl: photo.unwrap(),
  goals: z.array(z.enum(['vote', 'compete', 'organise'])).max(3), topics: z.array(topic).max(8), setupDone: z.boolean(), referredBy: z.string().trim().toUpperCase().max(8),
}).partial();
export const payout = z.object({
  method: z.enum(['momo', 'bank']), provider: z.string().min(2, 'Choose a network or bank.').max(80), number: z.string().transform((s) => s.replace(/[\s-]/g, '')), name: words(3, 80, 'Enter the name on the account.'),
}).refine((p) => (p.method === 'momo' ? /^(0|\+?233)\d{9}$/ : /^\d{8,16}$/).test(p.number), 'That account number does not look right.');

export const contestant = z.object({ id: z.string().max(60).optional(), categoryId: z.string().max(60), name: words(2, 50, 'Each name needs 2 to 50 characters.'), tagline: upTo(60, 'The short line'), bio: upTo(500, 'The description'), photoUrl: photo });
const pct = z.number().int('Shares must be whole numbers.').min(0, 'A share cannot be below 0%.').max(100, 'A share cannot be above 100%.');
export const campaign = z.object({
  publish: z.boolean().default(false), title: words(4, 70, 'Give the campaign a title of 4 to 70 characters.'), description: upTo(600, 'The description'), rules: upTo(2000, 'The rules'),
  type: z.enum(['awards', 'contest', 'poll']), topic, voteModel: z.enum(['paid', 'free']), cover: z.object({ art: z.enum(['weave', 'rays', 'arches', 'steps', 'orbit', 'dots']), imageUrl: photo }),
  startsAt: z.iso.datetime({ offset: true }), endsAt: z.iso.datetime({ offset: true }),
  categories: z.array(z.object({ id: z.string().max(60), name: upTo(40, 'A category name') })).min(1, 'Add at least one category.').max(20, 'A campaign can have up to 20 categories.'),
  contestants: z.array(contestant).max(300, 'A campaign can have up to 300 entries.'), split: z.object({ organiser: pct, first: pct, second: pct, third: pct }),
  extraPrizes: z.tuple([upTo(60, 'A prize'), upTo(60, 'A prize'), upTo(60, 'A prize')]), resultsVisibility: z.enum(['live', 'ranks', 'hidden']), applicationsOpen: z.boolean(),
}).refine((c) => new Set(c.categories.map((k) => k.id)).size === c.categories.length, 'Two categories have the same id.')
  .refine((c) => c.contestants.every((k) => c.categories.some((x) => x.id === k.categoryId)), 'Every entry needs a category.')
  .refine((c) => c.type === 'awards' || c.categories.length === 1, 'Only awards can have more than one category.');
export type CampaignBody = z.output<typeof campaign>;

/** Stops the server from being used to send people to someone else's website. */
const returnUrl = z.string().max(500).refine((u) => {
  if (u.startsWith('abato://')) return true;
  if (config.allowExpoGo && /^exps?:\/\//.test(u)) return true;
  try { return config.webOrigins.includes(new URL(u).origin); } catch { return false; }
}, 'This app cannot take payments. Its address is not on the list.');
export const checkout = z.object({
  code: z.string().transform((s) => s.toUpperCase().replace(/[^A-Z0-9]/g, '')), votes: z.number().int('Choose a whole number of votes.').min(1, 'Choose at least one vote.'),
  email: z.email('Enter a full email address, such as you@example.com.').max(200), name: z.string().trim().max(80).optional(), phone: z.string().trim().max(20).optional(), anonymous: z.boolean().default(false), returnUrl,
});
export const report = z.object({ targetType: z.enum(['campaign', 'contestant']), targetId: z.uuid(), reason: words(2, 100, 'Choose a reason.'), detail: upTo(500, 'The detail') });
