import { Logger } from '@nestjs/common';
import { FixedClock } from '../../../common/clock';
import type { AppConfigService } from '../../../config';
import { ConsoleSmsProvider } from './console-sms.provider';

function providerWith(isDevelopment: boolean): {
  provider: ConsoleSmsProvider;
  lines: string[];
  restore: () => void;
} {
  const lines: string[] = [];
  const spy = jest
    .spyOn(Logger.prototype, 'log')
    .mockImplementation((message: unknown) => void lines.push(String(message)));

  const config = { isDevelopment, isProduction: false, isTest: !isDevelopment } as AppConfigService;
  const clock = new FixedClock(new Date('2026-12-09T08:00:00.000Z'));

  return {
    provider: new ConsoleSmsProvider(config, clock),
    lines,
    restore: () => spy.mockRestore(),
  };
}

describe('ConsoleSmsProvider', () => {
  const code = '481596';
  const text = `${code} is your Qedami Bid code. It expires in 5 minutes. Never share it.`;

  it('never writes an OTP code to the log outside development', async () => {
    const { provider, lines, restore } = providerWith(false);
    try {
      await provider.send('+251911234567', text);
    } finally {
      restore();
    }

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(code);
    expect(lines[0]).not.toContain(text);
    expect(lines[0]).toContain(`${text.length} characters`);
  });

  it('masks the phone number it does log', async () => {
    const { provider, lines, restore } = providerWith(false);
    try {
      await provider.send('+251911234567', text);
    } finally {
      restore();
    }

    expect(lines[0]).not.toContain('+251911234567');
    expect(lines[0]).toContain('+2519****4567');
  });

  it('prints the whole message in development, where a developer needs the code', async () => {
    const { provider, lines, restore } = providerWith(true);
    try {
      await provider.send('+251911234567', text);
    } finally {
      restore();
    }

    expect(lines[0]).toContain(code);
  });

  it('keeps the last message per phone for the dev helper', async () => {
    const { provider, restore } = providerWith(false);
    try {
      await provider.send('+251911234567', 'first');
      await provider.send('+251911234567', 'second');
      await provider.send('+251922222222', 'other');

      expect(provider.lastFor('+251911234567')).toEqual({
        phone: '+251911234567',
        text: 'second',
        sentAt: '2026-12-09T08:00:00.000Z',
      });
      expect(provider.lastFor('+251922222222')?.text).toBe('other');
      expect(provider.lastFor('+251933333333')).toBeNull();

      provider.clear();
      expect(provider.lastFor('+251911234567')).toBeNull();
    } finally {
      restore();
    }
  });
});
