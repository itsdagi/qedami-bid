/** Keys written to the `SystemState` table. */
export const SystemStateKey = {
  CRON_HEARTBEAT: 'cron.heartbeat',
  CRON_LOCK: 'cron.lock',
} as const;

/** How old the heartbeat may be before `/health` calls cron "stale". */
export const CRON_HEARTBEAT_STALE_SECONDS = 180;

/**
 * How long a cron pass holds the lock before it is considered abandoned. Longer than
 * `CRON_MAX_SECONDS`, so a pass that is still working is never overtaken, and short
 * enough that a runner killed mid-pass does not block the next minute for long.
 */
export const CRON_LOCK_SECONDS = 120;
