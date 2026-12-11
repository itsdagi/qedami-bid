import { HttpSmsProvider, SmsGatewayError } from './http-sms.provider';
import type { AppConfigService } from '../../../config';

type Env = Record<string, string | undefined>;

function providerWith(env: Env): HttpSmsProvider {
  const config = {
    get: (key: string) => env[key],
  } as unknown as AppConfigService;

  return new HttpSmsProvider(config);
}

const SETTINGS: Env = {
  SMS_API_KEY: 'secret-key',
  SMS_BASE_URL: 'https://sms.example.com/api/v1/',
  SMS_SEND_PATH: '/sms/send',
  SMS_SENDER_ID: 'QedamiBid',
};

describe('HttpSmsProvider', () => {
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('posts the message to the configured gateway', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });

    await providerWith(SETTINGS).send('+251911234567', 'Your bids are confirmed');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];

    // One slash between the base and the path, whatever the two carry.
    expect(url).toBe('https://sms.example.com/api/v1/sms/send');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-key');
    expect(JSON.parse(init.body as string)).toEqual({
      to: '+251911234567',
      message: 'Your bids are confirmed',
      sender: 'QedamiBid',
    });
  });

  it('throws when the gateway refuses, so the job can try again', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 502 });

    await expect(providerWith(SETTINGS).send('+251911234567', 'text')).rejects.toThrow(
      SmsGatewayError,
    );
  });

  it('throws when the gateway cannot be reached', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(providerWith(SETTINGS).send('+251911234567', 'text')).rejects.toThrow(
      /request failed/,
    );
  });

  it('says nothing about the recipient or the text in the error', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    // The text may carry an OTP, and a full number has no business in a log.
    let message = '';
    try {
      await providerWith(SETTINGS).send('+251911234567', '483920 is your code');
    } catch (thrown) {
      message = (thrown as Error).message;
    }

    expect(message).not.toContain('483920');
    expect(message).not.toContain('+251911234567');
    expect(message).toContain('+2519****4567');
  });

  it('refuses to try without a key', async () => {
    await expect(
      providerWith({ ...SETTINGS, SMS_API_KEY: undefined }).send('+251911234567', 'text'),
    ).rejects.toThrow(/No SMS API key/);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
