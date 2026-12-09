import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { AppConfigService } from '../config';

/**
 * One PrismaClient for the process, built on the `pg` driver adapter so no native
 * query engine binary is needed — shared hosts often cannot run one. The pool is
 * deliberately small because cPanel Postgres allows few connections and Passenger
 * may run several copies of the app.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor(config: AppConfigService) {
    const adapter = new PrismaPg({
      connectionString: config.get('DATABASE_URL'),
      max: config.get('DATABASE_POOL_MAX'),
      // Shared hosting drops idle connections; fail fast rather than hang a request.
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 30_000,
    });

    super({
      adapter,
      // Tests assert on rejected queries on purpose; their errors are not news.
      log: config.isTest ? [] : ['warn', 'error'],
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    this.logger.log('Database connected');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /** Cheap liveness probe used by `GET /health`. */
  async ping(): Promise<boolean> {
    try {
      await this.$queryRaw`SELECT 1`;
      return true;
    } catch (error) {
      this.logger.error({ err: error }, 'Database ping failed');
      return false;
    }
  }

  /**
   * Delete every row, respecting foreign keys. Tests only — it refuses to run
   * against anything but a database whose name ends in `_test`.
   */
  async truncateAllTables(): Promise<void> {
    const url = process.env.DATABASE_URL ?? '';
    if (!/_test(\?|$)/.test(url)) {
      throw new Error('truncateAllTables refuses to run outside a *_test database');
    }

    const tables = await this.$queryRaw<{ tablename: string }[]>`
      SELECT tablename::text AS tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
    `;
    if (tables.length === 0) return;

    const list = tables.map((t) => `"public"."${t.tablename}"`).join(', ');
    // The AuditLog trigger blocks DELETE but not TRUNCATE.
    await this.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  }
}
