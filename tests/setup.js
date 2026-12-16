/**
 * Test environment — set BEFORE any src module is imported (setupFiles run first).
 * Deterministic values; a local .env cannot override them (dotenv never
 * overwrites keys that already exist).
 */
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.PORT = '4000';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/pixelmart_test';
process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-0123456789';
process.env.BETTER_AUTH_URL = 'http://localhost:4000';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-0123456789abcdef';
process.env.JWT_ACCESS_TTL = '30m';
process.env.JWT_DOWNLOAD_SECRET = 'test-download-secret-0123456789ab';
process.env.JWT_DOWNLOAD_TTL = '10m';
process.env.CLIENT_ORIGIN = 'http://localhost:5173,http://localhost:3000';
process.env.RATE_LIMIT_WINDOW_MS = '900000';
process.env.RATE_LIMIT_MAX = '1000'; // shared /api bucket — auth suites make many calls
process.env.AUTH_RATE_LIMIT_MAX = '10000'; // register/login limiter must not throttle tests
process.env.CHECKOUT_RATE_LIMIT_MAX = '10000';
process.env.AI_RATE_LIMIT_MAX = '10000';
process.env.MONGODB_DB_NAME = 'pixelmart_test';
