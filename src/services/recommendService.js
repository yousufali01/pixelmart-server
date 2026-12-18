import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { toPublicProductsWithSellers } from './productService.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'best', 'build', 'building', 'buy',
  'by', 'for', 'from', 'get', 'give', 'good', 'i', 'in', 'into', 'is', 'it',
  'looking', 'me', 'my', 'need', 'of', 'on', 'or', 'please', 'recommend',
  'recommendation', 'recommendations', 'show', 'some', 'that', 'the', 'this',
  'to', 'want', 'with',
]);

let customFetch = null;

/** Override fetch implementation (for tests) or pass null to restore global fetch. */
export function setAiFetch(fn) {
  customFetch = fn;
}

function getFetch() {
  return customFetch || globalThis.fetch;
}

function extractTokens(query) {
  return [
    ...new Set(
      String(query)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, ' ')
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && !STOP_WORDS.has(t)),
    ),
  ].slice(0, 10);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scoreKeywordDoc(doc, tokens) {
  let score = doc.score ?? 0;
  const title = (doc.title || '').toLowerCase();
  const desc = (doc.description || '').toLowerCase();
  const category = (doc.category || '').toLowerCase();
  const tags = (doc.tags || []).map((t) => t.toLowerCase());

  for (const token of tokens) {
    if (title.includes(token)) score += 4;
    if (tags.some((t) => t.includes(token))) score += 3;
    if (category.includes(token)) score += 2.5;
    if (desc.includes(token)) score += 1;
  }
  score += Math.min(2, (doc.rating?.avg || 0) * 0.3);
  score += Math.min(1.5, (doc.stats?.salesCount || 0) * 0.01);
  return score;
}

/**
 * Pure MongoDB keyword + token matching over `status: 'approved'` products.
 * Never returns unapproved or invented products.
 */
async function keywordSearchApproved(query, limit) {
  const tokens = extractTokens(query);

  const [textMatches, tokenMatches] = await Promise.all([
    Product.find({ status: 'approved', $text: { $search: query } }, { score: { $meta: 'textScore' } })
      .sort({ score: { $meta: 'textScore' }, 'rating.avg': -1, 'stats.salesCount': -1 })
      .limit(limit * 2)
      .lean(),
    tokens.length > 0
      ? Product.find({
          status: 'approved',
          $or: tokens.flatMap((token) => {
            const rx = new RegExp(escapeRegex(token), 'i');
            return [{ title: rx }, { tags: rx }, { category: rx }, { description: rx }];
          }),
        })
          .sort({ 'rating.avg': -1, 'stats.salesCount': -1 })
          .limit(limit * 2)
          .lean()
      : [],
  ]);

  const byId = new Map();
  for (const doc of [...textMatches, ...tokenMatches]) {
    const id = String(doc._id);
    if (!byId.has(id)) byId.set(id, doc);
  }

  return [...byId.values()]
    .map((doc) => ({ doc, rank: scoreKeywordDoc(doc, tokens) }))
    .sort((a, b) => b.rank - a.rank)
    .slice(0, limit)
    .map((entry) => entry.doc);
}

/** Load up to 30 real approved candidates from MongoDB for AI ranking. */
async function loadApprovedCandidates(query, limit) {
  const keywordFirst = await keywordSearchApproved(query, Math.max(limit * 2, 15));
  const seen = new Set(keywordFirst.map((d) => String(d._id)));

  if (keywordFirst.length >= 25) return keywordFirst.slice(0, 30);

  const extra = await Product.find({
    status: 'approved',
    _id: { $nin: [...seen].map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .sort({ isFeatured: -1, 'stats.salesCount': -1, 'rating.avg': -1 })
    .limit(30 - keywordFirst.length)
    .lean();

  return [...keywordFirst, ...extra];
}

function parseJsonPayload(rawContent) {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new Error('Empty AI response');
  }
  const stripped = rawContent
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(stripped);
}

function validateCandidateIds(rawIds, candidateById, limit) {
  if (!Array.isArray(rawIds)) return [];
  const seen = new Set();
  const validated = [];
  for (const raw of rawIds) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!mongoose.isValidObjectId(id) || seen.has(id)) continue;
    const doc = candidateById.get(id);
    if (!doc || doc.status !== 'approved') continue; // strictly reject non-DB or unapproved IDs
    seen.add(id);
    validated.push(doc);
    if (validated.length >= limit) break;
  }
  return validated;
}

async function callLlmRanker({ query, candidates, limit }) {
  const candidateSummary = candidates.map((c) => ({
    id: String(c._id),
    title: c.title,
    category: c.category,
    tags: c.tags || [],
    price: c.salePrice ?? c.price,
    rating: c.rating?.avg ?? 0,
  }));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.AI_TIMEOUT_MS);

  try {
    const baseUrl = env.AI_API_BASE_URL.replace(/\/+$/, '');
    const response = await getFetch()(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.AI_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.AI_MODEL,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'You are a product recommendation ranker for PixelMart. Return ONLY valid JSON of the form {"productIds": ["..."]} using ONLY exact "id" values from the provided catalog array. Never invent IDs or products.',
          },
          {
            role: 'user',
            content: JSON.stringify({ query, limit, catalog: candidateSummary }),
          },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const err = new Error(`AI provider HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }

    const payload = await response.json();
    const content = payload?.choices?.[0]?.message?.content;
    const parsed = parseJsonPayload(content);
    return parsed?.productIds ?? parsed?.ids ?? [];
  } finally {
    clearTimeout(timer);
  }
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

async function callEmbeddingRanker({ query, candidates, limit }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.AI_TIMEOUT_MS);

  try {
    const baseUrl = env.AI_API_BASE_URL.replace(/\/+$/, '');
    const inputs = [
      query,
      ...candidates.map((c) => `${c.title} | ${c.category} | ${(c.tags || []).join(', ')} | ${c.description}`),
    ];

    const response = await getFetch()(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.AI_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: inputs,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const err = new Error(`AI embedding HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }

    const payload = await response.json();
    const vectors = payload?.data;
    if (!Array.isArray(vectors) || vectors.length !== inputs.length) {
      throw new Error('Malformed embedding response');
    }

    const queryVec = vectors[0]?.embedding;
    return candidates
      .map((doc, idx) => ({
        id: String(doc._id),
        score: cosineSimilarity(queryVec, vectors[idx + 1]?.embedding),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((r) => r.id);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Natural-language AI product finder (`GET /v1/recommendations/ai?query=...`).
 * - Backend-only AI_API_KEY
 * - Only approved MongoDB products are ever candidates or returned
 * - Validates every AI-returned ID against real MongoDB records
 * - Gracefully degrades to keyword strategy on missing key, invalid JSON, timeout, or 429/5xx
 */
export async function findAiRecommendations({ query, limit = 8 }) {
  const provider = env.AI_PROVIDER;
  const hasKey = Boolean(env.AI_API_KEY && env.AI_API_KEY.trim());

  if (provider === 'keyword' || !hasKey) {
    const docs = await keywordSearchApproved(query, limit);
    return {
      strategy: 'keyword',
      query,
      fallbackUsed: false,
      items: await toPublicProductsWithSellers(docs),
    };
  }

  const candidates = await loadApprovedCandidates(query, limit);
  if (candidates.length === 0) {
    return {
      strategy: 'keyword',
      query,
      fallbackUsed: false,
      items: [],
    };
  }

  const candidateById = new Map(candidates.map((c) => [String(c._id), c]));

  try {
    const rawIds =
      provider === 'embedding'
        ? await callEmbeddingRanker({ query, candidates, limit })
        : await callLlmRanker({ query, candidates, limit });

    const validatedDocs = validateCandidateIds(rawIds, candidateById, limit);
    if (validatedDocs.length === 0) {
      throw new Error('AI returned no valid approved product IDs');
    }

    return {
      strategy: provider,
      query,
      fallbackUsed: false,
      items: await toPublicProductsWithSellers(validatedDocs),
    };
  } catch (err) {
    logger.warn(
      { provider, status: err?.status, reason: err?.message },
      'AI recommendation provider failed — falling back to keyword strategy',
    );
    const docs = await keywordSearchApproved(query, limit);
    return {
      strategy: 'keyword',
      query,
      fallbackUsed: true,
      items: await toPublicProductsWithSellers(docs),
    };
  }
}

/** Related approved products based on category & tags, with popular fallback. */
export async function findRelatedProducts({ productId, limit = 8 }) {
  if (!mongoose.isValidObjectId(productId)) throw ApiError.notFound('Product not found');
  const source = await Product.findOne({ _id: productId, status: 'approved' }).lean();
  if (!source) throw ApiError.notFound('Product not found');

  const sourceTags = source.tags || [];
  const orClauses = [{ category: source.category }];
  if (sourceTags.length > 0) orClauses.push({ tags: { $in: sourceTags } });

  const candidates = await Product.find({
    status: 'approved',
    _id: { $ne: source._id },
    $or: orClauses,
  })
    .sort({ 'rating.avg': -1, 'stats.salesCount': -1, createdAt: -1 })
    .limit(limit * 2)
    .lean();

  const tagSet = new Set(sourceTags.map((t) => t.toLowerCase()));
  const ranked = candidates
    .map((doc) => {
      let score = doc.category === source.category ? 5 : 0;
      for (const t of doc.tags || []) {
        if (tagSet.has(t.toLowerCase())) score += 2;
      }
      score += Math.min(2, (doc.rating?.avg || 0) * 0.3);
      return { doc, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.doc);

  if (ranked.length < limit) {
    const excludeIds = [source._id, ...ranked.map((d) => d._id)];
    const fallback = await Product.find({
      status: 'approved',
      _id: { $nin: excludeIds },
    })
      .sort({ 'stats.salesCount': -1, 'rating.avg': -1 })
      .limit(limit - ranked.length)
      .lean();
    ranked.push(...fallback);
  }

  return {
    strategy: 'keyword',
    items: await toPublicProductsWithSellers(ranked),
  };
}

/** Personalized approved recommendations from buyer's paid order history. */
export async function findForYouProducts({ buyerId, limit = 8 }) {
  const buyerObjId = new mongoose.Types.ObjectId(buyerId);
  const paidOrders = await Order.find({
    buyerId: buyerObjId,
    status: { $in: ['paid', 'fulfilled'] },
  })
    .select('items.productId')
    .lean();

  const purchasedIds = [
    ...new Set(paidOrders.flatMap((o) => (o.items || []).map((i) => String(i.productId)))),
  ].map((id) => new mongoose.Types.ObjectId(id));

  if (purchasedIds.length === 0) {
    const popular = await Product.find({ status: 'approved' })
      .sort({ isFeatured: -1, 'stats.salesCount': -1, 'rating.avg': -1 })
      .limit(limit)
      .lean();
    return { strategy: 'keyword', items: await toPublicProductsWithSellers(popular) };
  }

  const purchasedDocs = await Product.find({ _id: { $in: purchasedIds } }, 'category tags').lean();
  const categories = [...new Set(purchasedDocs.map((p) => p.category).filter(Boolean))];
  const tags = [...new Set(purchasedDocs.flatMap((p) => p.tags || []))];

  const orClauses = [];
  if (categories.length > 0) orClauses.push({ category: { $in: categories } });
  if (tags.length > 0) orClauses.push({ tags: { $in: tags } });

  const matched =
    orClauses.length > 0
      ? await Product.find({
          status: 'approved',
          _id: { $nin: purchasedIds },
          $or: orClauses,
        })
          .sort({ 'rating.avg': -1, 'stats.salesCount': -1 })
          .limit(limit)
          .lean()
      : [];

  if (matched.length < limit) {
    const excludeIds = [...purchasedIds, ...matched.map((d) => d._id)];
    const extra = await Product.find({
      status: 'approved',
      _id: { $nin: excludeIds },
    })
      .sort({ 'stats.salesCount': -1, 'rating.avg': -1 })
      .limit(limit - matched.length)
      .lean();
    matched.push(...extra);
  }

  return {
    strategy: 'keyword',
    items: await toPublicProductsWithSellers(matched),
  };
}
