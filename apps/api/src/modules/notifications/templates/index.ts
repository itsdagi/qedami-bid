import { Language } from '@qedami/shared';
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

export { am, en };
