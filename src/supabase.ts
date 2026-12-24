import { config } from './config.js';

const headers = { apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}` };
export const storagePrefix = `${config.supabaseUrl}/storage/v1/object/public/uploads/`;

export async function saveImage(path: string, image: Buffer) {
  const res = await fetch(`${config.supabaseUrl}/storage/v1/object/uploads/${path}`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'image/webp', 'Cache-Control': 'max-age=31536000' }, body: new Uint8Array(image), signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Storage said ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return storagePrefix + path;
}
export async function deleteLogin(userId: string) {
  const res = await fetch(`${config.supabaseUrl}/auth/v1/admin/users/${userId}`, { method: 'DELETE', headers, signal: AbortSignal.timeout(20000) });
  if (!res.ok && res.status !== 404) throw new Error(`Supabase could not delete the login: ${res.status}`);
}
