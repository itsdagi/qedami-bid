import type { Request } from 'express';
import { matchesIfNoneMatch, weakEtag } from './etag';

function request(ifNoneMatch?: string | string[]): Request {
  return { headers: ifNoneMatch === undefined ? {} : { 'if-none-match': ifNoneMatch } } as Request;
}

describe('weakEtag', () => {
  it('builds a weak tag from the parts that make an answer different', () => {
    expect(weakEtag(7, 'OPEN')).toBe('W/"7-OPEN"');
  });

  it('treats a missing part as empty rather than as "undefined"', () => {
    expect(weakEtag(1, undefined, null, false)).toBe('W/"1---false"');
  });
});

describe('matchesIfNoneMatch', () => {
  const etag = weakEtag(7, 'OPEN');

  it('matches the tag the client was given', () => {
    expect(matchesIfNoneMatch(request(etag), etag)).toBe(true);
  });

  it('does not match a different version', () => {
    expect(matchesIfNoneMatch(request(weakEtag(6, 'OPEN')), etag)).toBe(false);
  });

  it('matches one tag out of a list, as a browser sends them', () => {
    expect(matchesIfNoneMatch(request(`W/"1-OPEN", ${etag}`), etag)).toBe(true);
  });

  it('matches a strong tag against our weak one: the content is the same either way', () => {
    expect(matchesIfNoneMatch(request('"7-OPEN"'), etag)).toBe(true);
  });

  it('matches the wildcard', () => {
    expect(matchesIfNoneMatch(request('*'), etag)).toBe(true);
  });

  it('sends the full answer when the client has nothing', () => {
    expect(matchesIfNoneMatch(request(), etag)).toBe(false);
  });

  it('copes with a repeated header', () => {
    expect(matchesIfNoneMatch(request(['W/"1-OPEN"', etag]), etag)).toBe(true);
  });
});
