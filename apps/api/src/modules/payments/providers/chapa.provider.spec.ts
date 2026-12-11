import { createHmac } from 'node:crypto';
import { AppConfigService } from '../../../config';
import type { Env } from '../../../config/env.schema';
import { ChapaProvider } from './chapa.provider';
import { WebhookSignatureError } from './payment-provider';

const SECRET = 'chapa-webhook-secret';

function provider(over: Partial<Env> = {}): ChapaProvider {
  const env = {
    CHAPA_SECRET_KEY: 'chapa-secret-key',
    CHAPA_WEBHOOK_SECRET: SECRET,
    CHAPA_BASE_URL: 'https://api.chapa.co/v1',
    ...over,
  } as Env;
  return new ChapaProvider(new AppConfigService(env));
}

function signed(body: unknown): { raw: Buffer; signature: string } {
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  return { raw, signature: createHmac('sha256', SECRET).update(raw).digest('hex') };
}

describe('ChapaProvider.extractWebhookTxRef', () => {
  it('returns the reference when the signature matches the bytes', () => {
    const { raw, signature } = signed({ event: 'charge.success', tx_ref: 'LUB-ABC' });

    expect(provider().extractWebhookTxRef({ 'chapa-signature': signature }, raw)).toBe('LUB-ABC');
  });

  it('also accepts the older x-chapa-signature header', () => {
    const { raw, signature } = signed({ tx_ref: 'LUB-ABC' });

    expect(provider().extractWebhookTxRef({ 'x-chapa-signature': signature }, raw)).toBe('LUB-ABC');
  });

  it('refuses a signature computed over different bytes', () => {
    const { signature } = signed({ tx_ref: 'LUB-ABC' });
    const tampered = Buffer.from(JSON.stringify({ tx_ref: 'LUB-SOMEONE-ELSE' }), 'utf8');

    expect(() => provider().extractWebhookTxRef({ 'chapa-signature': signature }, tampered)).toThrow(
      WebhookSignatureError,
    );
  });

  it('refuses a callback with no signature at all', () => {
    const { raw } = signed({ tx_ref: 'LUB-ABC' });

    expect(() => provider().extractWebhookTxRef({}, raw)).toThrow(WebhookSignatureError);
  });

  it('refuses a signature of the right shape but the wrong key', () => {
    const { raw } = signed({ tx_ref: 'LUB-ABC' });
    const wrong = createHmac('sha256', 'not-the-secret').update(raw).digest('hex');

    expect(() => provider().extractWebhookTxRef({ 'chapa-signature': wrong }, raw)).toThrow(
      WebhookSignatureError,
    );
  });

  it('refuses everything when no webhook secret is configured', () => {
    const { raw, signature } = signed({ tx_ref: 'LUB-ABC' });

    expect(() =>
      provider({ CHAPA_WEBHOOK_SECRET: undefined }).extractWebhookTxRef(
        { 'chapa-signature': signature },
        raw,
      ),
    ).toThrow(WebhookSignatureError);
  });

  it('refuses a correctly signed body that names no reference', () => {
    const { raw, signature } = signed({ event: 'charge.success' });

    expect(() => provider().extractWebhookTxRef({ 'chapa-signature': signature }, raw)).toThrow(
      WebhookSignatureError,
    );
  });
});

describe('ChapaProvider.verify', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function answer(body: unknown, status = 200): void {
    global.fetch = jest.fn().mockResolvedValue({
      ok: status < 400,
      status,
      text: async () => JSON.stringify(body),
    }) as unknown as typeof fetch;
  }

  it('reads a successful charge, converting ETB to santim', async () => {
    answer({
      status: 'success',
      data: {
        status: 'success',
        amount: '60.00',
        reference: 'chapa-ref-1',
        updated_at: '2026-12-11T09:00:00.000Z',
        phone_number: '+251911223344',
      },
    });

    await expect(provider().verify('LUB-ABC')).resolves.toEqual({
      status: 'PAID',
      amountSantim: 6_000,
      providerTxId: 'chapa-ref-1',
      paidAt: new Date('2026-12-11T09:00:00.000Z'),
      payerPhone: '+251911223344',
    });
  });

  it('reads a charge that is still waiting', async () => {
    answer({ status: 'success', data: { status: 'pending', amount: 60 } });

    await expect(provider().verify('LUB-ABC')).resolves.toMatchObject({ status: 'PENDING' });
  });

  it('reads a failed charge', async () => {
    answer({ status: 'success', data: { status: 'failed' } });

    await expect(provider().verify('LUB-ABC')).resolves.toMatchObject({ status: 'FAILED' });
  });

  it('treats a reference Chapa has never heard of as failed, not paid', async () => {
    answer({ status: 'failed', message: 'Transaction not found', data: null }, 404);

    await expect(provider().verify('LUB-ABC')).resolves.toEqual({
      status: 'FAILED',
      amountSantim: undefined,
      providerTxId: undefined,
      paidAt: undefined,
      payerPhone: undefined,
    });
  });

  it('reports no amount rather than a wrong one when the figure makes no sense', async () => {
    answer({ status: 'success', data: { status: 'success', amount: 'sixty birr' } });

    // No figure is safe: `applyVerifiedStatus` only compares one it was given.
    await expect(provider().verify('LUB-ABC')).resolves.toMatchObject({
      status: 'PAID',
      amountSantim: undefined,
    });
  });

  it('turns a Chapa outage into a provider error', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;

    await expect(provider().verify('LUB-ABC')).rejects.toMatchObject({
      name: 'PaymentProviderError',
      provider: 'CHAPA',
    });
  });
});

describe('ChapaProvider.createCheckout', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('sends the amount in ETB and returns the checkout URL', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          status: 'success',
          data: { checkout_url: 'https://checkout.chapa.co/abc', tx_ref: 'LUB-ABC' },
        }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      provider().createCheckout({
        txRef: 'LUB-ABC',
        amountSantim: 6_000,
        phone: '+251911223344',
        fullName: 'Abebe Bikila Kebede',
        description: 'Entry fee',
        returnUrl: 'https://api.example/return',
        callbackUrl: 'https://api.example/webhook',
        method: 'telebirr',
      }),
    ).resolves.toEqual({
      checkoutUrl: 'https://checkout.chapa.co/abc',
      providerTxId: 'LUB-ABC',
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.chapa.co/v1/transaction/initialize');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      amount: '60.00',
      currency: 'ETB',
      first_name: 'Abebe',
      last_name: 'Bikila Kebede',
      tx_ref: 'LUB-ABC',
      payment_method: 'telebirr',
    });
  });

  it('fails loudly when Chapa answers without a checkout URL', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: 'failed', message: 'Invalid amount' }),
    }) as unknown as typeof fetch;

    await expect(
      provider().createCheckout({
        txRef: 'LUB-ABC',
        amountSantim: 1,
        phone: '+251911223344',
        fullName: 'Abebe Bikila',
        description: 'Entry fee',
        returnUrl: 'https://api.example/return',
        callbackUrl: 'https://api.example/webhook',
      }),
    ).rejects.toMatchObject({ name: 'PaymentProviderError' });
  });
});
