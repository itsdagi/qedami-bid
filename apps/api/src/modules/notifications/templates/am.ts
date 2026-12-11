import { formatEtb } from '@qedami/shared';
import type { TitleData, WonData } from './en';

/** The item's Amharic name when the auction has one, else whatever name it has. */
const name = (data: TitleData): string => data.titleAm ?? data.title;

/**
 * Amharic SMS and in-app copy, and the default: a user whose language we do not know
 * gets Amharic.
 *
 * Ge'ez script is sent as UCS-2, which fits 70 characters in one SMS part rather than
 * 160, so every template that goes out by SMS is written to fit one part with a
 * shortened title. `templates/catalogue.spec.ts` measures them.
 */
export const am = {
  OTP: ({ code, minutes }: { code: string; minutes: number }) =>
    `${code} የቀዳሚ ቢድ ኮድዎ ነው። በ${minutes} ደቂቃ ያልፋል። ለማንም አይስጡ።`,

  ALREADY_REGISTERED: () => 'በቀዳሚ ቢድ አካውንት አለዎት። እባክዎ ይግቡ ወይም የይለፍ ቃል ያድሱ።',

  SELF_EXCLUSION_STARTED: ({ until }: { until: string | null }) =>
    until === null
      ? 'የቀዳሚ ቢድ አካውንትዎ ከጨረታ ተዘግቷል። ማንሳት የሚችለው ድጋፍ ብቻ ነው።'
      : `የቀዳሚ ቢድ አካውንትዎ እስከ ${until} ተዘግቷል። ሊቀነስ አይችልም።`,

  PHONE_CHANGED: ({ newPhone }: { newPhone: string }) =>
    `የቀዳሚ ቢድ አካውንትዎ ስልክ ${newPhone} ሆኗል። እርስዎ ካልሆኑ ድጋፍ ያግኙ።`,

  PASSWORD_CHANGED: () => 'የቀዳሚ ቢድ የይለፍ ቃልዎ ተቀይሯል። እርስዎ ካልሆኑ ድጋፍ ያግኙ።',

  BIDS_CONFIRMED: (data: TitleData & { amounts: number[] }) =>
    `ክፍያዎ ተቀብለናል። በ${name(data)} ላይ ያሉ ጨረታዎችዎ፦ ` +
    `${data.amounts.map((amount) => formatEtb(amount)).join(', ')} ብር። መልካም ዕድል!`,

  BIDS_LATE_REFUND: (data: TitleData) =>
    `የ${name(data)} ክፍያ ከመዘጋት በኋላ ደርሷል። ክፍያው ይመለስልዎታል።`,

  PAYMENT_FAILED: (data: TitleData) =>
    `የ${name(data)} ክፍያ አልተሳካም። ጨረታ አልተመዘገበም። ምንም አልተከፈለም።`,

  AUCTION_CLOSING_SOON: (data: TitleData) =>
    `የ${name(data)} ጨረታ በአንድ ሰዓት ውስጥ ይዘጋል።`,

  RESULTS_OUT: (data: TitleData) =>
    `የ${name(data)} ውጤት ወጥቷል። ጨረታዎችዎን ለማየት ቀዳሚ ቢድን ይክፈቱ።`,

  YOU_WON: (data: WonData) =>
    `${name(data)}ን በ${formatEtb(data.amountSantim)} ብር አሸንፈዋል! በ${data.hours} ሰዓት ይክፈሉ።`,

  WINNER_REMINDER: (data: TitleData & { hours: number }) =>
    `ለ${name(data)} ለመክፈል ${data.hours} ሰዓት ቀርቷል። ካልከፈሉ ለሌላ ያልፋል።`,

  ORDER_FORFEITED: (data: TitleData) =>
    `የ${name(data)} ክፍያ ጊዜ አልቋል። ሽልማቱ ለሌላ ተላልፏል።`,

  ORDER_SHIPPED: (data: TitleData) =>
    `${name(data)} ወደ እርስዎ በመንገድ ላይ ነው። ስለ ርክክብ እናገኝዎታለን።`,

  REFUND_COMPLETED: ({ amountSantim }: { amountSantim: number }) =>
    `የ${formatEtb(amountSantim)} ብር ተመላሽ ክፍያዎ ተልኳል።`,
};
