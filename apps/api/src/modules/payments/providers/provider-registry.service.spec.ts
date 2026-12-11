import { ApiError } from '../../../common/errors/api-error';
import { AppConfigService } from '../../../config';
import type { Env } from '../../../config/env.schema';
import { ChapaProvider } from './chapa.provider';
import { MockProvider } from './mock.provider';
import { ProviderRegistry, providerFromSlug, slugFor } from './provider-registry.service';

function registry(enabled: Env['PAYMENT_PROVIDERS']): ProviderRegistry {
  const config = new AppConfigService({
    PAYMENT_PROVIDERS: enabled,
    API_URL: 'http://localhost:4001',
    CHAPA_SECRET_KEY: 'key',
    CHAPA_WEBHOOK_SECRET: 'secret',
    CHAPA_BASE_URL: 'https://api.chapa.co/v1',
  } as Env);

  return new ProviderRegistry(config, new MockProvider(config), new ChapaProvider(config));
}

/** The error a call threw, so the test can look at its code rather than its message. */
function thrownBy(call: () => unknown): ApiError {
  try {
    call();
  } catch (error) {
    return error as ApiError;
  }
  throw new Error('Expected the call to throw');
}

describe('providerFromSlug', () => {
  it('reads the URL segment a provider is reached by', () => {
    expect(providerFromSlug('chapa')).toBe('CHAPA');
    expect(providerFromSlug('CHAPA')).toBe('CHAPA');
    expect(providerFromSlug('cbe-birr')).toBe('CBE_BIRR');
  });

  it('refuses anything that is not a provider', () => {
    expect(providerFromSlug('../admin')).toBeUndefined();
    expect(providerFromSlug('')).toBeUndefined();
  });

  it('round-trips with slugFor', () => {
    expect(providerFromSlug(slugFor('CBE_BIRR'))).toBe('CBE_BIRR');
  });
});

describe('ProviderRegistry', () => {
  it('enables only the providers the environment lists, in order', () => {
    expect(registry(['MOCK', 'CHAPA']).codes).toEqual(['MOCK', 'CHAPA']);
    expect(registry(['CHAPA']).codes).toEqual(['CHAPA']);
  });

  it('uses the first listed provider for a checkout that names none', () => {
    expect(registry(['CHAPA', 'MOCK']).default.code).toBe('CHAPA');
  });

  it('treats a provider that is switched off as a route that does not exist', () => {
    const only = registry(['MOCK']);

    expect(only.has('CHAPA')).toBe(false);
    expect(thrownBy(() => only.require('CHAPA'))).toMatchObject({ code: 'NOT_FOUND' });
    expect(thrownBy(() => only.requireBySlug('chapa'))).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('ignores a listed provider that has no implementation yet', () => {
    // Telebirr and CBE Birr are reached through Chapa until a direct provider exists.
    expect(registry(['MOCK', 'TELEBIRR']).codes).toEqual(['MOCK']);
  });

  it('only the mock wallet can refund today', () => {
    const both = registry(['MOCK', 'CHAPA']);

    expect(both.require('MOCK').refund).toBeDefined();
    expect(both.require('CHAPA').refund).toBeUndefined();
  });
});
