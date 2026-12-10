import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { EligibilityService } from './eligibility.service';
import { AccountsAnonymiseJob } from './users.jobs';

/**
 * Profile, account status and the one eligibility check. `PasswordService`,
 * `OtpService` and `SessionsService` come from the global `AuthModule`.
 */
@Module({
  controllers: [UsersController],
  providers: [UsersService, EligibilityService, AccountsAnonymiseJob],
  exports: [UsersService, EligibilityService, AccountsAnonymiseJob],
})
export class UsersModule {}
