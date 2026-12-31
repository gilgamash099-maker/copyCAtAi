import crypto from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from './index.ts';
import { cards, priceComps, scanSessions, users } from './schema.ts';
import type { ListingStatus, ScanSource, SortBinId } from '../types.ts';

export interface CardInsertInput {
  playerName: string;
  sport?: string;
  year?: string;
  brand?: string;
  setName?: string;
  cardNumber?: string;
  team?: string;
  parallel?: string;
  serialNumber?: string;
  isRookie?: boolean;
  isAutographed?: boolean;
  isGraded?: boolean;
  grader?: string;
  gradeEstimate?: string;
  conditionScore?: number;
  conditionNotes?: string;
  sortBin?: SortBinId;
  estimatedPriceLow?: number;
  estimatedPriceMid?: number;
  estimatedPriceHigh?: number;
  ebayTitle?: string;
  ebayDescription?: string;
  ebayCategory?: string;
  listingStatus?: ListingStatus;
  scanSource?: ScanSource;
  aiConfidence?: number;
  decisionSummary?: string;
  priceSources?: string;
  thumbnailDataUrl?: string;
}

export async function getOrCreateUser(uid: string, email: string, displayName = '') {
  try {
    const result = await db
      .insert(users)
      .values({ uid, email, displayName })
      .onConflictDoUpdate({
        target: users.uid,
        set: { email, displayName: displayName || sql`${users.displayName}` },
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function updateUserSheetId(uid: string, sheetId: string) {
  try {
    await db
      .update(users)
      .set({ sheetId })
      .where(eq(users.uid, uid));
  } catch (error) {
    console.error('Failed to update user sheetId:', error);
    throw new Error('Database update failed. Please try again later.', { cause: error });
  }
}

export async function getCardsForUid(uid: string) {
  try {
    const rows = await db
      .select({
        card: cards,
      })
      .from(cards)
      .innerJoin(users, eq(cards.userId, users.id))
      .where(eq(users.uid, uid))
      .orderBy(desc(cards.createdAt));
    return rows.map((r) => r.card);
  } catch (error) {
    console.error('Database getCardsForUid failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function insertCardForUserId(userId: number, input: CardInsertInput) {
  try {
    const safeThumb =
      typeof input.thumbnailDataUrl === 'string' && input.thumbnailDataUrl.length < 180_000
        ? input.thumbnailDataUrl
        : '';

    const [inserted] = await db
      .insert(cards)
      .values({
        userId,
        playerName: String(input.playerName || 'Unknown Player').slice(0, 140),
        sport: String(input.sport || 'Baseball').slice(0, 40),
        year: String(input.year || '').slice(0, 16),
        brand: String(input.brand || '').slice(0, 80),
        setName: String(input.setName || '').slice(0, 100),
        cardNumber: String(input.cardNumber || '').slice(0, 40),
        team: String(input.team || '').slice(0, 80),
        parallel: String(input.parallel || 'Base').slice(0, 80),
        serialNumber: String(input.serialNumber || '').slice(0, 40),
        isRookie: Boolean(input.isRookie),
        isAutographed: Boolean(input.isAutographed),
        isGraded: Boolean(input.isGraded),
        grader: String(input.grader || '').slice(0, 40),
        gradeEstimate: String(input.gradeEstimate || 'NM-MT 8').slice(0, 40),
        conditionScore: Number.isFinite(input.conditionScore) ? Number(input.conditionScore) : 3.5,
        conditionNotes: String(input.conditionNotes || '').slice(0, 600),
        sortBin: input.sortBin || 'ebay_singles',
        estimatedPriceLow: Number.isFinite(input.estimatedPriceLow)
          ? Math.max(0, Number(input.estimatedPriceLow))
          : 0,
        estimatedPriceMid: Number.isFinite(input.estimatedPriceMid)
          ? Math.max(0, Number(input.estimatedPriceMid))
          : 0,
        estimatedPriceHigh: Number.isFinite(input.estimatedPriceHigh)
          ? Math.max(0, Number(input.estimatedPriceHigh))
          : 0,
        ebayTitle: String(input.ebayTitle || '').slice(0, 80),
        ebayDescription: String(input.ebayDescription || '').slice(0, 4000),
        ebayCategory: String(input.ebayCategory || '261328').slice(0, 20),
        listingStatus: input.listingStatus || 'draft',
        scanSource: input.scanSource || 'desktop',
        aiConfidence: Number.isFinite(input.aiConfidence) ? Number(input.aiConfidence) : 0.85,
        decisionSummary: String(input.decisionSummary || '').slice(0, 1500),
        priceSources: String(input.priceSources || '[]').slice(0, 3000),
        thumbnailDataUrl: safeThumb,
      })
      .returning();
    return inserted;
  } catch (error) {
    console.error('Database insertCard failed:', error);
    throw new Error('Database insert failed. Please try again later.', { cause: error });
  }
}

export async function updateCardForUid(
  uid: string,
  cardId: number,
  patch: Partial<CardInsertInput>,
) {
  try {
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.uid, uid))
      .limit(1);
    if (!owner) return null;

    const allowed: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.playerName !== undefined) allowed.playerName = String(patch.playerName).slice(0, 140);
    if (patch.sport !== undefined) allowed.sport = String(patch.sport).slice(0, 40);
    if (patch.year !== undefined) allowed.year = String(patch.year).slice(0, 16);
    if (patch.brand !== undefined) allowed.brand = String(patch.brand).slice(0, 80);
    if (patch.setName !== undefined) allowed.setName = String(patch.setName).slice(0, 100);
    if (patch.cardNumber !== undefined) allowed.cardNumber = String(patch.cardNumber).slice(0, 40);
    if (patch.team !== undefined) allowed.team = String(patch.team).slice(0, 80);
    if (patch.parallel !== undefined) allowed.parallel = String(patch.parallel).slice(0, 80);
    if (patch.serialNumber !== undefined) allowed.serialNumber = String(patch.serialNumber).slice(0, 40);
    if (patch.isRookie !== undefined) allowed.isRookie = Boolean(patch.isRookie);
    if (patch.isAutographed !== undefined) allowed.isAutographed = Boolean(patch.isAutographed);
    if (patch.isGraded !== undefined) allowed.isGraded = Boolean(patch.isGraded);
    if (patch.grader !== undefined) allowed.grader = String(patch.grader).slice(0, 40);
    if (patch.gradeEstimate !== undefined) allowed.gradeEstimate = String(patch.gradeEstimate).slice(0, 40);
    if (patch.conditionScore !== undefined) allowed.conditionScore = Number(patch.conditionScore);
    if (patch.conditionNotes !== undefined) allowed.conditionNotes = String(patch.conditionNotes).slice(0, 600);
    if (patch.sortBin !== undefined) allowed.sortBin = patch.sortBin;
    if (patch.estimatedPriceLow !== undefined) allowed.estimatedPriceLow = Math.max(0, Number(patch.estimatedPriceLow));
    if (patch.estimatedPriceMid !== undefined) allowed.estimatedPriceMid = Math.max(0, Number(patch.estimatedPriceMid));
    if (patch.estimatedPriceHigh !== undefined) allowed.estimatedPriceHigh = Math.max(0, Number(patch.estimatedPriceHigh));
    if (patch.ebayTitle !== undefined) allowed.ebayTitle = String(patch.ebayTitle).slice(0, 80);
    if (patch.ebayDescription !== undefined) allowed.ebayDescription = String(patch.ebayDescription).slice(0, 4000);
    if (patch.listingStatus !== undefined) allowed.listingStatus = patch.listingStatus;
    if (patch.priceSources !== undefined) allowed.priceSources = String(patch.priceSources).slice(0, 3000);

    const [updated] = await db
      .update(cards)
      .set(allowed)
      .where(and(eq(cards.id, cardId), eq(cards.userId, owner.id)))
      .returning();
    return updated ?? null;
  } catch (error) {
    console.error('Database updateCard failed:', error);
    throw new Error('Database update failed. Please try again later.', { cause: error });
  }
}

export async function deleteCardForUid(uid: string, cardId: number) {
  try {
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.uid, uid))
      .limit(1);
    if (!owner) return false;
    const deleted = await db
      .delete(cards)
      .where(and(eq(cards.id, cardId), eq(cards.userId, owner.id)))
      .returning({ id: cards.id });
    return deleted.length > 0;
  } catch (error) {
    console.error('Database deleteCard failed:', error);
    throw new Error('Database delete failed. Please try again later.', { cause: error });
  }
}

export async function recordPriceComp(
  uid: string,
  cardId: number,
  data: { priceUsd: number; lowUsd: number; highUsd: number; summary: string; sourcesJson: string },
) {
  try {
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.uid, uid))
      .limit(1);
    if (!owner) return null;

    const [comp] = await db
      .insert(priceComps)
      .values({
        cardId,
        userId: owner.id,
        priceUsd: data.priceUsd,
        lowUsd: data.lowUsd,
        highUsd: data.highUsd,
        summary: data.summary.slice(0, 2000),
        sourcesJson: data.sourcesJson.slice(0, 4000),
      })
      .returning();

    await db
      .update(cards)
      .set({
        estimatedPriceLow: data.lowUsd,
        estimatedPriceMid: data.priceUsd,
        estimatedPriceHigh: data.highUsd,
        priceSources: data.sourcesJson.slice(0, 3000),
        updatedAt: new Date(),
      })
      .where(and(eq(cards.id, cardId), eq(cards.userId, owner.id)));

    return comp;
  } catch (error) {
    console.error('Database recordPriceComp failed:', error);
    throw new Error('Database update failed. Please try again later.', { cause: error });
  }
}

export async function getOrCreateScanSession(uid: string, email: string) {
  try {
    const user = await getOrCreateUser(uid, email);
    const existing = await db
      .select()
      .from(scanSessions)
      .where(and(eq(scanSessions.userId, user.id), eq(scanSessions.isActive, true)))
      .orderBy(desc(scanSessions.createdAt))
      .limit(1);
    if (existing.length > 0) return existing[0];

    const pairCode = `CV-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const [created] = await db
      .insert(scanSessions)
      .values({
        userId: user.id,
        pairCode,
        label: 'Main Sorting Table',
        cardsScanned: 0,
        isActive: true,
      })
      .returning();
    return created;
  } catch (error) {
    console.error('Database getOrCreateScanSession failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function findSessionOwnerByPairCode(pairCode: string) {
  try {
    const rows = await db
      .select({
        session: scanSessions,
        user: users,
      })
      .from(scanSessions)
      .innerJoin(users, eq(scanSessions.userId, users.id))
      .where(and(eq(scanSessions.pairCode, pairCode.trim().toUpperCase()), eq(scanSessions.isActive, true)))
      .limit(1);
    return rows[0] ?? null;
  } catch (error) {
    console.error('Database findSessionOwnerByPairCode failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function incrementSessionScanCount(sessionId: number) {
  try {
    await db
      .update(scanSessions)
      .set({ cardsScanned: sql`${scanSessions.cardsScanned} + 1` })
      .where(eq(scanSessions.id, sessionId));
  } catch (error) {
    console.error('Failed to increment scan session count:', error);
  }
}
