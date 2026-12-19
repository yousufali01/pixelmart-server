import { it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { Product } from '../src/models/Product.js';
import { applyProductCovers } from '../src/db/productCovers.js';
import covers from '../src/db/productCovers.json' with { type: 'json' };

let replSet;
const [first, second] = covers;
const url = async (id) => (await Product.findById(id).lean()).thumbnailUrl;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await connectDB(replSet.getUri());
  await Product.collection.insertMany([
    { _id: new mongoose.Types.ObjectId(first.id), slug: 'a', thumbnailUrl: first.previousUrl },
    { _id: new mongoose.Types.ObjectId(second.id), slug: 'b', thumbnailUrl: 'https://example.com/seller-own.png' },
  ]);
}, 120_000);

afterAll(async () => {
  await disconnectDB();
  await replSet.stop();
});

it('dry run and unreachable covers write nothing; apply and revert touch only audited images', async () => {
  await applyProductCovers();
  expect(await applyProductCovers({ apply: true, check: async () => false })).toMatchObject({ changed: 0, unreachable: 1 });
  expect(await url(first.id)).toBe(first.previousUrl);

  expect(await applyProductCovers({ apply: true, check: async () => true })).toMatchObject({ changed: 1, unreachable: 0 });
  expect(await url(first.id)).toMatch(new RegExp(`/product-covers/${first.file}$`));
  expect(await url(second.id)).toBe('https://example.com/seller-own.png');

  await applyProductCovers({ revert: true });
  expect(await url(first.id)).toBe(first.previousUrl);
});
