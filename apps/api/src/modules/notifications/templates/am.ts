/** Amharic SMS and in-app copy. Ge'ez script SMS is sent as Unicode, so keep
 *  each message under 70 characters per part. B11 adds the rest of the catalogue. */
export const am = {
  OTP: ({ code, minutes }: { code: string; minutes: number }) =>
    `${code} የቀዳሚ ቢድ ኮድዎ ነው። በ${minutes} ደቂቃ ያልፋል። ለማንም አይስጡ።`,

  ALREADY_REGISTERED: () => 'በቀዳሚ ቢድ አካውንት አለዎት። እባክዎ ይግቡ ወይም የይለፍ ቃል ያድሱ።',
};
