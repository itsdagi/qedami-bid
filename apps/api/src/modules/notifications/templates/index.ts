import { Language, NotificationChannel } from '@qedami/shared';
import { DISPLAY_TIME_ZONE } from '../../../common/clock';
import { am } from './am';
import { en } from './en';
import { TEMPLATES, type TemplateName } from './catalogue';

const CATALOGUE = { am, en } as const;

/** How much of an auction title an SMS carries. Ge'ez fits 70 characters in one part. */
export const SMS_TITLE_MAX = 18;

export type TemplateData<N extends TemplateName> = Parameters<(typeof en)[N]>[0];

/** Render a template in the reader's language, falling back to Amharic. */
export function renderTemplate<N extends TemplateName>(
  language: Language | string | null | undefined,
  name: N,
  data: TemplateData<N>,
): string {
  const catalogue = language === Language.en ? CATALOGUE.en : CATALOGUE.am;
  const template = catalogue[name] as (input: unknown) => string;
  return template(data);
}

/**
 * Render for one channel. SMS gets a shortened title so the message stays in a single
 * part; the in-app copy, which has a screen to live on, keeps the whole thing.
 */
export function renderForChannel<N extends TemplateName>(
  language: Language | string | null | undefined,
  name: N,
  data: TemplateData<N>,
  channel: NotificationChannel,
): string {
  return renderTemplate(
    language,
    name,
    channel === NotificationChannel.SMS ? shortenTitle(data) : data,
  );
}

/**
 * Truncate the title fields for SMS. One transform for every template, rather than
 * each one remembering to do it: a long auction name must not push a warning into a
 * second part, or off the end of it.
 */
export function shortenTitle<D>(data: D): D {
  if (!data || typeof data !== 'object') return data;

  const shortened = { ...(data as Record<string, unknown>) };
  let changed = false;

  for (const field of ['title', 'titleAm'] as const) {
    const value = shortened[field];
    if (typeof value !== 'string' || value.length <= SMS_TITLE_MAX) continue;
    shortened[field] = `${value.slice(0, SMS_TITLE_MAX - 1).trimEnd()}…`;
    changed = true;
  }

  return changed ? (shortened as D) : data;
}

/**
 * The confirmation an excluded user is sent. The date is shown in Addis Ababa, because
 * that is the clock they live by, and never as a machine timestamp.
 */
export function exclusionData(endsAt: Date | null): { until: string | null } {
  return { until: endsAt === null ? null : ADDIS_DATE.format(endsAt) };
}

const ADDIS_DATE = new Intl.DateTimeFormat('en-GB', {
  timeZone: DISPLAY_TIME_ZONE,
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

export { am, en, TEMPLATES };
export type { TemplateName };
export { smsTemplates, type TemplateSpec } from './catalogue';
