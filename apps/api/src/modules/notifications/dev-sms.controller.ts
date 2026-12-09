import { Controller, Get, Header, Query } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { normalizeEthiopianPhone } from '@qedami/shared';
import { ApiError } from '../../common/errors/api-error';
import { ConsoleSmsProvider } from './sms/console-sms.provider';
import { Public } from '../auth/decorators/public.decorator';

/**
 * `GET /dev/last-sms?phone=` — the last message the console provider "sent",
 * so frontend end-to-end tests can read an OTP code. Registered only when
 * NODE_ENV is not production, so the route simply does not exist on the live site.
 */
@ApiExcludeController()
@Controller('dev')
export class DevSmsController {
  constructor(private readonly sms: ConsoleSmsProvider) {}

  @Public()
  @Get('last-sms')
  @Header('Cache-Control', 'no-store')
  lastSms(@Query('phone') phone?: string) {
    const normalised = normalizeEthiopianPhone(phone ?? '');
    if (!normalised) throw ApiError.validation('A valid Ethiopian phone number is required');

    const message = this.sms.lastFor(normalised);
    if (!message) throw ApiError.notFound('Message');

    return message;
  }
}
