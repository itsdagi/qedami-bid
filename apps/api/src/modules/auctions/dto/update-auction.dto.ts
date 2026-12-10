import { PartialType } from '@nestjs/swagger';
import { CreateAuctionDto } from './create-auction.dto';

/**
 * Every field optional. Which ones may actually change depends on the auction's
 * status: `AuctionsService` decides that, not the DTO, because the rule is about the
 * auction and not about the shape of the request.
 */
export class UpdateAuctionDto extends PartialType(CreateAuctionDto) {}
