/**
 * Development seed: one admin, two users and three auctions (upcoming, open, closed).
 * Safe to run twice — everything is an upsert keyed on a unique column.
 *
 *   pnpm --filter api seed
 *
 * Passwords: B1 has no password hashing yet (Argon2id arrives in B2), so seeded
 * accounts carry a placeholder hash that no password can match. B2 replaces it.
 */
import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const envFile = resolve(__dirname, '..', process.env.NODE_ENV === 'test' ? '.env.test' : '.env');
if (existsSync(envFile)) loadDotenv({ path: envFile, override: false });

import { PrismaClient, AuctionStatus, FeedbackMode, Language, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const PLACEHOLDER_PASSWORD_HASH = '$placeholder$set-in-B2';
const TERMS_VERSION = process.env.TERMS_VERSION ?? '2026-12-01';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 3 });
const prisma = new PrismaClient({ adapter });

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

async function main(): Promise<void> {
  const now = Date.now();

  const admin = await upsertUser({
    phone: '+251911000001',
    fullName: 'Admin Mamush',
    role: Role.ADMIN,
    language: Language.en,
    dateOfBirth: new Date('1990-01-15'),
  });

  const abebe = await upsertUser({
    phone: '+251911000002',
    fullName: 'Abebe Kebede',
    role: Role.USER,
    language: Language.am,
    dateOfBirth: new Date('1995-06-20'),
  });

  const sara = await upsertUser({
    phone: '+251711000003',
    fullName: 'Sara Tesfaye',
    role: Role.USER,
    language: Language.en,
    dateOfBirth: new Date('1998-11-02'),
  });

  // --- Auctions -------------------------------------------------------------

  await upsertAuction({
    slug: 'iphone-16-pro-upcoming',
    titleAm: 'አይፎን 16 ፕሮ',
    titleEn: 'iPhone 16 Pro',
    descriptionAm: 'አዲስ አይፎን 16 ፕሮ፣ 256 ጊባ፣ ዋስትና ያለው።',
    descriptionEn: 'Brand new iPhone 16 Pro, 256 GB, with warranty.',
    images: ['auctions/seed/iphone-16-pro.jpg'],
    retailValueSantim: 12_000_000, // ETB 120,000.00
    minBidSantim: 1,
    maxBidSantim: 500_00,
    bidStepSantim: 1,
    entryFeeSantim: 100_00, // ETB 100.00
    deliveryFeeSantim: 20_000, // ETB 200.00
    featured: true,
    status: AuctionStatus.SCHEDULED,
    startsAt: new Date(now + 1 * DAY),
    closesAt: new Date(now + 3 * DAY),
    resultsAt: new Date(now + 3 * DAY + 30 * MINUTE),
    createdById: admin.id,
  });

  const open = await upsertAuction({
    slug: 'samsung-tv-55-open',
    titleAm: 'ሳምሰንግ 55 ኢንች ቴሌቪዥን',
    titleEn: 'Samsung 55" Smart TV',
    descriptionAm: '4K ስማርት ቴሌቪዥን፣ አዲስ።',
    descriptionEn: '4K smart TV, brand new in box.',
    images: ['auctions/seed/samsung-tv.jpg'],
    retailValueSantim: 6_500_000,
    minBidSantim: 1,
    maxBidSantim: 300_00,
    bidStepSantim: 1,
    entryFeeSantim: 50_00,
    deliveryFeeSantim: 15_000,
    featured: true,
    status: AuctionStatus.OPEN,
    startsAt: new Date(now - 2 * HOUR),
    closesAt: new Date(now + 6 * HOUR),
    resultsAt: new Date(now + 6 * HOUR + 30 * MINUTE),
    createdById: admin.id,
  });

  await upsertAuction({
    slug: 'laptop-giveaway-closed',
    titleAm: 'ላፕቶፕ ውድድር',
    titleEn: 'Laptop auction',
    descriptionAm: 'ዴል ላፕቶፕ፣ 16 ጊባ ራም።',
    descriptionEn: 'Dell laptop, 16 GB RAM.',
    images: ['auctions/seed/laptop.jpg'],
    retailValueSantim: 8_000_000,
    minBidSantim: 1,
    maxBidSantim: 400_00,
    bidStepSantim: 1,
    entryFeeSantim: 100_00,
    deliveryFeeSantim: 10_000,
    featured: false,
    status: AuctionStatus.CLOSED,
    startsAt: new Date(now - 3 * DAY),
    closesAt: new Date(now - 2 * HOUR),
    resultsAt: new Date(now - 1 * HOUR),
    createdById: admin.id,
  });

  process.stdout.write(
    `Seeded: admin ${admin.phone}, users ${abebe.phone} and ${sara.phone}, ` +
      `3 auctions (open one: ${open.slug}).\n` +
      `Passwords are placeholders until B2 adds Argon2id hashing.\n`,
  );
}

type SeedUser = {
  phone: string;
  fullName: string;
  role: Role;
  language: Language;
  dateOfBirth: Date;
};

async function upsertUser(input: SeedUser) {
  const now = new Date();
  return prisma.user.upsert({
    where: { phone: input.phone },
    create: {
      phone: input.phone,
      fullName: input.fullName,
      role: input.role,
      language: input.language,
      dateOfBirth: input.dateOfBirth,
      passwordHash: PLACEHOLDER_PASSWORD_HASH,
      phoneVerifiedAt: now,
      termsVersion: TERMS_VERSION,
      termsAcceptedAt: now,
    },
    update: {
      fullName: input.fullName,
      role: input.role,
      language: input.language,
      dateOfBirth: input.dateOfBirth,
    },
  });
}

type SeedAuction = {
  slug: string;
  titleAm: string;
  titleEn: string;
  descriptionAm: string;
  descriptionEn: string;
  images: string[];
  retailValueSantim: number;
  minBidSantim: number;
  maxBidSantim: number;
  bidStepSantim: number;
  entryFeeSantim: number;
  deliveryFeeSantim: number;
  featured: boolean;
  status: AuctionStatus;
  startsAt: Date;
  closesAt: Date;
  resultsAt: Date;
  createdById: string;
};

async function upsertAuction(input: SeedAuction) {
  const { slug, ...rest } = input;
  return prisma.auction.upsert({
    where: { slug },
    create: { slug, feedbackMode: FeedbackMode.OWN_STATUS, ...rest },
    update: rest,
  });
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (error: unknown) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });
