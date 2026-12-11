import { Language } from '@qedami/shared';
import { DISPLAY_TIME_ZONE } from '../../../common/clock';
import { am } from './am';
import { en } from './en';

const CATALOGUE = { am, en } as const;

export type TemplateName = keyof typeof en;

/** Render a template in the reader's language, falling back to Amharic. */
export function renderTemplate<N extends TemplateName>(
  language: Language | string | null | undefined,
  name: N,
  data: Parameters<(typeof en)[N]>[0],
): string {
  const catalogue = language === Language.en ? CATALOGUE.en : CATALOGUE.am;
  const template = catalogue[name] as (input: unknown) => string;
  return template(data);
}

/**
 * The confirmation an excluded user is sent. The date is shown in Addis Ababa, because
 * that is the clock they live by, and never as a machine timestamp.
 */
export function exclusionMessage(language: Language | string | null, endsAt: Date | null): string {
  return renderTemplate(language, 'SELF_EXCLUDED', {
    until: endsAt === null ? null : ADDIS_DATE.format(endsAt),
  });
}

const ADDIS_DATE = new Intl.DateTimeFormat('en-GB', {
  timeZone: DISPLAY_TIME_ZONE,
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

export { am, en };
