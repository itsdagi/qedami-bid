import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

/** Cursor pagination query: `?cursor=<id>&limit=20`. */
export class CursorPageQuery {
  @ApiPropertyOptional({ description: 'Id of the last item on the previous page' })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_PAGE_SIZE, default: DEFAULT_PAGE_SIZE })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  limit?: number;
}

export interface PageMeta {
  nextCursor: string | null;
  count: number;
}

export interface Page<T> {
  data: T[];
  meta: PageMeta;
}

/**
 * Build a `{ data, meta }` page from one extra row fetched beyond the limit:
 * query with `take: limit + 1`, pass the rows here.
 */
export function buildPage<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return {
    data,
    meta: {
      nextCursor: hasMore ? (data[data.length - 1]?.id ?? null) : null,
      count: data.length,
    },
  };
}

export function pageSize(limit?: number): number {
  if (!limit || limit < 1) return DEFAULT_PAGE_SIZE;
  return Math.min(limit, MAX_PAGE_SIZE);
}
