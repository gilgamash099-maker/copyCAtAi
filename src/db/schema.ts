import { relations } from 'drizzle-orm';
import {
  boolean,
  integer,
  pgTable,
  real,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name').default(''),
  sheetId: text('sheet_id').default(''),
  createdAt: timestamp('created_at').defaultNow(),
});

export const cards = pgTable('cards', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  playerName: text('player_name').notNull(),
  sport: text('sport').notNull().default('Baseball'),
  year: text('year').notNull().default(''),
  brand: text('brand').notNull().default(''),
  setName: text('set_name').notNull().default(''),
  cardNumber: text('card_number').notNull().default(''),
  team: text('team').notNull().default(''),
  parallel: text('parallel').notNull().default('Base'),
  serialNumber: text('serial_number').default(''),
  isRookie: boolean('is_rookie').notNull().default(false),
  isAutographed: boolean('is_autographed').notNull().default(false),
  isGraded: boolean('is_graded').notNull().default(false),
  grader: text('grader').default(''),
  gradeEstimate: text('grade_estimate').default('NM-MT 8'),
  conditionScore: real('condition_score').notNull().default(3.5),
  conditionNotes: text('condition_notes').default(''),
  sortBin: text('sort_bin').notNull().default('ebay_singles'),
  estimatedPriceLow: real('estimated_price_low').notNull().default(0),
  estimatedPriceMid: real('estimated_price_mid').notNull().default(0),
  estimatedPriceHigh: real('estimated_price_high').notNull().default(0),
  ebayTitle: text('ebay_title').default(''),
  ebayDescription: text('ebay_description').default(''),
  ebayCategory: text('ebay_category').default('261328'),
  listingStatus: text('listing_status').notNull().default('draft'),
  scanSource: text('scan_source').notNull().default('desktop'),
  aiConfidence: real('ai_confidence').notNull().default(0.85),
  decisionSummary: text('decision_summary').default(''),
  priceSources: text('price_sources').default('[]'),
  thumbnailDataUrl: text('thumbnail_data_url').default(''),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const scanSessions = pgTable('scan_sessions', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  pairCode: text('pair_code').notNull().unique(),
  label: text('label').notNull().default('Main Sorting Table'),
  cardsScanned: integer('cards_scanned').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow(),
});

export const priceComps = pgTable('price_comps', {
  id: serial('id').primaryKey(),
  cardId: integer('card_id')
    .references(() => cards.id, { onDelete: 'cascade' })
    .notNull(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  priceUsd: real('price_usd').notNull().default(0),
  lowUsd: real('low_usd').notNull().default(0),
  highUsd: real('high_usd').notNull().default(0),
  summary: text('summary').notNull().default(''),
  sourcesJson: text('sources_json').notNull().default('[]'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const usersRelations = relations(users, ({ many }) => ({
  cards: many(cards),
  scanSessions: many(scanSessions),
  priceComps: many(priceComps),
}));

export const cardsRelations = relations(cards, ({ one, many }) => ({
  owner: one(users, {
    fields: [cards.userId],
    references: [users.id],
  }),
  priceComps: many(priceComps),
}));

export const scanSessionsRelations = relations(scanSessions, ({ one }) => ({
  owner: one(users, {
    fields: [scanSessions.userId],
    references: [users.id],
  }),
}));

export const priceCompsRelations = relations(priceComps, ({ one }) => ({
  card: one(cards, {
    fields: [priceComps.cardId],
    references: [cards.id],
  }),
  owner: one(users, {
    fields: [priceComps.userId],
    references: [users.id],
  }),
}));
