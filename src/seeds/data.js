/**
 * Seed data — categories + demo accounts (development only).
 *
 * ⚠ Shape follows the PROPOSED schema in DATABASE_SCHEMA.md (Set 1 flag) —
 * it is not the official assignment schema; adjust once Phase 0 resolves it.
 *
 * Demo accounts intentionally have NO password credentials yet: Better Auth
 * credential seeding lands in Phase 2 (auth). Roles/profiles exist now so
 * frontend dashboards and later phases can develop against real data.
 */

export const CATEGORIES = [
  { name: 'UI Kits & Figma', slug: 'ui-kits-figma', description: 'Design systems and Figma component libraries.' },
  { name: 'Code Templates', slug: 'code-templates', description: 'Next.js, SaaS starter and app templates.' },
  { name: '3D & Icons', slug: '3d-icons', description: 'Ready-to-export 3D assets and icon sets.' },
  { name: 'Design Systems', slug: 'design-systems', description: 'Token-driven design system kits.' },
  { name: 'Illustrations', slug: 'illustrations', description: 'Vector illustration packs for web and print.' },
  { name: 'Fonts & Typography', slug: 'fonts-typography', description: 'Display and body font families.' },
  { name: 'Web Themes', slug: 'web-themes', description: 'Portfolio, blog and landing page themes.' },
  { name: 'Plugins & Tools', slug: 'plugins-tools', description: 'Developer plugins, scripts and utilities.' },
];

const baseStats = () => ({ totalSpent: 0, totalOrders: 0, totalSold: 0 });

export const DEMO_USERS = [
  {
    name: 'PixelMart Admin',
    email: 'admin@pixelmart.dev',
    emailVerified: true,
    role: 'admin',
    status: 'active',
    stats: baseStats(),
  },
  {
    name: 'PixelForge Studio',
    email: 'seller@pixelmart.dev',
    emailVerified: true,
    role: 'seller',
    status: 'active',
    sellerProfile: {
      shopName: 'PixelForge Studio',
      shopSlug: 'pixelforge',
      bio: 'Independent studio crafting premium UI kits and design systems.',
      logoUrl: '',
      bannerUrl: '',
      links: ['https://pixelforge.example'],
      website: 'https://pixelforge.example',
      payoutEmail: 'seller@pixelmart.dev',
      approvedAt: new Date('2026-01-15T00:00:00.000Z'),
    },
    stats: baseStats(),
  },
  {
    name: 'Nova Templates',
    email: 'seller2@pixelmart.dev',
    emailVerified: true,
    role: 'seller',
    status: 'active',
    sellerProfile: {
      shopName: 'Nova Templates',
      shopSlug: 'novatemplates',
      bio: 'Production-ready Next.js templates and SaaS starters.',
      logoUrl: '',
      bannerUrl: '',
      links: ['https://nova.example'],
      website: 'https://nova.example',
      payoutEmail: 'seller2@pixelmart.dev',
      approvedAt: new Date('2026-02-01T00:00:00.000Z'),
    },
    stats: baseStats(),
  },
  {
    name: 'Demo Buyer',
    email: 'buyer@pixelmart.dev',
    emailVerified: true,
    role: 'buyer',
    status: 'active',
    stats: baseStats(),
  },
];
