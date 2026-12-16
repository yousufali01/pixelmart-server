import { describe, it, expect } from 'vitest';
import { loadEnv, env } from '../src/config/env.js';

const valid = {
  NODE_ENV: 'test',
  PORT: '4000',
  MONGO_URI: 'mongodb://127.0.0.1:27017/pixelmart_test',
  BETTER_AUTH_SECRET: 'a'.repeat(32),
  BETTER_AUTH_URL: 'http://localhost:4000',
  JWT_ACCESS_SECRET: 'b'.repeat(32),
  JWT_ACCESS_TTL: '30m',
  JWT_DOWNLOAD_SECRET: 'c'.repeat(32),
  CLIENT_ORIGIN: 'http://localhost:5173, http://localhost:3000',
};

describe('environment validation', () => {
  it('accepts a valid configuration, coerces types and applies defaults', () => {
    const parsed = loadEnv(valid);
    expect(parsed.PORT).toBe(4000);
    expect(parsed.RATE_LIMIT_MAX).toBe(100);
    expect(parsed.JWT_DOWNLOAD_TTL).toBe('10m');
    expect(parsed.AI_PROVIDER).toBe('keyword');
  });

  it('derives the CORS allowlist from CLIENT_ORIGIN', () => {
    const parsed = loadEnv(valid);
    expect(parsed.CORS_ORIGINS).toEqual(['http://localhost:5173', 'http://localhost:3000']);
  });

  it('fails fast and lists every missing key with a pointer to .env.example', () => {
    let error;
    try {
      loadEnv({});
    } catch (err) {
      error = err;
    }
    expect(error).toBeDefined();
    expect(error.name).toBe('EnvError');
    expect(error.message).toContain('MONGO_URI');
    expect(error.message).toContain('JWT_ACCESS_SECRET');
    expect(error.message).toContain('BETTER_AUTH_SECRET');
    expect(error.message).toContain('.env.example');
  });

  it('rejects a malformed MONGO_URI', () => {
    expect(() => loadEnv({ ...valid, MONGO_URI: 'postgres://nope' })).toThrow(/mongodb/);
  });

  it('rejects weak secrets and malformed values', () => {
    expect(() => loadEnv({ ...valid, JWT_ACCESS_SECRET: 'short' })).toThrow(/JWT_ACCESS_SECRET/);
    expect(() => loadEnv({ ...valid, PORT: '99999' })).toThrow(/PORT/);
    expect(() => loadEnv({ ...valid, JWT_ACCESS_TTL: 'forever' })).toThrow(/JWT_ACCESS_TTL/);
    expect(() => loadEnv({ ...valid, NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
    expect(() => loadEnv({ ...valid, BETTER_AUTH_URL: 'not-a-url' })).toThrow(/BETTER_AUTH_URL/);
  });

  it('exports a validated env singleton at module load', () => {
    expect(env.MONGO_URI).toMatch(/^mongodb/);
    expect(env.CORS_ORIGINS).toContain('http://localhost:5173');
  });
});
