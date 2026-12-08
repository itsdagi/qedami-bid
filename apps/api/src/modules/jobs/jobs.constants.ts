/** Keys written to the `SystemState` table. */
export const SystemStateKey = {
  CRON_HEARTBEAT: 'cron.heartbeat',
} as const;

/** How old the heartbeat may be before `/health` calls cron "stale". */
export const CRON_HEARTBEAT_STALE_SECONDS = 180;

/**
 * Postgres advisory lock id for the cron runner. Only one runner may work at a
 * time, however many copies cPanel starts.
 */
export const CRON_RUNNER_LOCK_ID = 714_250_001;
