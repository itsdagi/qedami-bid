import { Injectable, Logger } from '@nestjs/common';
import { Provider } from '@qedami/shared';
import { ApiError } from '../../../common/errors/api-error';
import { AppConfigService } from '../../../config';
import { ChapaProvider } from './chapa.provider';
import { MockProvider } from './mock.provider';
import type { PaymentProvider } from './payment-provider';

/** URL segment ↔ provider code, so `/payments/webhooks/chapa` reads naturally. */
export function providerFromSlug(slug: string): Provider | undefined {
  const code = slug.trim().toUpperCase().replace(/-/g, '_');
  return (Object.values(Provider) as string[]).includes(code) ? (code as Provider) : undefined;
}

export function slugFor(code: Provider): string {
  return code.toLowerCase().replace(/_/g, '-');
}

/**
 * The providers `PAYMENT_PROVIDERS` switches on, in the order they are listed. The
 * first is the default a checkout uses when the caller names none.
 *
 * Nothing is instantiated for a provider that is switched off, so a missing Chapa key
 * cannot break an install that only uses the mock wallet.
 */
@Injectable()
export class ProviderRegistry {
  private readonly logger = new Logger(ProviderRegistry.name);
  private readonly providers = new Map<Provider, PaymentProvider>();

  constructor(
    private readonly config: AppConfigService,
    mock: MockProvider,
    chapa: ChapaProvider,
  ) {
    const enabled = this.config.get('PAYMENT_PROVIDERS');
    const all: PaymentProvider[] = [mock, chapa];

    for (const code of enabled) {
      const provider = all.find((candidate) => candidate.code === code);
      if (provider) this.providers.set(provider.code, provider);
      // TELEBIRR and CBE_BIRR are reached through Chapa until a direct provider exists.
      else this.logger.warn(`PAYMENT_PROVIDERS lists ${code}, which has no provider yet`);
    }

    this.logger.log(`Payment providers enabled: ${[...this.providers.keys()].join(', ')}`);
  }

  get codes(): Provider[] {
    return [...this.providers.keys()];
  }

  /** The provider a new checkout uses when the request does not name one. */
  get default(): PaymentProvider {
    const first = this.providers.values().next().value;
    if (!first) throw new Error('No payment provider is enabled');
    return first;
  }

  has(code: Provider): boolean {
    return this.providers.has(code);
  }

  /** A provider that is switched off is a 404, not a 500: the route simply is not live. */
  require(code: Provider): PaymentProvider {
    const provider = this.providers.get(code);
    if (!provider) throw ApiError.notFound('Payment provider', { provider: code });
    return provider;
  }

  requireBySlug(slug: string): PaymentProvider {
    const code = providerFromSlug(slug);
    if (!code) throw ApiError.notFound('Payment provider', { provider: slug });
    return this.require(code);
  }
}
