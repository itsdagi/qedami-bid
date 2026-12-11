import { Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Provider, formatEtb, maskPhone, parseEtb } from '@qedami/shared';
import { AppConfigService } from '../../../config';
import {
  PaymentProvider,
  PaymentProviderError,
  WebhookSignatureError,
  type CheckoutInput,
  type CheckoutResult,
  type VerifyResult,
} from './payment-provider';

/** Chapa sends the signature in one of these; older integrations use `x-chapa-signature`. */
export const CHAPA_SIGNATURE_HEADERS = ['chapa-signature', 'x-chapa-signature'] as const;

/** How long we wait on Chapa before giving up and letting the caller retry. */
export const CHAPA_TIMEOUT_MS = 15_000;

interface ChapaInitialiseResponse {
  status?: string;
  message?: string;
  data?: { checkout_url?: string; tx_ref?: string };
}

interface ChapaVerifyResponse {
  status?: string;
  message?: string;
  data?: {
    status?: string;
    amount?: number | string;
    currency?: string;
    reference?: string;
    tx_ref?: string;
    created_at?: string;
    updated_at?: string;
    phone_number?: string;
    method?: string;
  } | null;
}

/**
 * Chapa's hosted checkout plus its verify API. Telebirr and CBE Birr are reached
 * through it, which is why there is no direct provider for either yet.
 *
 * Chapa has no public refund API, so `refund` is deliberately absent: a cancelled
 * auction's payments stay `REFUND_PENDING` for the admin refunds queue (B12).
 */
@Injectable()
export class ChapaProvider extends PaymentProvider {
  readonly code = Provider.CHAPA;

  private readonly logger = new Logger(ChapaProvider.name);

  constructor(private readonly config: AppConfigService) {
    super();
  }

  async createCheckout(input: CheckoutInput): Promise<CheckoutResult> {
    const [firstName, ...rest] = input.fullName.trim().split(/\s+/);

    const body = {
      amount: formatEtb(input.amountSantim),
      currency: 'ETB',
      phone_number: input.phone,
      first_name: firstName || 'Qedami',
      last_name: rest.join(' ') || 'Bidder',
      tx_ref: input.txRef,
      callback_url: input.callbackUrl,
      return_url: input.returnUrl,
      customization: { title: 'Qedami Bid', description: input.description },
      ...(input.method ? { payment_method: input.method } : {}),
    };

    const response = await this.call<ChapaInitialiseResponse>(
      'POST',
      'transaction/initialize',
      body,
    );
    const checkoutUrl = response.data?.checkout_url;

    if (!checkoutUrl) {
      throw new PaymentProviderError(
        `Chapa did not return a checkout URL: ${response.message ?? 'no message'}`,
        this.code,
      );
    }

    return { checkoutUrl, providerTxId: response.data?.tx_ref };
  }

  async verify(txRef: string): Promise<VerifyResult> {
    const response = await this.call<ChapaVerifyResponse>(
      'GET',
      `transaction/verify/${encodeURIComponent(txRef)}`,
    );
    const data = response.data ?? {};
    const status = mapStatus(data.status, response.status);

    const paidAtText = data.updated_at ?? data.created_at;
    const paidAt = paidAtText ? new Date(paidAtText) : undefined;

    this.logger.log(
      `Chapa verify ${txRef}: ${status}${data.phone_number ? ` (${maskPhone(data.phone_number)})` : ''}`,
    );

    return {
      status,
      amountSantim: readAmount(data.amount),
      providerTxId: data.reference ?? undefined,
      paidAt: paidAt && !Number.isNaN(paidAt.getTime()) ? paidAt : undefined,
      payerPhone: data.phone_number ?? undefined,
    };
  }

  /**
   * HMAC-SHA256 over the exact bytes Chapa sent, keyed with `CHAPA_WEBHOOK_SECRET`.
   * Checked before the body is parsed, let alone believed.
   */
  extractWebhookTxRef(headers: Record<string, string>, rawBody: Buffer): string {
    const secret = this.config.get('CHAPA_WEBHOOK_SECRET');
    if (!secret) throw new WebhookSignatureError('No Chapa webhook secret is configured');

    const sent = CHAPA_SIGNATURE_HEADERS.map((name) => headers[name]).find(Boolean);
    if (!sent) throw new WebhookSignatureError('Callback carried no Chapa signature');

    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    if (!equalHex(sent.trim(), expected)) throw new WebhookSignatureError();

    const body = parseBody(rawBody);
    const txRef = body.tx_ref ?? body.trx_ref;
    if (!txRef) throw new WebhookSignatureError('Callback body has no tx_ref');
    return txRef;
  }

  // --- plumbing -------------------------------------------------------------

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const key = this.config.get('CHAPA_SECRET_KEY');
    if (!key) throw new PaymentProviderError('No Chapa secret key is configured', this.code);

    const url = `${this.config.get('CHAPA_BASE_URL').replace(/\/+$/, '')}/${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHAPA_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });

      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as T) : ({} as T);

      // 404 from verify means "no such transaction", which is an answer, not a fault.
      if (!response.ok && response.status !== 404) {
        throw new PaymentProviderError(
          `Chapa answered ${response.status} for ${method} ${path}`,
          this.code,
        );
      }

      return parsed;
    } catch (error) {
      if (error instanceof PaymentProviderError) throw error;
      throw new PaymentProviderError(
        `Chapa request failed: ${method} ${path}`,
        this.code,
        error,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

function mapStatus(dataStatus?: string, envelopeStatus?: string): VerifyResult['status'] {
  const status = (dataStatus ?? '').toLowerCase();
  if (status === 'success') return 'PAID';
  if (status === 'failed' || status === 'cancelled') return 'FAILED';
  if (status === 'pending') return 'PENDING';
  // No data and a failed envelope: Chapa has never heard of this reference.
  return (envelopeStatus ?? '').toLowerCase() === 'failed' ? 'FAILED' : 'PENDING';
}

/** Chapa reports ETB; money only ever lives in santim inside the API. */
function readAmount(amount?: number | string): number | undefined {
  if (amount === undefined || amount === null) return undefined;
  try {
    return parseEtb(typeof amount === 'number' ? amount.toFixed(2) : amount);
  } catch {
    return undefined;
  }
}

function parseBody(rawBody: Buffer): { tx_ref?: string; trx_ref?: string } {
  try {
    return JSON.parse(rawBody.toString('utf8') || '{}') as { tx_ref?: string; trx_ref?: string };
  } catch {
    throw new WebhookSignatureError('Callback body is not JSON');
  }
}

function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
