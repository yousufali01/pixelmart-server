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
  confirmSellerUpload,
  verifyProductFiles,
} from '../src/services/storageService.js';
import {
  validateAssetFile,
  assertSellerOwnsStorageKey,
  fileNameFromStorageKey,
} from '../src/services/filePolicy.js';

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

  it('generates presigned PUTs only for allowed types/sizes inside the seller namespace', async () => {
    const s3Cfg = {
      provider: 's3',
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      bucket: 'pixelmart-assets',
      accessKeyId: 'test-r2-access-key',
      secretAccessKey: 'test-r2-secret-key',
      forcePathStyle: true,
    };
    const presign = await createPresignedUpload(
      { sellerId: 'abc123', fileName: '../../evil/Kit.ZIP', mimeType: 'Application/Zip', sizeBytes: 2048 },
      s3Cfg,
    );
    expect(presign.storageKey).toMatch(/^private\/sellers\/abc123\/[0-9a-f-]{36}-Kit\.ZIP$/);
    expect(presign.headers).toEqual({ 'Content-Type': 'application/zip' });
    expect(presign.maxSizeBytes).toBeGreaterThan(0);

    await expect(
      createPresignedUpload({ sellerId: 'abc123', fileName: 'run.exe', sizeBytes: 10 }, s3Cfg),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      createPresignedUpload({ sellerId: 'abc123', fileName: 'kit.zip', mimeType: 'text/html', sizeBytes: 10 }, s3Cfg),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      createPresignedUpload({ sellerId: 'abc123', fileName: 'kit.zip', sizeBytes: 11 }, { ...s3Cfg, maxBytes: 10 }),
    ).rejects.toMatchObject({ statusCode: 413 });
    await expect(
      createPresignedUpload({ sellerId: 'abc123', fileName: 'kit.zip', sizeBytes: 10 }, { provider: 'local' }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it('enforces the file policy and seller storage namespaces', () => {
    expect(validateAssetFile({ fileName: 'pack.fig', mimeType: '' })).toEqual({ ext: 'fig', mimeType: 'application/octet-stream' });
    expect(() => validateAssetFile({ fileName: 'noext' })).toThrow(/not allowed/);
    expect(() => validateAssetFile({ fileName: 'page.html', mimeType: 'text/html' })).toThrow(/not allowed/);
    expect(() => validateAssetFile({ fileName: 'kit.zip', sizeBytes: 0 })).toThrow(/positive/);

    expect(assertSellerOwnsStorageKey('private/sellers/s1/uuid-kit.zip', 's1')).toBe('private/sellers/s1/uuid-kit.zip');
    for (const key of [
      'private/sellers/s2/uuid-kit.zip',
      'private/sellers/s10/uuid-kit.zip',
      'private/sellers/s1/../s2/kit.zip',
      'private/sellers/s1/nested/kit.zip',
      'private/sellers/s1/',
      'seed/kit.zip',
    ]) {
      expect(() => assertSellerOwnsStorageKey(key, 's1'), key).toThrow(/does not belong/);
    }
    expect(fileNameFromStorageKey('private/sellers/s1/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-kit.zip')).toBe('kit.zip');
  });

  it('confirms presigned uploads from real object metadata and deletes rejected objects', async () => {
    const calls = [];
    const objects = new Map([
      ['private/sellers/s1/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-kit.zip', { size: 4096, type: 'application/zip' }],
      ['private/sellers/s1/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-big.zip', { size: 5000, type: 'application/zip' }],
    ]);
    const fakeAwsClient = {
      async fetch(url, init) {
        calls.push(init.method);
        const key = decodeURIComponent(new URL(url).pathname.replace('/pixelmart-assets/', ''));
        const obj = objects.get(key);
        if (init.method === 'DELETE') return new Response(null, { status: 204 });
        if (!obj) return new Response(null, { status: 404 });
        return new Response(null, { status: 200, headers: { 'content-length': String(obj.size), 'content-type': obj.type } });
      },
    };
    const cfg = {
      provider: 's3',
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      bucket: 'pixelmart-assets',
      accessKeyId: 'k',
      secretAccessKey: 's',
      forcePathStyle: true,
      awsClient: fakeAwsClient,
    };

    const ok = await confirmSellerUpload(
      { storageKey: 'private/sellers/s1/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-kit.zip', sellerId: 's1' },
      cfg,
    );
    expect(ok).toEqual({
      fileName: 'kit.zip',
      storageKey: 'private/sellers/s1/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-kit.zip',
      sizeBytes: 4096,
      mimeType: 'application/zip',
    });

    await expect(
      confirmSellerUpload({ storageKey: 'private/sellers/s1/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-kit.zip', sellerId: 's2' }, cfg),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      confirmSellerUpload({ storageKey: 'private/sellers/s1/missing.zip', sellerId: 's1' }, cfg),
    ).rejects.toMatchObject({ statusCode: 404 });

    calls.length = 0;
    await expect(
      confirmSellerUpload(
        { storageKey: 'private/sellers/s1/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-big.zip', sellerId: 's1' },
        { ...cfg, maxBytes: 4096 },
      ),
    ).rejects.toMatchObject({ statusCode: 413 });
    expect(calls).toEqual(['HEAD', 'DELETE']);

    // Product attachment replaces client-sent size/MIME with the stored object's metadata.
    const [verified] = await verifyProductFiles(
      [{ fileName: 'kit.zip', storageKey: 'private/sellers/s1/3f2b1c9e-1a2b-4c3d-8e9f-0123456789ab-kit.zip', sizeBytes: 1, mimeType: 'application/octet-stream' }],
      { sellerId: 's1' },
      cfg,
    );
    expect(verified).toMatchObject({ sizeBytes: 4096, mimeType: 'application/zip' });
    await expect(
      verifyProductFiles([{ fileName: 'kit.zip', storageKey: 'private/sellers/s1/gone.zip', sizeBytes: 1 }], { sellerId: 's1' }, cfg),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Keys already on the product are kept even outside the namespace (e.g. seeded data).
    const kept = await verifyProductFiles(
      [{ fileName: 'seed.zip', storageKey: 'seed/seed.zip', sizeBytes: 9 }],
      { sellerId: 's1', existingFiles: [{ fileName: 'seed.zip', storageKey: 'seed/seed.zip', sizeBytes: 9, mimeType: 'application/zip' }] },
      cfg,
    );
    expect(kept[0].storageKey).toBe('seed/seed.zip');
  });

  it('never falls back to local disk on Vercel / in production', async () => {
    const previous = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      await expect(
        uploadPrivateFile(
          { buffer: Buffer.from('x'), fileName: 'kit.zip', mimeType: 'application/zip', sellerId: 's1' },
          { provider: 'local', localDir: os.tmpdir() },
        ),
      ).rejects.toMatchObject({ statusCode: 503, message: 'Private file storage is not configured' });
      await expect(openLocalFileStream('private/sellers/s1/kit.zip', { localDir: os.tmpdir() })).rejects.toMatchObject({
        statusCode: 503,
      });
    } finally {
      if (previous === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = previous;
    }
  });
});
