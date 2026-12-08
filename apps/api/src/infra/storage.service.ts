import { Injectable, Logger } from '@nestjs/common';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PutObjectCommand, S3Client, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { AppConfigService } from '../config';
import { ApiError } from '../common/errors/api-error';
import { ErrorCode } from '@qedami/shared';

export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface PresignedUpload {
  /** Where the browser PUTs the bytes. Empty for the local driver, which uploads through the API. */
  uploadUrl: string;
  /** Storage key to save on the auction. */
  key: string;
  /** Public URL the key will be served from. */
  publicUrl: string;
  expiresInSeconds: number;
  /** `PUT` for r2, `POST` to our own endpoint for local. */
  method: 'PUT' | 'POST';
}

/**
 * Auction images. Two drivers: `r2` (S3-compatible object storage, browser uploads
 * straight to it with a presigned URL) and `local` (a folder on the cPanel disk,
 * uploaded through the API). Everything else in the codebase only deals in keys.
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly s3?: S3Client;

  constructor(private readonly config: AppConfigService) {
    if (this.driver === 'r2') {
      this.s3 = new S3Client({
        region: 'auto',
        endpoint: this.config.get('S3_ENDPOINT'),
        credentials: {
          accessKeyId: this.config.get('S3_ACCESS_KEY') as string,
          secretAccessKey: this.config.get('S3_SECRET_KEY') as string,
        },
      });
    }
  }

  get driver(): 'local' | 'r2' {
    return this.config.get('STORAGE_DRIVER');
  }

  /** Validate an intended upload and build a storage key for it. */
  buildKey(contentType: string, size: number, prefix = 'auctions'): string {
    if (!ALLOWED_IMAGE_TYPES.includes(contentType as (typeof ALLOWED_IMAGE_TYPES)[number])) {
      throw new ApiError(
        ErrorCode.VALIDATION_FAILED,
        'Only JPEG, PNG and WebP images are allowed',
        {
          contentType,
          allowed: ALLOWED_IMAGE_TYPES,
        },
      );
    }
    if (!Number.isInteger(size) || size <= 0 || size > MAX_IMAGE_BYTES) {
      throw new ApiError(ErrorCode.VALIDATION_FAILED, 'Images must be 5 MB or smaller', {
        size,
        maxBytes: MAX_IMAGE_BYTES,
      });
    }

    const extension = contentType === 'image/jpeg' ? 'jpg' : contentType.split('/')[1];
    const now = new Date();
    const yyyymm = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    return `${prefix}/${yyyymm}/${randomUUID()}.${extension}`;
  }

  async presignUpload(contentType: string, size: number): Promise<PresignedUpload> {
    const key = this.buildKey(contentType, size);
    const expiresInSeconds = 15 * 60;

    if (this.driver === 'r2' && this.s3) {
      const uploadUrl = await getSignedUrl(
        this.s3,
        new PutObjectCommand({
          Bucket: this.config.get('S3_BUCKET'),
          Key: key,
          ContentType: contentType,
          ContentLength: size,
        }),
        { expiresIn: expiresInSeconds },
      );
      return { uploadUrl, key, publicUrl: this.publicUrl(key), expiresInSeconds, method: 'PUT' };
    }

    // Local driver: the browser posts the file to our own upload endpoint.
    return {
      uploadUrl: `${this.config.get('API_URL')}/api/v1/admin/uploads`,
      key,
      publicUrl: this.publicUrl(key),
      expiresInSeconds,
      method: 'POST',
    };
  }

  async put(key: string, body: Buffer, contentType: string): Promise<string> {
    if (this.driver === 'r2' && this.s3) {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.config.get('S3_BUCKET'),
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
    } else {
      const path = this.localPath(key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
    }
    return this.publicUrl(key);
  }

  async delete(key: string): Promise<void> {
    try {
      if (this.driver === 'r2' && this.s3) {
        await this.s3.send(
          new DeleteObjectCommand({ Bucket: this.config.get('S3_BUCKET'), Key: key }),
        );
      } else {
        await unlink(this.localPath(key));
      }
    } catch (error) {
      this.logger.warn({ key, err: error }, 'Could not delete stored object');
    }
  }

  publicUrl(key: string): string {
    const base =
      this.driver === 'r2'
        ? (this.config.get('S3_PUBLIC_URL') as string)
        : this.config.get('UPLOAD_PUBLIC_URL');
    return `${base.replace(/\/+$/, '')}/${key.replace(/^\/+/, '')}`;
  }

  /** Absolute path for the local driver, guarded against `../` escapes. */
  localPath(key: string): string {
    const root = resolve(this.config.get('UPLOAD_DIR'));
    const path = resolve(join(root, normalize(key)));
    if (path !== root && !path.startsWith(root + sep)) {
      throw new ApiError(ErrorCode.VALIDATION_FAILED, 'Invalid storage key', { key });
    }
    return path;
  }
}
