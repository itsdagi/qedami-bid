import { Language, NotificationChannel } from '@qedami/shared';
import { am } from './am';
import { en } from './en';
import { smsTemplates, TEMPLATES, type TemplateName } from './catalogue';
import { renderForChannel, renderTemplate, shortenTitle, SMS_TITLE_MAX } from './index';

/** One UCS-2 SMS part. Ge'ez script is never packed into the 160-character GSM-7 set. */
const ONE_SMS_PART = 70;

/** Representative data for every template, with a title longer than an SMS can carry. */
const SAMPLES: { [N in TemplateName]: Parameters<(typeof en)[N]>[0] } = {
  OTP: { code: '483920', minutes: 5 },
  ALREADY_REGISTERED: undefined,
  SELF_EXCLUSION_STARTED: { until: '11 December 2026' },
  PHONE_CHANGED: { newPhone: '+251934300007' },
  PASSWORD_CHANGED: undefined,
  BIDS_CONFIRMED: {
    title: 'Samsung Galaxy A55 5G Dual SIM',
    titleAm: 'ሳምሱንግ ጋላክሲ A55 5G ድርብ ሲም',
    amounts: [137, 1_250, 9_999],
  },
  BIDS_LATE_REFUND: longTitle(),
  PAYMENT_FAILED: longTitle(),
  AUCTION_CLOSING_SOON: longTitle(),
  RESULTS_OUT: longTitle(),
  YOU_WON: { ...longTitle(), amountSantim: 13_700, hours: 48 },
  WINNER_REMINDER: { ...longTitle(), hours: 2 },
  ORDER_FORFEITED: longTitle(),
  ORDER_SHIPPED: longTitle(),
  REFUND_COMPLETED: { amountSantim: 30_000 },
};

function longTitle() {
  return {
    title: 'Samsung Galaxy A55 5G Dual SIM',
    titleAm: 'ሳምሱንግ ጋላክሲ A55 5G ድርብ ሲም',
  };
}

function render(language: Language, name: TemplateName, channel: NotificationChannel): string {
  return renderForChannel(language, name, SAMPLES[name], channel);
}

describe('the template catalogue', () => {
  it('has the same templates in both languages, and a spec for each', () => {
    const english = Object.keys(en).sort();

    expect(Object.keys(am).sort()).toEqual(english);
    expect(Object.keys(TEMPLATES).sort()).toEqual(english);
  });

  it('renders every template in both languages without throwing', () => {
    for (const name of Object.keys(TEMPLATES) as TemplateName[]) {
      for (const language of [Language.am, Language.en]) {
        for (const channel of TEMPLATES[name].channels) {
          expect(render(language, name, channel).length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('keeps every Amharic SMS inside one part', () => {
    // Reported as a map, so a failure names the template and the overshoot.
    const tooLong = Object.fromEntries(
      smsTemplates()
        .map((name) => [name, render(Language.am, name, NotificationChannel.SMS).length])
        .filter(([, length]) => (length as number) > ONE_SMS_PART),
    );

    expect(tooLong).toEqual({});
  });

  it('falls back to Amharic for a user whose language we do not know', () => {
    const data = SAMPLES.RESULTS_OUT;

    expect(renderTemplate(null, 'RESULTS_OUT', data)).toBe(
      renderTemplate(Language.am, 'RESULTS_OUT', data),
    );
    expect(renderTemplate('fr', 'RESULTS_OUT', data)).toBe(
      renderTemplate(Language.am, 'RESULTS_OUT', data),
    );
  });

  it('shortens the title for SMS and leaves the in-app copy whole', () => {
    const sms = render(Language.en, 'ORDER_SHIPPED', NotificationChannel.SMS);
    const inApp = render(Language.en, 'ORDER_SHIPPED', NotificationChannel.IN_APP);

    expect(sms).toContain('Samsung Galaxy A5…');
    expect(inApp).toContain('Samsung Galaxy A55 5G Dual SIM');
  });

  it('shortens both titles, or neither', () => {
    const short = { title: 'Radio', titleAm: 'ራዲዮ' };
    expect(shortenTitle(short)).toBe(short);

    const shortened = shortenTitle(SAMPLES.ORDER_SHIPPED);
    expect(shortened.title.length).toBe(SMS_TITLE_MAX);
    expect(shortened.titleAm?.length).toBe(SMS_TITLE_MAX);
  });

  it('leaves data that has no title alone', () => {
    const data = { amountSantim: 500 };
    expect(shortenTitle(data)).toBe(data);
    expect(shortenTitle(undefined)).toBeUndefined();
  });

  it('marks the messages that ignore quiet hours', () => {
    // The specification's rule: OTPs and winner messages always go out.
    expect(TEMPLATES.OTP.urgent).toBe(true);
    expect(TEMPLATES.YOU_WON.urgent).toBe(true);
    expect(TEMPLATES.WINNER_REMINDER.urgent).toBe(true);

    expect(TEMPLATES.RESULTS_OUT.urgent).toBeUndefined();
    expect(TEMPLATES.BIDS_LATE_REFUND.urgent).toBeUndefined();
  });

  it('keeps the OTP out of the queue', () => {
    // A queued OTP would mean the code sitting in `Notification.data`.
    expect(TEMPLATES.OTP.immediate).toBe(true);
    expect(TEMPLATES.PHONE_CHANGED.immediate).toBe(true);
  });

  it('marks only the message that invites more bidding', () => {
    const inviting = (Object.keys(TEMPLATES) as TemplateName[]).filter(
      (name) => TEMPLATES[name].invitesBidding,
    );

    expect(inviting).toEqual(['AUCTION_CLOSING_SOON']);
  });

  it('lists the amounts a payment confirmed', () => {
    const text = render(Language.en, 'BIDS_CONFIRMED', NotificationChannel.IN_APP);

    expect(text).toContain('1.37, 12.50, 99.99');
    expect(text).toContain('bids');
  });

  it('uses the Amharic item name for an Amharic reader', () => {
    const text = render(Language.am, 'RESULTS_OUT', NotificationChannel.IN_APP);

    expect(text).toContain('ሳምሱንግ ጋላክሲ A55 5G ድርብ ሲም');
  });
});
