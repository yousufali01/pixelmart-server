// Diagnostic: why better-auth sign-in doesn't find seeded users
import { MongoMemoryReplSet } from 'mongodb-memory-server';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/pixelmart_test';
process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-0123456789';
process.env.BETTER_AUTH_URL = 'http://localhost:4000';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-0123456789abcdef';
process.env.JWT_ACCESS_TTL = '30m';
process.env.JWT_DOWNLOAD_SECRET = 'test-download-secret-0123456789ab';
process.env.CLIENT_ORIGIN = 'http://localhost:5173';
process.env.MONGODB_DB_NAME = 'pixelmart_test';

const { connectDB } = await import('file:///D:/Projects/Final Project Assignment-10/pixelmart-server/src/config/db.js');
const { initAuth, getAuth } = await import('file:///D:/Projects/Final Project Assignment-10/pixelmart-server/src/auth/betterAuth.js');
const { seed } = await import('file:///D:/Projects/Final Project Assignment-10/pixelmart-server/src/seeds/seed.js');
const mongoose = (await import('mongoose')).default;

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri();
await connectDB(uri);
await initAuth({ uri, dbName: 'pixelmart_test' });
await seed();

const doc = await mongoose.connection.db.collection('users').findOne({ email: /buyer@pixelmart/i });
console.log('seeded doc:', JSON.stringify(doc));

const q1 = await mongoose.connection.db.collection('users').findOne({
  email: { $regex: '^buyer@pixelmart\\.dev$', $options: 'i' },
});
console.log('regex match:', q1 ? 'FOUND' : 'NOT FOUND');

const res = await getAuth().api.signUpEmail({
  body: { name: 'Fresh Sign', email: 'fresh-signtest@x.dev', password: 'Secret123!' },
  asResponse: true,
});
console.log('signup status:', res.status);
const fresh = await mongoose.connection.db.collection('users').findOne({ email: /fresh-signtest/i });
console.log('fresh doc via mongoose:', JSON.stringify(fresh));

// direct sign-in of the FRESH (better-auth-created) user
const res2 = await getAuth().api.signInEmail({
  body: { email: 'fresh-signtest@x.dev', password: 'Secret123!' },
  asResponse: true,
});
console.log('fresh signin status:', res2.status);

const ctx = await getAuth().$context;
const rec = await ctx.internalAdapter.findUserByEmail('buyer@pixelmart.dev', { includeAccounts: true });
console.log('userRecord found:', !!rec);
if (rec) {
  console.log('user.id:', JSON.stringify(rec.user.id), 'type:', typeof rec.user.id);
  console.log('accounts:', JSON.stringify(rec.accounts));
}

// direct sign-in of SEEDED user
const res3 = await getAuth().api.signInEmail({
  body: { email: 'buyer@pixelmart.dev', password: 'Demo@1234' },
  asResponse: true,
});
console.log('seeded signin status:', res3.status);

await rs.stop();
process.exit(0);
