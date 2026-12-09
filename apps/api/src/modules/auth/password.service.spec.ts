import { PasswordService } from './password.service';
import { ApiError } from '../../common/errors/api-error';

describe('PasswordService', () => {
  const service = new PasswordService();

  beforeAll(async () => {
    await service.onModuleInit();
  });

  async function reasonsFor(password: string): Promise<string[]> {
    try {
      await service.assertStrong(password);
      return [];
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const body = (error as ApiError).getResponse() as {
        error: { code: string; details: { reasons: string[] } };
      };
      expect(body.error.code).toBe('VALIDATION_FAILED');
      return body.error.details.reasons;
    }
  }

  it('accepts a password with a letter, a digit and eight characters', async () => {
    await expect(service.assertStrong('Qedami-Bid-7731')).resolves.toBeUndefined();
    await expect(service.assertStrong('tej9bunna')).resolves.toBeUndefined();
  });

  it('names every reason a password is weak', async () => {
    expect(await reasonsFor('short')).toEqual(
      expect.arrayContaining(['PASSWORD_TOO_SHORT', 'PASSWORD_NEEDS_DIGIT']),
    );
    expect(await reasonsFor('alphabetical')).toEqual(['PASSWORD_NEEDS_DIGIT']);
    expect(await reasonsFor('1234567890')).toEqual(['PASSWORD_NEEDS_LETTER']);
    expect(await reasonsFor('a'.repeat(201) + '1')).toEqual(['PASSWORD_TOO_LONG']);
  });

  it('accepts Amharic letters as letters', async () => {
    await expect(service.assertStrong('ቀዳሚነት1234')).resolves.toBeUndefined();
  });

  it('refuses a password from the common list', async () => {
    expect(await reasonsFor('password1')).toEqual(['PASSWORD_TOO_COMMON']);
    expect(await reasonsFor('iloveyou2')).toEqual(['PASSWORD_TOO_COMMON']);
  });

  it('matches the common list without regard to case', async () => {
    await expect(service.isCommon('PASSWORD1')).resolves.toBe(true);
    await expect(service.isCommon('Qedami-Bid-7731')).resolves.toBe(false);
  });

  it('hashes with Argon2id and verifies the result', async () => {
    const hash = await service.hash('Qedami-Bid-7731');

    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(hash).not.toContain('Qedami-Bid-7731');
    await expect(service.verify(hash, 'Qedami-Bid-7731')).resolves.toBe(true);
    await expect(service.verify(hash, 'Qedami-Bid-7732')).resolves.toBe(false);
  });

  it('salts every hash, so the same password hashes differently each time', async () => {
    const [first, second] = await Promise.all([
      service.hash('Qedami-Bid-7731'),
      service.hash('Qedami-Bid-7731'),
    ]);
    expect(first).not.toBe(second);
  });

  it('treats a malformed stored hash as a failure rather than crashing', async () => {
    await expect(service.verify('$placeholder$set-in-B2', 'anything')).resolves.toBe(false);
    await expect(service.verify('', 'anything')).resolves.toBe(false);
  });

  it('spends real work verifying against a dummy hash, so timing says nothing', async () => {
    await expect(service.verifyAgainstDummy('Qedami-Bid-7731')).resolves.toBe(false);
  });
});
