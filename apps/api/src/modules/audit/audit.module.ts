import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';

/** Global: every section that changes something staff would ask about writes here. */
@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
