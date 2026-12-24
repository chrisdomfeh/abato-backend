/** `message` is shown to the person as it is, so write it in plain words. */
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export const bad = (message: string, code = 'invalid') => new ApiError(400, code, message);
export const notFound = (what: string) => new ApiError(404, 'not_found', `We could not find that ${what}.`);
export const forbidden = (message = 'You are not allowed to do that.') => new ApiError(403, 'forbidden', message);
export const conflict = (code: string, message: string) => new ApiError(409, code, message);

/** Where alerts are kept for the dashboard. Set when the app starts, so this file does not need the database. */
export const alertStore: { save?: (event: string, data: Record<string, unknown>) => void } = {};

export const log = {
  info: (event: string, data: object = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), level: 'info', event, ...data })),
  /** Something a person on your team should look at. Point your alerting at level "alert". */
  alert: (event: string, data: Record<string, unknown> = {}) => { console.error(JSON.stringify({ at: new Date().toISOString(), level: 'alert', event, ...data })); alertStore.save?.(event, data); },
  error: (event: string, e: unknown, data: object = {}) => console.error(JSON.stringify({ at: new Date().toISOString(), level: 'error', event, message: (e as Error)?.message, stack: (e as Error)?.stack, ...data })),
};
