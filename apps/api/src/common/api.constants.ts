/** Every route lives under this prefix. Kept out of `main.ts` so modules can read it
 *  without importing the entry point. */
export const API_PREFIX = 'api/v1';

/** Largest request body the API accepts. Webhooks are small; uploads go to storage. */
export const BODY_LIMIT = '100kb';
