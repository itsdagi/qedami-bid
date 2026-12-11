import { amountDistribution, computeResult, type ConfirmedBid } from './compute-result';
import { bidSetHash, bidSetLines, bidsCsv } from './bid-set-hash';

/** `bid('a', 'kebede', 137)` reads like the table in the specification. */
function bid(id: string, userId: string, amountSantim: number): ConfirmedBid {
  return { id, userId, amountSantim };
}

describe('computeResult: the worked example', () => {
  // Six confirmed bids, from "Product summary and game rules".
  const bids = [
    bid('b1', 'abebe', 100),
    bid('b2', 'sara', 100),
    bid('b3', 'kebede', 137),
    bid('b4', 'hana', 210),
    bid('b5', 'dawit', 210),
    bid('b6', 'sara', 305),
  ];

  it('gives Kebede the win at 137', () => {
    const result = computeResult(bids);

    expect(result.winner).toEqual(bid('b3', 'kebede', 137));
    expect(result.uniqueAmountCount).toBe(2);
    expect(result.totalConfirmedBids).toBe(6);
    expect(result.totalParticipants).toBe(5);
  });

  it('puts Sara’s 305 second: unique, but not the lowest unique', () => {
    expect(computeResult(bids).ranked.map((row) => row.amountSantim)).toEqual([137, 305]);
  });

  it('gives Sara the win at 305 if Kebede had not bid', () => {
    const withoutKebede = bids.filter((row) => row.userId !== 'kebede');

    expect(computeResult(withoutKebede).winner).toEqual(bid('b6', 'sara', 305));
  });

  it('does not care what order the bids arrive in', () => {
    const shuffled = [bids[5], bids[2], bids[0], bids[4], bids[1], bids[3]];

    expect(computeResult(shuffled)).toEqual(computeResult(bids));
  });
});

describe('computeResult: the edge cases', () => {
  it('no confirmed bids: no winner', () => {
    expect(computeResult([])).toEqual({
      winner: null,
      ranked: [],
      uniqueAmountCount: 0,
      totalConfirmedBids: 0,
      totalParticipants: 0,
    });
  });

  it('every amount has two or more bids: no winner', () => {
    const bids = [
      bid('b1', 'a', 100),
      bid('b2', 'b', 100),
      bid('b3', 'c', 200),
      bid('b4', 'd', 200),
    ];

    expect(computeResult(bids).winner).toBeNull();
    expect(computeResult(bids).uniqueAmountCount).toBe(0);
  });

  it('exactly one confirmed bid: that bid wins', () => {
    expect(computeResult([bid('b1', 'a', 9_999)]).winner).toEqual(bid('b1', 'a', 9_999));
  });

  it('one bidder holding several unique amounts: only their lowest wins', () => {
    const bids = [bid('b1', 'a', 137), bid('b2', 'a', 250), bid('b3', 'b', 300)];
    const result = computeResult(bids);

    expect(result.winner?.amountSantim).toBe(137);
    // The others are still unique, and still count as amounts nobody else can have.
    expect(result.uniqueAmountCount).toBe(3);
  });

  it('the lowest unique amount belongs to a suspended bidder: the next one wins', () => {
    const bids = [bid('b1', 'suspended', 137), bid('b2', 'ok', 250)];

    const result = computeResult(bids, new Set(['suspended']));
    expect(result.winner).toEqual(bid('b2', 'ok', 250));
    // The suspended bid still made 137 unavailable: uniqueness ignores eligibility.
    expect(result.uniqueAmountCount).toBe(2);
    expect(result.ranked.map((row) => row.amountSantim)).toEqual([250]);
  });

  it('a bidder’s own duplicate of another’s amount still kills it for everyone', () => {
    const bids = [bid('b1', 'suspended', 137), bid('b2', 'ok', 137), bid('b3', 'ok', 250)];

    // 137 was never unique, so skipping the suspended bidder changes nothing about it.
    expect(computeResult(bids, new Set(['suspended'])).winner?.amountSantim).toBe(250);
  });

  it('every unique amount belongs to an ineligible bidder: no winner', () => {
    const bids = [bid('b1', 'bad', 137), bid('b2', 'bad', 250)];

    const result = computeResult(bids, new Set(['bad']));
    expect(result.winner).toBeNull();
    expect(result.uniqueAmountCount).toBe(2);
  });

  it('ignores nothing it was given: late and expired bids never reach it', () => {
    // The caller passes only CONFIRMED bids, so a one-bid auction has one bid here.
    expect(computeResult([bid('b1', 'a', 137)]).totalConfirmedBids).toBe(1);
  });
});

describe('amountDistribution', () => {
  it('counts each amount, lowest first, with no identities', () => {
    const bids = [
      bid('b1', 'a', 210),
      bid('b2', 'b', 100),
      bid('b3', 'c', 100),
      bid('b4', 'd', 137),
    ];

    expect(amountDistribution(bids)).toEqual([
      { amountSantim: 100, count: 2 },
      { amountSantim: 137, count: 1 },
      { amountSantim: 210, count: 1 },
    ]);
  });
});

describe('bidSetHash', () => {
  const bids = [bid('b3', 'c', 300), bid('b1', 'a', 100), bid('b2', 'b', 200)];

  it('hashes the bids in bid-id order, whatever order they arrive in', () => {
    expect(bidSetLines(bids)).toEqual(['b1:100', 'b2:200', 'b3:300']);
    expect(bidSetHash(bids)).toBe(bidSetHash([...bids].reverse()));
  });

  it('changes when a bid is added, removed or altered', () => {
    const original = bidSetHash(bids);

    expect(bidSetHash([...bids, bid('b4', 'd', 400)])).not.toBe(original);
    expect(bidSetHash(bids.slice(1))).not.toBe(original);
    expect(bidSetHash([bid('b1', 'a', 101), bids[2], bids[1]])).not.toBe(original);
  });

  it('is a hex SHA-256 digest', () => {
    expect(bidSetHash(bids)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('matches what the published CSV says, row for row', () => {
    const csv = bidsCsv(bids).split('\n');

    expect(csv[0]).toBe('bidId,amountSantim');
    // Anyone can turn the CSV rows back into the hashed lines.
    const recomputed = bidSetHash(
      csv.slice(1).map((row) => {
        const [id, amountSantim] = row.split(',');
        return { id, amountSantim: Number(amountSantim) };
      }),
    );
    expect(recomputed).toBe(bidSetHash(bids));
  });
});

/**
 * A thousand random bid sets, each checked against a brute-force reading of the rule
 * written a completely different way. The generator is seeded, so a failure names a
 * seed that reproduces it exactly.
 *
 * `fast-check`, which the specification names, cannot be installed in this environment
 * (the package manager cannot reach the registry for a new dependency). The property,
 * the case count and the brute-force comparison are what that criterion is for, so they
 * are here; swapping the generator for `fc.property` later is a change to this block
 * alone.
 */
describe('computeResult: property test over 1,000 random bid sets', () => {
  /** Deterministic PRNG (mulberry32), so every run checks the same thousand sets. */
  function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
  }

  /** The rule again, written the slow obvious way: no maps, no sorting tricks. */
  function bruteForce(
    bids: ConfirmedBid[],
    ineligible: Set<string>,
  ): { amountSantim: number | null; uniqueAmountCount: number } {
    const amounts = [...new Set(bids.map((row) => row.amountSantim))].sort((a, b) => a - b);
    const unique = amounts.filter(
      (amount) => bids.filter((row) => row.amountSantim === amount).length === 1,
    );

    for (const amount of unique) {
      const owner = bids.find((row) => row.amountSantim === amount);
      if (owner && !ineligible.has(owner.userId)) {
        return { amountSantim: amount, uniqueAmountCount: unique.length };
      }
    }
    return { amountSantim: null, uniqueAmountCount: unique.length };
  }

  it('agrees with a brute-force reading of the rule every time', () => {
    for (let seed = 1; seed <= 1_000; seed += 1) {
      const next = random(seed);
      const userCount = 1 + Math.floor(next() * 6);
      const bidCount = Math.floor(next() * 25);
      // A narrow range of amounts, so duplicates and unique amounts both turn up often.
      const spread = 1 + Math.floor(next() * 12);

      const bids: ConfirmedBid[] = [];
      const taken = new Set<string>();
      for (let index = 0; index < bidCount; index += 1) {
        const userId = `u${Math.floor(next() * userCount)}`;
        const amountSantim = 100 + Math.floor(next() * spread);
        // A bidder can never hold the same amount twice: the database forbids it.
        const key = `${userId}:${amountSantim}`;
        if (taken.has(key)) continue;
        taken.add(key);
        bids.push(bid(`b${String(index).padStart(3, '0')}`, userId, amountSantim));
      }

      const ineligible = new Set(
        [...new Set(bids.map((row) => row.userId))].filter(() => next() < 0.2),
      );

      const result = computeResult(bids, ineligible);
      const expected = bruteForce(bids, ineligible);

      // `seed` is in the message so a failure is reproducible on its own.
      expect({ seed, amount: result.winner?.amountSantim ?? null }).toEqual({
        seed,
        amount: expected.amountSantim,
      });
      expect({ seed, unique: result.uniqueAmountCount }).toEqual({
        seed,
        unique: expected.uniqueAmountCount,
      });
      expect({ seed, total: result.totalConfirmedBids }).toEqual({ seed, total: bids.length });
    }
  });

  it('never picks an amount somebody else also bid, or an ineligible bidder’s', () => {
    for (let seed = 2_001; seed <= 2_500; seed += 1) {
      const next = random(seed);
      const bids: ConfirmedBid[] = [];
      const taken = new Set<string>();

      for (let index = 0; index < 20; index += 1) {
        const userId = `u${Math.floor(next() * 4)}`;
        const amountSantim = 100 + Math.floor(next() * 8);
        const key = `${userId}:${amountSantim}`;
        if (taken.has(key)) continue;
        taken.add(key);
        bids.push(bid(`b${index}`, userId, amountSantim));
      }

      const ineligible = new Set(bids.length > 0 ? [bids[0].userId] : []);
      const { winner } = computeResult(bids, ineligible);
      if (!winner) continue;

      const sharing = bids.filter((row) => row.amountSantim === winner.amountSantim);
      expect({ seed, sharing: sharing.length }).toEqual({ seed, sharing: 1 });
      expect({ seed, ineligible: ineligible.has(winner.userId) }).toEqual({
        seed,
        ineligible: false,
      });
      // And nothing lower was available to an eligible bidder.
      const lowerAvailable = bids.filter(
        (row) =>
          row.amountSantim < winner.amountSantim &&
          !ineligible.has(row.userId) &&
          bids.filter((other) => other.amountSantim === row.amountSantim).length === 1,
      );
      expect({ seed, lowerAvailable: lowerAvailable.length }).toEqual({ seed, lowerAvailable: 0 });
    }
  });
});
