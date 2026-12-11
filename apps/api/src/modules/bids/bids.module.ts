import { Module } from '@nestjs/common';
import { AuctionsModule } from '../auctions/auctions.module';
import { PaymentsModule } from '../payments/payments.module';
import { ResultsModule } from '../results/results.module';
import { UsersModule } from '../users/users.module';
import { BidsController, MeBidsController } from './bids.controller';
import { BidsService } from './bids.service';

/**
 * Bid placement. The eight checks live in `BidsService`; the money is `PaymentsModule`'s
 * and the "may this account bid" answer is `UsersModule`'s, so neither rule can drift
 * into a second copy here.
 */
@Module({
  imports: [PaymentsModule, UsersModule, AuctionsModule, ResultsModule],
  controllers: [BidsController, MeBidsController],
  providers: [BidsService],
  exports: [BidsService],
})
export class BidsModule {}
