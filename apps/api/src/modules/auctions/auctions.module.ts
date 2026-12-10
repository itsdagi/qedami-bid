import { Module } from '@nestjs/common';
import { AdminAuctionsController, AdminUploadsController } from './admin-auctions.controller';
import { AuctionsController } from './auctions.controller';
import { AuctionsService } from './auctions.service';
import { PublicAuctionsService } from './public-auctions.service';
import { AuctionLifecycleService } from './auction-lifecycle.service';
import { AuctionJobs } from './auctions.jobs';

/**
 * Auctions: the admin CRUD, the timed state machine and the public shop.
 * `AuctionJobs` registers the lifecycle handlers and the sweeper with the global
 * `JobsModule` as this module starts.
 */
@Module({
  controllers: [AuctionsController, AdminAuctionsController, AdminUploadsController],
  providers: [AuctionsService, PublicAuctionsService, AuctionLifecycleService, AuctionJobs],
  exports: [AuctionsService, PublicAuctionsService, AuctionLifecycleService],
})
export class AuctionsModule {}
