import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { StorageService } from './storage.service';
import { RateLimitService } from './rate-limit.service';

@Global()
@Module({
  providers: [PrismaService, StorageService, RateLimitService],
  exports: [PrismaService, StorageService, RateLimitService],
})
export class InfraModule {}
