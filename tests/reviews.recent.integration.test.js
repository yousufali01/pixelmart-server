import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { initAuth, closeAuth } from '../src/auth/betterAuth.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/User.js';
import { Product } from '../src/models/Product.js';
import { Review } from '../src/models/Review.js';

let mongod;
let app;
let buyer;
let product;
let olderReview;
let hiddenReview;
let newestReview;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  await connectDB(uri);
  await initAuth({ uri, dbName: 'pixelmart_test' });
  app = createApp();

  buyer = await User.create({
    name: 'Maya Buyer',
    email: 'maya.private@example.com',
    image: 'https://cdn.example.com/maya.png',
    role: 'buyer',
    status: 'active',
  });

  const seller = await User.create({
    name: 'Seller',
    email: 'seller.private@example.com',
    role: 'seller',
    status: 'active',
    sellerProfile: { shopName: 'Seller Shop', shopSlug: 'seller-shop' },
  });

  product = await Product.create({
    sellerId: seller._id,
    title: 'Aurora UI Kit',
    slug: 'aurora-ui-kit',
    description: 'A test product for recent reviews.',
    category: 'ui-kits',
    price: 49,
    status: 'approved',
    thumbnailUrl: 'https://cdn.example.com/aurora.png',
  });

  const orderId = new mongoose.Types.ObjectId();
  const base = { productId: product._id, buyerId: buyer._id, orderId };

  olderReview = await Review.create({ ...base, rating: 4, comment: 'Solid kit.', status: 'published' });
  hiddenReview = await Review.create({ ...base, rating: 1, comment: 'Should stay hidden.', status: 'hidden' });
  newestReview = await Review.create({ ...base, rating: 5, comment: 'Excellent kit!', status: 'published' });

  await Review.collection.updateOne({ _id: olderReview._id }, { $set: { createdAt: new Date('2026-01-01T00:00:00Z') } });
  await Review.collection.updateOne({ _id: hiddenReview._id }, { $set: { createdAt: new Date('2026-02-01T00:00:00Z') } });
  await Review.collection.updateOne({ _id: newestReview._id }, { $set: { createdAt: new Date('2026-03-01T00:00:00Z') } });
}, 180_000);

afterAll(async () => {
  await closeAuth().catch(() => {});
  await disconnectDB().catch(() => {});
  if (mongod) await mongod.stop();
});

describe('Public recent product reviews API (/api/v1/reviews/recent)', () => {
  it('is public, returns only published reviews newest first, with safe public fields', async () => {
    const res = await request(app).get('/api/v1/reviews/recent');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.meta).toMatchObject({ page: 1, limit: 6, total: 2, totalPages: 1 });

    const reviews = res.body.data;
    expect(reviews.map((r) => r.id)).toEqual([String(newestReview._id), String(olderReview._id)]);
    expect(reviews.some((r) => r.id === String(hiddenReview._id))).toBe(false);
    expect(reviews.map((r) => r.rating)).toEqual([5, 4]);

    for (const review of reviews) {
      expect(Object.keys(review).sort()).toEqual(['buyer', 'comment', 'createdAt', 'id', 'product', 'rating']);
      expect(Object.keys(review.buyer).sort()).toEqual(['image', 'name']);
      expect(Object.keys(review.product).sort()).toEqual(['thumbnailUrl', 'title']);
      expect(review.buyer).not.toHaveProperty('email');
      expect(review.buyer).not.toHaveProperty('id');
      expect(review).not.toHaveProperty('buyerId');
      expect(review).not.toHaveProperty('orderId');
      expect(review).not.toHaveProperty('status');
    }

    expect(reviews[0]).toMatchObject({
      rating: 5,
      comment: 'Excellent kit!',
      buyer: { name: 'Maya Buyer', image: 'https://cdn.example.com/maya.png' },
      product: { title: 'Aurora UI Kit', thumbnailUrl: 'https://cdn.example.com/aurora.png' },
    });
  });

  it('supports the limit query parameter with default 6', async () => {
    const res = await request(app).get('/api/v1/reviews/recent?limit=1');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(String(newestReview._id));
    expect(res.body.meta).toMatchObject({ page: 1, limit: 1, total: 2, totalPages: 2 });
  });
});
