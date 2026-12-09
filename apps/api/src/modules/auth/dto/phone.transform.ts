import { Transform } from 'class-transformer';
import { Matches } from 'class-validator';
import { E164_ET, normalizeEthiopianPhone } from '@qedami/shared';
import { applyDecorators } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Accepts `09…`, `07…`, `9…`, `7…`, `2519…` and `+2519…`, normalises to E.164 before
 * validation, and rejects anything else with `VALIDATION_FAILED`. Every phone that
 * reaches a service is already `+251[79]XXXXXXXX`.
 */
export function PhoneField(): PropertyDecorator {
  return applyDecorators(
    ApiProperty({ example: '0911234567', description: 'Ethiopian mobile number' }),
    Transform(({ value }) =>
      typeof value === 'string' ? (normalizeEthiopianPhone(value) ?? value) : value,
    ),
    Matches(E164_ET, { message: 'phone must be an Ethiopian mobile number' }),
  );
}
