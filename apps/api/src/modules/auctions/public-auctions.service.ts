import { Injectable } from '@nestjs/common';
import type { Auction, Prisma } from '@prisma/client';
import { ENDED_AUCTION_STATUSES } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { Clock } from '../../common/clock';
import { buildPage, pageSize, type Page } from '../../common/pagination';
import { PrismaService } from '../../infra/prisma.service';
import { StorageService } from '../../infra/storage.service';
import { toDetail, toListItem, type AuctionDetail, type AuctionListItem } from './auction.view';
import { AuctionTab, type ListAuctionsQuery } from './dto';

/** How long a list answer may be reused. Also the `max-age` the response carries. */
export const LIST_CACHE_SECONDS = 10;

interface CacheEntry {
  expiresAtMs: number;
  page: Page<AuctionListItem>;
}

/**
 * The public read side. Lists are polled hard by the home page, so each answer is kept
 * in process memory for ten seconds and sent with a matching `max-age`. Ten seconds of
 * staleness is invisible next to an auction that runs for days, and on shared hosting
 * it is the difference between one query and hundreds.
 *
 * The cache is per process: Passenger may run several, and each keeps its own. That is
 * fine for a read cache — the worst case is one process answering from a copy up to ten
 * seconds older than another's.
 */
@Injectable()
export class PublicAuctionsService {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly clock: Clock,
  ) {}

  async list(query: ListAuctionsQuery): Promise<Page<AuctionListItem>> {
    const tab = query.tab ?? AuctionTab.live;
    const featured = query.featured === 'true';
    const limit = pageSize(query.limit);
    const key = `${tab}|${featured}|${query.cursor ?? ''}|${limit}`;

    const cached = this.cache.get(key);
    if (cached && cached.expiresAtMs > this.clock.nowMs()) return cached.page;

    const page = await this.query(tab, featured, limit, query.cursor);
    this.cache.set(key, { expiresAtMs: this.clock.nowMs() + LIST_CACHE_SECONDS * 1000, page });
    this.evictExpired();

    return page;
  }

  /** By slug, for the detail page. Drafts do not exist as far as the public is concerned. */
  async findBySlug(slug: string): Promise<AuctionDetail> {
    const auction = await this.prisma.auction.findUnique({ where: { slug } });
    if (!auction || auction.status === 'DRAFT') throw ApiError.notFound('Auction');

    const counts = await this.participantCounts([auction.id]);
    return toDetail(auction, {
      imageUrl: (storageKey) => this.storage.publicUrl(storageKey),
      participantCount: counts.get(auction.id) ?? 0,
      now: this.clock.now(),
    });
  }

  /** Tests and admin tooling change data behind the cache's back. */
  clearCache(): void {
    this.cache.clear();
  }

  // --- internals ------------------------------------------------------------

  private async query(
    tab: string,
    featured: boolean,
    limit: number,
    cursor?: string,
  ): Promise<Page<AuctionListItem>> {
    const { where, orderBy } = this.shelf(tab);

    const rows = await this.prisma.auction.findMany({
      where: { ...where, ...(featured ? { featured: true } : {}) },
      orderBy,
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    const page = buildPage(rows, limit);
    const counts = await this.participantCounts(page.data.map((row) => row.id));
    const now = this.clock.now();

    return {
      data: page.data.map((auction: Auction) =>
        toListItem(auction, {
          imageUrl: (storageKey) => this.storage.publicUrl(storageKey),
          participantCount: counts.get(auction.id) ?? 0,
          now,
        }),
      ),
      meta: page.meta,
    };
  }

  /**
   * The three tabs. `id` is the tiebreaker in every order, because cursor pagination
   * needs a total order or a page can repeat or skip a row.
   */
  private shelf(tab: string): {
    where: Prisma.AuctionWhereInput;
    orderBy: Prisma.AuctionOrderByWithRelationInput[];
  } {
    if (tab === AuctionTab.upcoming) {
      return {
        where: { status: 'SCHEDULED' },
        orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      };
    }
    if (tab === AuctionTab.ended) {
      return {
        where: { status: { in: ENDED_AUCTION_STATUSES as Auction['status'][] } },
        orderBy: [{ closesAt: 'desc' }, { id: 'desc' }],
      };
    }
    return {
      where: { status: 'OPEN' },
      orderBy: [{ closesAt: 'asc' }, { id: 'asc' }],
    };
  }

  /** From the counters B8 maintains; an auction with no bids yet has no row. */
  private async participantCounts(auctionIds: string[]): Promise<Map<string, number>> {
    if (auctionIds.length === 0) return new Map();

    const stats = await this.prisma.auctionStats.findMany({
      where: { auctionId: { in: auctionIds } },
      select: { auctionId: true, participantCount: true },
    });

    return new Map(stats.map((row) => [row.auctionId, row.participantCount]));
  }

  private evictExpired(): void {
    const now = this.clock.nowMs();
    for (const [key, entry] of this.cache) {
      if (entry.expiresAtMs <= now) this.cache.delete(key);
    }
  }
}
