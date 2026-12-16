import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isSafeStorageKey,
  sanitizeFileName,
  buildS3ObjectUrl,
  uploadPrivateFile,
  createPresignedUpload,
  createSignedDownloadUrl,
  openLocalFileStream,
  deletePrivateFile,
} from '../src/services/storageService.js';

const tempDirs = [];

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {})));
});

describe('storageService (R2/S3 & local private disk)', () => {
  it('sanitizes filenames and rejects path traversal keys', () => {
    expect(sanitizeFileName('../../evil/my kit!.zip')).toBe('my-kit-.zip');
    expect(isSafeStorageKey('private/sellers/u1/kit.zip')).toBe(true);
    expect(isSafeStorageKey('../etc/passwd')).toBe(false);
    expect(isSafeStorageKey('/abs/path.zip')).toBe(false);
    expect(isSafeStorageKey('bad\\win\\path.zip')).toBe(false);
    expect(isSafeStorageKey('bad\0key.zip')).toBe(false);
  });

  it('builds R2/S3 path-style and virtual-hosted URLs', () => {
    expect(
      buildS3ObjectUrl('private/sellers/s1/kit.zip', {
        provider: 's3',
        endpoint: 'https://acc123.r2.cloudflarestorage.com',
        bucket: 'pixelmart-private',
        forcePathStyle: true,
      }),
    ).toBe('https://acc123.r2.cloudflarestorage.com/pixelmart-private/private/sellers/s1/kit.zip');

    expect(
      buildS3ObjectUrl('private/sellers/s1/kit.zip', {
        provider: 's3',
        endpoint: '',
        region: 'us-east-1',
        bucket: 'pixelmart-private',
      }),
    ).toBe('https://pixelmart-private.s3.us-east-1.amazonaws.com/private/sellers/s1/kit.zip');
  });

  it('uploads privately to local disk outside public/, streams it, and deletes it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-store-'));
    tempDirs.push(dir);

    const payload = Buffer.from('binary-zip-content-123');
    const uploaded = await uploadPrivateFile(
      { buffer: payload, fileName: 'kit.zip', mimeType: 'application/zip', sellerId: 'seller-1' },
      { provider: 'local', localDir: dir },
    );

    expect(uploaded.provider).toBe('local');
    expect(uploaded.storageKey).toMatch(/^private\/sellers\/seller-1\/.*-kit\.zip$/);
    expect(uploaded.sizeBytes).toBe(payload.length);

    const { stream, sizeBytes } = await openLocalFileStream(uploaded.storageKey, { localDir: dir });
    expect(sizeBytes).toBe(payload.length);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(payload)).toBe(true);

    expect(await deletePrivateFile(uploaded.storageKey, { provider: 'local', localDir: dir })).toBe(true);
    await expect(openLocalFileStream(uploaded.storageKey, { localDir: dir })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('uploads to R2/S3 via AwsClient and generates SigV4 presigned PUT/GET URLs', async () => {
    const captured = [];
    const fakeAwsClient = {
      async fetch(url, init) {
        captured.push({ url, init });
        return new Response(null, { status: 200 });
      },
      async sign(url, init) {
        return new Request(url, init);
      },
    };

    const s3Cfg = {
      provider: 's3',
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'pixelmart-assets',
      accessKeyId: 'test-r2-access-key',
      secretAccessKey: 'test-r2-secret-key',
      forcePathStyle: true,
    };

    const uploaded = await uploadPrivateFile(
      { buffer: Buffer.from('r2-bytes'), fileName: 'pack.fig', mimeType: 'application/octet-stream', sellerId: 's9' },
      { ...s3Cfg, awsClient: fakeAwsClient },
    );
    expect(uploaded.provider).toBe('s3');
    expect(captured[0].url).toContain('https://acc123.r2.cloudflarestorage.com/pixelmart-assets/private/sellers/s9/');
    expect(captured[0].init.method).toBe('PUT');

    // Real SigV4 query signing with aws4fetch (no mock on signer)
    const presign = await createPresignedUpload(
      { sellerId: 's9', fileName: 'theme.zip', mimeType: 'application/zip', sizeBytes: 1024 },
      s3Cfg,
    );
    expect(presign.uploadUrl).toContain('X-Amz-Signature=');
    expect(presign.uploadUrl).toContain('X-Amz-Expires=300');
    expect(presign.method).toBe('PUT');

    const dlUrl = await createSignedDownloadUrl(presign.storageKey, { fileName: 'theme.zip', expiresInSeconds: 90 }, s3Cfg);
    expect(dlUrl).toContain('X-Amz-Signature=');
    expect(dlUrl).toContain('X-Amz-Expires=90');
    expect(dlUrl).toContain('response-content-disposition=attachment');
  });
});
