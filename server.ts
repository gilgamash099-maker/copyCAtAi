import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { URL } from 'node:url';
import dotenv from 'dotenv';
import express, { type Request, type Response } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import { createServer as createViteServer } from 'vite';

import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import { adminAuth } from './src/lib/firebase-admin.ts';
import {
  deleteCardForUid,
  findSessionOwnerByPairCode,
  getCardsForUid,
  getOrCreateScanSession,
  getOrCreateUser,
  incrementSessionScanCount,
  insertCardForUserId,
  recordPriceComp,
  updateCardForUid,
  updateUserSheetId,
} from './src/db/cards.ts';
import type {
  DecisionBreakdown,
  PriceSourceCitation,
  ScanResultPayload,
  SortBinId,
} from './src/types.ts';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

// ── Shared & Dedicated v1beta Gemini Clients ─────────────────────────────────
const aiHeaders = { 'User-Agent': 'aistudio-build' };

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: aiHeaders },
});

const decisionsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: { headers: aiHeaders },
});

const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: { headers: aiHeaders },
});

const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: { headers: aiHeaders },
});

// Track per-user chat interaction IDs server-side so multi-user sessions stay isolated.
const userChatInteractions = new Map<string, string>();

// Track connected sync WebSockets keyed by DB userId
const syncClientsByUserId = new Map<number, Set<WebSocket>>();

function broadcastToUser(userId: number, payload: Record<string, unknown>) {
  const clients = syncClientsByUserId.get(userId);
  if (!clients || clients.size === 0) return;
  const serialized = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) {
      ws.send(serialized);
    }
  }
}

function getApiErrorMessage(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (/API_KEY_INVALID|PERMISSION_DENIED/i.test(raw)) {
    return {
      status: 403,
      message: 'Please verify your Gemini API key in Settings > Secrets.',
    };
  }
  if (/RESOURCE_EXHAUSTED|429/i.test(raw)) {
    return {
      status: 429,
      message: 'Rate limit reached. Please wait a moment and try again.',
    };
  }
  if (/safety|blocked|prohibited/i.test(raw)) {
    return {
      status: 400,
      message: 'The submitted media could not be processed due to safety filtering.',
    };
  }
  return { status: 500, message: raw || 'Upstream AI request failed.' };
}

function stripDataUrlPrefix(dataUrlOrBase64: string): { mimeType: string; data: string } {
  const match = dataUrlOrBase64.match(/^data:([^;]+);base64,([\s\S]+)$/);
  if (match) {
    return { mimeType: match[1], data: match[2].replace(/\s+/g, '') };
  }
  return { mimeType: 'image/jpeg', data: dataUrlOrBase64.replace(/\s+/g, '') };
}

function extractUrlCitations(steps: unknown[] | undefined): PriceSourceCitation[] {
  const seen = new Set<string>();
  const sources: PriceSourceCitation[] = [];
  for (const step of steps ?? []) {
    const s = step as {
      type?: string;
      content?: Array<{
        type?: string;
        annotations?: Array<{ type?: string; url?: string; title?: string }>;
      }>;
    };
    if (s.type === 'model_output' && Array.isArray(s.content)) {
      for (const block of s.content) {
        if (block.type === 'text' && Array.isArray(block.annotations)) {
          for (const ann of block.annotations) {
            if (ann.type === 'url_citation' && ann.url && !seen.has(ann.url)) {
              seen.add(ann.url);
              sources.push({ url: ann.url, title: ann.title });
            }
          }
        }
      }
    }
  }
  return sources.slice(0, 8);
}

const VALID_SORT_BINS: SortBinId[] = [
  'high_value_slab',
  'ebay_singles',
  'team_lot',
  'bulk_common',
];

function sanitizeBin(bin: string | undefined, midPrice: number): SortBinId {
  if (bin && VALID_SORT_BINS.includes(bin as SortBinId)) {
    return bin as SortBinId;
  }
  if (midPrice >= 50) return 'high_value_slab';
  if (midPrice >= 5) return 'ebay_singles';
  if (midPrice >= 1) return 'team_lot';
  return 'bulk_common';
}

const CONDITION_RUBRIC_LABELS = [
  'Poor (1)',
  'Good (2-3)',
  'VG-EX (4-5)',
  'EX-MT (6-7)',
  'NM-MT (8)',
  'Mint / Gem (9-10)',
];

const CARD_IDENTIFICATION_SCHEMA = {
  type: 'object',
  properties: {
    playerName: { type: 'string', description: 'Full athlete name shown on the card.' },
    sport: {
      type: 'string',
      description: 'Sport: Baseball, Basketball, Football, Hockey, Soccer, UFC, or Other.',
    },
    year: { type: 'string', description: 'Release year (e.g. 2023 or 1989).' },
    brand: { type: 'string', description: 'Card manufacturer/brand (e.g. Topps Chrome, Panini Prizm, Bowman).' },
    setName: { type: 'string', description: 'Insert or set name (e.g. Base, Draft Picks, Optic).' },
    cardNumber: { type: 'string', description: 'Card number (e.g. #150 or RC-1).' },
    team: { type: 'string', description: 'Team name shown on the card.' },
    parallel: { type: 'string', description: 'Parallel/refractor variation (e.g. Base, Silver Prizm, Gold /50).' },
    serialNumber: { type: 'string', description: 'Serial stamp if visible (e.g. 12/99), else empty string.' },
    isRookie: { type: 'boolean' },
    isAutographed: { type: 'boolean' },
    isGraded: { type: 'boolean' },
    grader: { type: 'string', description: 'PSA, BGS, SGC, CGC, or empty string if raw.' },
    gradeEstimate: { type: 'string', description: 'Estimated grade (e.g. PSA 10, NM-MT 8, EX-MT 6).' },
    conditionNotes: { type: 'string', description: 'Brief visible notes on corners, edges, centering, surface.' },
    estimatedPriceLow: { type: 'number', description: 'Conservative estimated USD value.' },
    estimatedPriceMid: { type: 'number', description: 'Typical recent sold USD estimate.' },
    estimatedPriceHigh: { type: 'number', description: 'High-end/peak USD estimate.' },
    ebayTitle: { type: 'string', description: 'Optimized eBay listing title max 80 characters.' },
    ebayDescription: { type: 'string', description: 'Concise, professional eBay listing description.' },
    aiConfidence: { type: 'number', description: '0.0 to 1.0 confidence in identification.' },
  },
  required: [
    'playerName',
    'sport',
    'year',
    'brand',
    'cardNumber',
    'team',
    'parallel',
    'isRookie',
    'isAutographed',
    'isGraded',
    'gradeEstimate',
    'estimatedPriceLow',
    'estimatedPriceMid',
    'estimatedPriceHigh',
    'ebayTitle',
    'ebayDescription',
    'aiConfidence',
  ],
};

async function runCardDecisions(
  mimeType: string,
  base64Data: string,
  cardContext: string,
): Promise<DecisionBreakdown | undefined> {
  if (!process.env.GEMINI_API_KEY) return undefined;
  try {
    const decisionResult = await decisionsAi.decisions.create({
      model: 'gemini-decision-2',
      input: [
        { type: 'text', text: `Sports card context: ${cardContext}\n` },
        {
          type: 'image',
          mime_type: mimeType,
          data: base64Data,
          resolution: 'low',
        },
      ],
      questions: {
        is_rookie: {
          type: 'noul',
          instructions: 'Does this sports card appear to be a rookie card (RC logo, rookie badge, or first-year issue)?',
        },
        is_autographed: {
          type: 'noul',
          instructions: 'Does this sports card have an athlete autograph (on-card or sticker auto)?',
        },
        is_graded: {
          type: 'noul',
          instructions: 'Is this sports card sealed inside a professional grading slab (PSA, BGS, SGC, CGC)?',
        },
        ebay_ready: {
          type: 'noul',
          instructions: 'Is this photo clear and well-framed enough to use directly for listing and pricing verification?',
        },
        suggested_bin: {
          type: 'choice',
          instructions: 'Which sorting bin is most appropriate for this card based on collectible appeal and estimated value?',
          criteria: {
            high_value_slab: 'Graded slab, autograph, numbered parallel, star rookie, or likely $50+ value.',
            ebay_singles: 'Individual listable card worth roughly $5 to $49.',
            team_lot: 'Modest card ($1 to $4) best bundled into a team or player lot.',
            bulk_common: 'Standard common base card likely worth under $1.',
          },
        },
        condition_grade: {
          type: 'score',
          instructions: 'Rate the visible physical condition of this card from corners, edges, centering, and surface.',
          criteria: [
            'Poor: heavy creases, rounded corners, staining, or major damage.',
            'Good: noticeable corner wear, creases, or surface scuffs.',
            'VG-EX: moderate edge/corner softening or off-center print.',
            'EX-MT: light corner touches or minor centering imbalance.',
            'NM-MT: sharp corners with minimal wear and strong eye appeal.',
            'Mint or Gem Mint: razor-sharp corners, clean surface, strong centering.',
          ],
        },
      },
    });

    const a = decisionResult.answers;
    if (!a) return undefined;

    const rookieAns = a.is_rookie?.type === 'noul' ? a.is_rookie.noul : 0;
    const autoAns = a.is_autographed?.type === 'noul' ? a.is_autographed.noul : 0;
    const gradedAns = a.is_graded?.type === 'noul' ? a.is_graded.noul : 0;
    const readyAns = a.ebay_ready?.type === 'noul' ? a.ebay_ready.noul : 0.7;
    const binChoice =
      a.suggested_bin?.type === 'choice' ? (a.suggested_bin.choice as SortBinId) : 'ebay_singles';
    const binConf = a.suggested_bin?.type === 'choice' ? a.suggested_bin.confidence : 0.6;
    const condScore = a.condition_grade?.type === 'score' ? a.condition_grade.score : 3.5;
    const roundedIdx = Math.max(0, Math.min(5, Math.round(condScore)));

    return {
      isRookieProb: Number(rookieAns.toFixed(3)),
      isAutoProb: Number(autoAns.toFixed(3)),
      isGradedProb: Number(gradedAns.toFixed(3)),
      ebayReadyProb: Number(readyAns.toFixed(3)),
      suggestedBin: sanitizeBin(binChoice, 10),
      binConfidence: Number(binConf.toFixed(3)),
      conditionScore: Number(condScore.toFixed(2)),
      conditionLabel: CONDITION_RUBRIC_LABELS[roundedIdx],
    };
  } catch (err) {
    console.warn('Decisions API supplemental check failed (continuing):', err);
    return undefined;
  }
}

async function analyzeCardImage(
  imageDataUrl: string,
  fastMode: boolean,
): Promise<ScanResultPayload> {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('Gemini API key is missing on the server.');
  }
  const { mimeType, data } = stripDataUrlPrefix(imageDataUrl);
  const model = fastMode ? 'gemini-3.5-flash-lite' : 'gemini-helium';

  const interaction = await ai.interactions.create({
    model,
    system_instruction:
      'You are an expert sports card authenticator, grader, and eBay pricing analyst. ' +
      'Carefully inspect the card image to identify the player, sport, release year, brand, set name, card number, team, parallel/refractor, serial number, rookie/auto/slab status, and condition. ' +
      'Provide realistic market USD low/mid/high estimates and write a crisp SEO-friendly eBay title (max 80 chars, no emojis) plus a clean eBay listing description.',
    input: [
      { type: 'image', mime_type: mimeType, data },
      {
        type: 'text',
        text: 'Identify this sports card thoroughly and return structured JSON matching the schema. If a detail is unreadable, return an empty string or best estimate.',
      },
    ],
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: CARD_IDENTIFICATION_SCHEMA,
    },
    ...(fastMode ? {} : { generation_config: { thinking_level: 'low' as const } }),
    store: false,
  });

  const text = interaction.output_text?.trim() || '{}';
  const parsed = JSON.parse(text) as Partial<ScanResultPayload>;

  const mid = Number(parsed.estimatedPriceMid) || 0;
  const low = Number(parsed.estimatedPriceLow) || Math.max(0, Number((mid * 0.7).toFixed(2)));
  const high = Number(parsed.estimatedPriceHigh) || Number((mid * 1.35).toFixed(2));
  const summaryCtx = `${parsed.year ?? ''} ${parsed.brand ?? ''} ${parsed.playerName ?? ''} ${parsed.cardNumber ?? ''} ${parsed.parallel ?? ''} est $${mid}`;

  const decision = await runCardDecisions(mimeType, data, summaryCtx);

  const isRookie = decision ? decision.isRookieProb >= 0.6 || Boolean(parsed.isRookie) : Boolean(parsed.isRookie);
  const isAutographed = decision ? decision.isAutoProb >= 0.65 || Boolean(parsed.isAutographed) : Boolean(parsed.isAutographed);
  const isGraded = decision ? decision.isGradedProb >= 0.65 || Boolean(parsed.isGraded) : Boolean(parsed.isGraded);
  const sortBin =
    decision && decision.binConfidence >= 0.55
      ? decision.suggestedBin
      : sanitizeBin(undefined, mid);

  const conditionScore = decision ? decision.conditionScore : 3.5;

  return {
    playerName: parsed.playerName || 'Unknown Player',
    sport: parsed.sport || 'Baseball',
    year: parsed.year || '',
    brand: parsed.brand || '',
    setName: parsed.setName || 'Base',
    cardNumber: parsed.cardNumber || '',
    team: parsed.team || '',
    parallel: parsed.parallel || 'Base',
    serialNumber: parsed.serialNumber || '',
    isRookie,
    isAutographed,
    isGraded,
    grader: parsed.grader || '',
    gradeEstimate: parsed.gradeEstimate || (decision?.conditionLabel ?? 'NM-MT 8'),
    conditionScore,
    conditionNotes: parsed.conditionNotes || '',
    sortBin,
    estimatedPriceLow: low,
    estimatedPriceMid: mid,
    estimatedPriceHigh: high,
    ebayTitle: (parsed.ebayTitle || `${parsed.year ?? ''} ${parsed.brand ?? ''} ${parsed.playerName ?? ''} ${parsed.cardNumber ?? ''}`).trim().slice(0, 80),
    ebayDescription:
      parsed.ebayDescription ||
      `Up for sale: ${parsed.year ?? ''} ${parsed.brand ?? ''} ${parsed.playerName ?? ''} ${parsed.cardNumber ?? ''}. Shipped safely in penny sleeve, top loader, and team bag.`,
    aiConfidence: Number(parsed.aiConfidence) || 0.85,
    decision,
  };
}

function parsePricesFromSearchText(text: string): { low: number; mid: number; high: number } {
  const jsonMatch = text.match(/\{[\s\S]*?"lowUsd"[\s\S]*?"midUsd"[\s\S]*?"highUsd"[\s\S]*?\}/);
  if (jsonMatch) {
    try {
      const obj = JSON.parse(jsonMatch[0]);
      const low = Math.max(0, Number(obj.lowUsd) || 0);
      const mid = Math.max(0, Number(obj.midUsd) || 0);
      const high = Math.max(0, Number(obj.highUsd) || 0);
      if (mid > 0 || high > 0) {
        return {
          low: low || Number((mid * 0.7).toFixed(2)),
          mid: mid || Number(((low + high) / 2).toFixed(2)),
          high: high || Number((mid * 1.4).toFixed(2)),
        };
      }
    } catch {
      // fall through to regex currency extraction
    }
  }
  const matches = Array.from(text.matchAll(/\$\s?(\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?)/g))
    .map((m) => Number(m[1].replace(/,/g, '')))
    .filter((n) => Number.isFinite(n) && n > 0 && n < 250000)
    .sort((a, b) => a - b);

  if (matches.length === 0) return { low: 0, mid: 0, high: 0 };
  const low = matches[0];
  const high = matches[matches.length - 1];
  const mid = matches[Math.floor(matches.length / 2)];
  return {
    low: Number(low.toFixed(2)),
    mid: Number(mid.toFixed(2)),
    high: Number(high.toFixed(2)),
  };
}

async function runPriceLookup(cardDesc: string): Promise<{
  lowUsd: number;
  midUsd: number;
  highUsd: number;
  summary: string;
  ebayTitle: string;
  ebayDescription: string;
  sources: PriceSourceCitation[];
}> {
  const interaction = await ai.interactions.create({
    model: 'gemini-helium',
    tools: [{ type: 'google_search' }],
    system_instruction:
      'You are a sports card pricing specialist. Search the web for recent eBay sold listings, 130point, SportsCardsPro, or PriceCharting sold comps for the exact sports card described. ' +
      'Provide a concise summary of recent sold sales, a suggested eBay listing title (max 80 chars), and a clean eBay listing description. ' +
      'End your response with a single JSON object containing numeric keys lowUsd, midUsd, highUsd, string ebayTitle, and string ebayDescription.',
    input: `Find recent sold price comps on eBay and card marketplaces for: ${cardDesc}. Summarize sold prices clearly and finish with the JSON object.`,
    store: false,
  });

  const text = interaction.output_text || '';
  const sources = extractUrlCitations(interaction.steps as unknown[] | undefined);
  const prices = parsePricesFromSearchText(text);

  let ebayTitle = cardDesc.slice(0, 80);
  let ebayDescription = '';
  const jsonMatch = text.match(/\{[\s\S]*?"lowUsd"[\s\S]*?\}/);
  if (jsonMatch) {
    try {
      const obj = JSON.parse(jsonMatch[0]);
      if (typeof obj.ebayTitle === 'string' && obj.ebayTitle.trim()) {
        ebayTitle = obj.ebayTitle.trim().slice(0, 80);
      }
      if (typeof obj.ebayDescription === 'string' && obj.ebayDescription.trim()) {
        ebayDescription = obj.ebayDescription.trim();
      }
    } catch {
      // keep defaults
    }
  }
  const cleanSummary = text.replace(/```json[\s\S]*?```/g, '').replace(/\{[\s\S]*?"lowUsd"[\s\S]*?\}/, '').trim();

  return {
    lowUsd: prices.low,
    midUsd: prices.mid,
    highUsd: prices.high,
    summary: cleanSummary || 'Price estimate retrieved via live web search.',
    ebayTitle,
    ebayDescription,
    sources,
  };
}

function csvCell(val: unknown): string {
  const s = String(val ?? '').replace(/\r?\n/g, ' ');
  return `"${s.replace(/"/g, '""')}"`;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '25mb' }));

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, hasGeminiKey: Boolean(process.env.GEMINI_API_KEY) });
  });

  // ── User & Card CRUD Routes (Cloud SQL PostgreSQL, Auth Required) ───────────
  app.get('/api/me', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const user = await getOrCreateUser(
        req.user!.uid,
        req.user!.email ?? '',
        (req.user as { name?: string }).name ?? '',
      );
      const session = await getOrCreateScanSession(req.user!.uid, req.user!.email ?? '');
      res.json({ user, session });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load profile' });
    }
  });

  app.post('/api/me/sheet', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const sheetId = String(req.body?.sheetId ?? '').trim().slice(0, 120);
      await updateUserSheetId(req.user!.uid, sheetId);
      res.json({ ok: true, sheetId });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save Sheet ID' });
    }
  });

  app.get('/api/cards', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      await getOrCreateUser(req.user!.uid, req.user!.email ?? '');
      const list = await getCardsForUid(req.user!.uid);
      res.json({ cards: list });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load cards' });
    }
  });

  app.post('/api/cards', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const user = await getOrCreateUser(req.user!.uid, req.user!.email ?? '');
      const card = await insertCardForUserId(user.id, req.body ?? {});
      broadcastToUser(user.id, { type: 'card_added', card });
      res.status(201).json({ card });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save card' });
    }
  });

  app.patch('/api/cards/:id', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const cardId = Number(req.params.id);
      if (!Number.isInteger(cardId) || cardId <= 0) {
        res.status(400).json({ error: 'Invalid card id' });
        return;
      }
      const card = await updateCardForUid(req.user!.uid, cardId, req.body ?? {});
      if (!card) {
        res.status(404).json({ error: 'Card not found' });
        return;
      }
      const user = await getOrCreateUser(req.user!.uid, req.user!.email ?? '');
      broadcastToUser(user.id, { type: 'card_updated', card });
      res.json({ card });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update card' });
    }
  });

  app.delete('/api/cards/:id', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const cardId = Number(req.params.id);
      if (!Number.isInteger(cardId) || cardId <= 0) {
        res.status(400).json({ error: 'Invalid card id' });
        return;
      }
      const ok = await deleteCardForUid(req.user!.uid, cardId);
      if (!ok) {
        res.status(404).json({ error: 'Card not found' });
        return;
      }
      const user = await getOrCreateUser(req.user!.uid, req.user!.email ?? '');
      broadcastToUser(user.id, { type: 'card_deleted', cardId });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete card' });
    }
  });

  app.get('/api/cards/ebay-csv', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const list = await getCardsForUid(req.user!.uid);
      const header = [
        'Action(SiteID=US|Country=US|Currency=USD|Version=1193)',
        'Category',
        'Title',
        'ConditionID',
        'Format',
        'StartPrice',
        'Quantity',
        'Duration',
        'C:Sport',
        'C:Player/Athlete',
        'C:Team',
        'C:Manufacturer',
        'C:Season',
        'C:Card Number',
        'C:Parallel/Variety',
        'C:Features',
        'Description',
        'CustomLabel',
      ].join(',');

      const rows = list.map((c) => {
        const features = [
          c.isRookie ? 'Rookie' : '',
          c.isAutographed ? 'Autograph' : '',
          c.serialNumber ? `Serial Numbered ${c.serialNumber}` : '',
        ]
          .filter(Boolean)
          .join('; ');
        const conditionId = c.isGraded ? '2750' : '4000';
        const price = Math.max(0.99, Number(c.estimatedPriceMid) || 1.99).toFixed(2);
        return [
          csvCell('Draft'),
          csvCell(c.ebayCategory || '261328'),
          csvCell(c.ebayTitle || `${c.year} ${c.brand} ${c.playerName} ${c.cardNumber}`.trim().slice(0, 80)),
          csvCell(conditionId),
          csvCell('FixedPrice'),
          csvCell(price),
          csvCell(1),
          csvCell('GTC'),
          csvCell(c.sport),
          csvCell(c.playerName),
          csvCell(c.team),
          csvCell(c.brand),
          csvCell(c.year),
          csvCell(c.cardNumber),
          csvCell(c.parallel),
          csvCell(features),
          csvCell(c.ebayDescription || `${c.year} ${c.brand} ${c.playerName}. Bin: ${c.sortBin}.`),
          csvCell(`CV-${c.id}-${c.sortBin}`),
        ].join(',');
      });

      const csv = [header, ...rows].join('\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="cardvault-ebay-drafts.csv"');
      res.send(csv);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to generate CSV' });
    }
  });

  // ── Phone Companion Live Link & FTP Drop Routes ─────────────────────────────
  app.get('/api/pair/session', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const session = await getOrCreateScanSession(req.user!.uid, req.user!.email ?? '');
      res.json({ session });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to get session' });
    }
  });

  // Public phone camera upload endpoint gated by active pairCode from owner's QR link
  app.post('/api/pair/scan', async (req: Request, res: Response) => {
    try {
      const pairCode = String(req.body?.pairCode ?? '').trim().toUpperCase();
      const imageDataUrl = String(req.body?.imageDataUrl ?? '');
      const thumbnailDataUrl = String(req.body?.thumbnailDataUrl ?? imageDataUrl.slice(0, 170000));
      const fastMode = Boolean(req.body?.fastMode);

      if (!pairCode || !imageDataUrl) {
        res.status(400).json({ error: 'pairCode and imageDataUrl are required.' });
        return;
      }

      const found = await findSessionOwnerByPairCode(pairCode);
      if (!found) {
        res.status(404).json({ error: 'Invalid or expired phone pairing link.' });
        return;
      }

      broadcastToUser(found.user.id, {
        type: 'scan_status',
        stage: 'identifying',
        message: 'Reading Year, Set & Parallel from phone scan...',
        previewDataUrl: thumbnailDataUrl.length < 180_000 ? thumbnailDataUrl : '',
      });

      const scan = await analyzeCardImage(imageDataUrl, fastMode);

      broadcastToUser(found.user.id, {
        type: 'scan_status',
        stage: 'sorting',
        message: `Identified ${scan.year || ''} ${scan.setName || scan.brand} (${scan.parallel}) — sorting...`.trim(),
      });

      const card = await insertCardForUserId(found.user.id, {
        ...scan,
        scanSource: 'phone_link',
        decisionSummary: scan.decision ? JSON.stringify(scan.decision) : '',
        priceSources: JSON.stringify(scan.priceSources ?? []),
        thumbnailDataUrl: thumbnailDataUrl.length < 180_000 ? thumbnailDataUrl : '',
      });
      await incrementSessionScanCount(found.session.id);

      broadcastToUser(found.user.id, {
        type: 'card_added',
        card,
        source: 'phone_link',
      });
      broadcastToUser(found.user.id, {
        type: 'scan_status',
        stage: 'sorted',
        message: `Sorted ${card.year} ${card.setName || card.brand} · ${card.parallel}`,
        cardId: card.id,
      });

      res.status(201).json({ card, scan });
    } catch (err) {
      const { status, message } = getApiErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  // FTP Watch-Folder batch ingest route (authenticated)
  app.post('/api/pair/ftp-drop', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const files = Array.isArray(req.body?.images) ? req.body.images.slice(0, 12) : [];
      if (files.length === 0) {
        res.status(400).json({ error: 'Provide at least one card image for batch ingest.' });
        return;
      }
      const user = await getOrCreateUser(req.user!.uid, req.user!.email ?? '');
      const results = [];
      for (const item of files) {
        const imageDataUrl = String(item?.imageDataUrl ?? '');
        const thumb = String(item?.thumbnailDataUrl ?? '');
        if (!imageDataUrl) continue;
        const scan = await analyzeCardImage(imageDataUrl, true);
        const card = await insertCardForUserId(user.id, {
          ...scan,
          scanSource: 'ftp_drop',
          decisionSummary: scan.decision ? JSON.stringify(scan.decision) : '',
          priceSources: JSON.stringify(scan.priceSources ?? []),
          thumbnailDataUrl: thumb.length < 180_000 ? thumb : '',
        });
        broadcastToUser(user.id, { type: 'card_added', card, source: 'ftp_drop' });
        results.push(card);
      }
      res.status(201).json({ cards: results, count: results.length });
    } catch (err) {
      const { status, message } = getApiErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  // ── Gemini AI Endpoints (All server-side using GEMINI_API_KEY) ──────────────
  app.post('/api/ai/scan-card', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const imageDataUrl = String(req.body?.imageDataUrl ?? '');
      const fastMode = Boolean(req.body?.fastMode);
      if (!imageDataUrl) {
        res.status(400).json({ error: 'Missing card image data.' });
        return;
      }
      const scan = await analyzeCardImage(imageDataUrl, fastMode);
      res.json({ scan });
    } catch (err) {
      const { status, message } = getApiErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/ai/scan-video', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const videoDataUrl = String(req.body?.videoDataUrl ?? '');
      if (!videoDataUrl) {
        res.status(400).json({ error: 'Missing video data.' });
        return;
      }
      const { mimeType, data } = stripDataUrlPrefix(videoDataUrl);
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        system_instruction:
          'You are a sports card inventory specialist analyzing a short binder/stack video. ' +
          'List every distinct sports card clearly visible in the video with player, year, brand, card number, team, parallel, rookie/auto flags, rough USD estimate, and short eBay title.',
        input: [
          { type: 'video', mime_type: mimeType.startsWith('video/') ? mimeType : 'video/mp4', data },
          {
            type: 'text',
            text: 'Identify all clearly visible sports cards in this video and return a JSON array matching the schema.',
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                playerName: { type: 'string' },
                sport: { type: 'string' },
                year: { type: 'string' },
                brand: { type: 'string' },
                cardNumber: { type: 'string' },
                team: { type: 'string' },
                parallel: { type: 'string' },
                isRookie: { type: 'boolean' },
                isAutographed: { type: 'boolean' },
                estimatedPriceMid: { type: 'number' },
                ebayTitle: { type: 'string' },
              },
              required: ['playerName', 'sport', 'year', 'brand', 'cardNumber', 'estimatedPriceMid'],
            },
          },
        },
        store: false,
      });

      const list = JSON.parse(interaction.output_text?.trim() || '[]') as Array<Record<string, unknown>>;
      const user = await getOrCreateUser(req.user!.uid, req.user!.email ?? '');
      const saved = [];
      if (req.body?.autoSave) {
        for (const item of list.slice(0, 20)) {
          const mid = Number(item.estimatedPriceMid) || 0;
          const card = await insertCardForUserId(user.id, {
            playerName: String(item.playerName || 'Unknown Player'),
            sport: String(item.sport || 'Baseball'),
            year: String(item.year || ''),
            brand: String(item.brand || ''),
            cardNumber: String(item.cardNumber || ''),
            team: String(item.team || ''),
            parallel: String(item.parallel || 'Base'),
            isRookie: Boolean(item.isRookie),
            isAutographed: Boolean(item.isAutographed),
            sortBin: sanitizeBin(undefined, mid),
            estimatedPriceLow: Number((mid * 0.7).toFixed(2)),
            estimatedPriceMid: mid,
            estimatedPriceHigh: Number((mid * 1.35).toFixed(2)),
            ebayTitle: String(item.ebayTitle || `${item.year ?? ''} ${item.brand ?? ''} ${item.playerName ?? ''}`).slice(0, 80),
            scanSource: 'video_scan',
          });
          broadcastToUser(user.id, { type: 'card_added', card, source: 'video_scan' });
          saved.push(card);
        }
      }
      res.json({ detected: list, saved });
    } catch (err) {
      const { status, message } = getApiErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  // Google Search Grounding pricing lookup for real recent eBay sold comps
  app.post('/api/ai/price-comps', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const query = String(req.body?.query ?? '').trim();
      const cardId = req.body?.cardId ? Number(req.body.cardId) : null;
      if (!query) {
        res.status(400).json({ error: 'Card description query is required.' });
        return;
      }
      const result = await runPriceLookup(query);
      if (cardId && Number.isInteger(cardId) && cardId > 0) {
        await recordPriceComp(req.user!.uid, cardId, {
          priceUsd: result.midUsd,
          lowUsd: result.lowUsd,
          highUsd: result.highUsd,
          summary: result.summary,
          sourcesJson: JSON.stringify(result.sources),
        });
      }
      res.json(result);
    } catch (err) {
      const { status, message } = getApiErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  // Deep Thinking analysis (gemini-helium with thinking_level: "high")
  app.post('/api/ai/deep-grade', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const cardDetails = String(req.body?.cardDetails ?? '').trim();
      const imageDataUrl = typeof req.body?.imageDataUrl === 'string' ? req.body.imageDataUrl : '';
      if (!cardDetails && !imageDataUrl) {
        res.status(400).json({ error: 'Provide card details or an image for deep analysis.' });
        return;
      }

      const content: Array<Record<string, unknown>> = [];
      if (imageDataUrl) {
        const { mimeType, data } = stripDataUrlPrefix(imageDataUrl);
        content.push({ type: 'image', mime_type: mimeType, data });
      }
      content.push({
        type: 'text',
        text:
          `Perform a thorough grading ROI and eBay selling strategy analysis for this sports card:\n${cardDetails}\n\n` +
          'Include: (1) estimated centering/corners/edges/surface review, (2) whether to grade with PSA/SGC/BGS vs sell raw (including rough fee break-even), (3) best eBay listing format (Auction vs BIN OBO) and timing strategy, (4) suggested pricing tiers.',
      });

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        system_instruction:
          'You are a veteran sports card submission specialist and auction house advisor. Give clear, practical, structured advice.',
        input: content as Parameters<typeof ai.interactions.create>[0]['input'],
        generation_config: { thinking_level: 'high' },
        store: false,
      });

      res.json({ analysis: interaction.output_text || 'No analysis returned.' });
    } catch (err) {
      const { status, message } = getApiErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  // Multi-turn Collector Copilot Chatbot
  app.post('/api/ai/chat', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const message = String(req.body?.message ?? '').trim();
      const collectionContext = String(req.body?.collectionContext ?? '').slice(0, 3000);
      const reset = Boolean(req.body?.reset);
      const uid = req.user!.uid;

      if (reset) {
        userChatInteractions.delete(uid);
        res.json({ ok: true });
        return;
      }
      if (!message) {
        res.status(400).json({ error: 'Message cannot be empty.' });
        return;
      }

      const prevId = userChatInteractions.get(uid);
      const systemInstruction =
        'You are VaultCopilot, a friendly and knowledgeable sports card sorting, grading, and eBay selling advisor inside CardVault XR. ' +
        'Keep answers actionable and concise. Here is the user’s live collection summary:\n' +
        (collectionContext || 'Collection is currently empty.');

      let interaction;
      try {
        interaction = await ai.interactions.create({
          model: 'gemini-helium',
          input: message,
          system_instruction: systemInstruction,
          ...(prevId ? { previous_interaction_id: prevId } : {}),
        });
      } catch {
        // Fallback cleanly if previous_interaction_id expired
        userChatInteractions.delete(uid);
        interaction = await ai.interactions.create({
          model: 'gemini-helium',
          input: message,
          system_instruction: systemInstruction,
        });
      }

      if (interaction.id) {
        userChatInteractions.set(uid, interaction.id);
      }

      res.json({ reply: interaction.output_text || 'I could not generate a response.' });
    } catch (err) {
      const { status, message } = getApiErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  // Pre-recorded Audio File Transcription (gemini-3.5-transcribe on audioAi v1beta)
  app.post('/api/ai/transcribe', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const audioDataUrl = String(req.body?.audioDataUrl ?? '');
      if (!audioDataUrl) {
        res.status(400).json({ error: 'Audio data is required.' });
        return;
      }
      const { mimeType, data } = stripDataUrlPrefix(audioDataUrl);
      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          {
            type: 'audio',
            data,
            mime_type: mimeType.startsWith('audio/') ? mimeType : 'audio/webm',
          },
          { type: 'text', text: 'Transcribe this audio verbatim.' },
        ],
        store: false,
      });

      res.json({ transcript: interaction.output_text || '' });
    } catch (err) {
      const { status, message } = getApiErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  // ── Vite Middleware (Dev) or Static Dist (Production) ───────────────────────
  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('/{*splat}', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  // ── HTTP + WebSocket Servers ────────────────────────────────────────────────
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (reqUrl.pathname === '/ws/sync' || reqUrl.pathname === '/ws/live') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, reqUrl);
      });
    }
    // Leave other upgrade paths (e.g. Vite) untouched.
  });

  wss.on('connection', async (clientWs: WebSocket, _req: http.IncomingMessage, reqUrl: URL) => {
    // 1. Live card sync socket between Phone Companion & Desktop XR Studio
    if (reqUrl.pathname === '/ws/sync') {
      let registeredUserId: number | null = null;
      const pairCode = reqUrl.searchParams.get('pair');
      const token = reqUrl.searchParams.get('token');

      try {
        if (token) {
          const decoded = await adminAuth.verifyIdToken(token);
          const user = await getOrCreateUser(decoded.uid, decoded.email ?? '');
          registeredUserId = user.id;
        } else if (pairCode) {
          const found = await findSessionOwnerByPairCode(pairCode);
          if (found) registeredUserId = found.user.id;
        }
      } catch (err) {
        console.warn('WS sync auth failed:', err);
      }

      if (!registeredUserId) {
        clientWs.close(1008, 'Unauthorized sync socket');
        return;
      }

      let bucket = syncClientsByUserId.get(registeredUserId);
      if (!bucket) {
        bucket = new Set();
        syncClientsByUserId.set(registeredUserId, bucket);
      }
      bucket.add(clientWs);
      clientWs.send(JSON.stringify({ type: 'sync_connected', ok: true, isPhone: Boolean(pairCode && !token) }));

      const isPhoneClient = Boolean(pairCode && !token);
      if (isPhoneClient) {
        for (const ws of bucket) {
          if (ws !== clientWs && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'phone_status', connected: true, pairCode }));
          }
        }
      }

      clientWs.on('message', (raw, isBinary) => {
        if (registeredUserId === null) return;
        const set = syncClientsByUserId.get(registeredUserId);
        if (!set) return;

        // Fast binary path for live camera preview JPEG frames (no JSON/base64 overhead)
        if (isBinary) {
          const byteLength = Buffer.isBuffer(raw)
            ? raw.length
            : Array.isArray(raw)
              ? raw.reduce((sum, buf) => sum + buf.length, 0)
              : raw.byteLength;
          if (byteLength === 0 || byteLength > 120_000) return;
          for (const ws of set) {
            if (ws !== clientWs && ws.readyState === ws.OPEN && ws.bufferedAmount < 120_000) {
              ws.send(raw, { binary: true });
            }
          }
          return;
        }

        try {
          const msg = JSON.parse(raw.toString()) as {
            type?: string;
            frameDataUrl?: string;
            stage?: string;
            message?: string;
          };

          if (
            msg.type === 'live_frame' &&
            typeof msg.frameDataUrl === 'string' &&
            msg.frameDataUrl.startsWith('data:image/') &&
            msg.frameDataUrl.length < 160_000
          ) {
            const payload = JSON.stringify({
              type: 'live_frame',
              frameDataUrl: msg.frameDataUrl,
            });
            for (const ws of set) {
              if (ws !== clientWs && ws.readyState === ws.OPEN && ws.bufferedAmount < 160_000) {
                ws.send(payload);
              }
            }
          } else if (msg.type === 'scan_status') {
            const payload = JSON.stringify({
              type: 'scan_status',
              stage: String(msg.stage || 'idle').slice(0, 32),
              message: String(msg.message || '').slice(0, 200),
            });
            for (const ws of set) {
              if (ws !== clientWs && ws.readyState === ws.OPEN) ws.send(payload);
            }
          }
        } catch {
          // ignore malformed sync message
        }
      });

      clientWs.on('close', () => {
        if (registeredUserId !== null) {
          const set = syncClientsByUserId.get(registeredUserId);
          set?.delete(clientWs);
          if (isPhoneClient && set) {
            for (const ws of set) {
              if (ws.readyState === ws.OPEN) {
                ws.send(JSON.stringify({ type: 'phone_status', connected: false, pairCode }));
              }
            }
          }
          if (set && set.size === 0) syncClientsByUserId.delete(registeredUserId);
        }
      });
      return;
    }

    // 2. Live API audio bridge (gemini-4-live-translate & gemini-3.5-transcribe-live)
    if (reqUrl.pathname === '/ws/live') {
      const mode = reqUrl.searchParams.get('mode') === 'translate' ? 'translate' : 'transcribe';
      const targetLang = (reqUrl.searchParams.get('lang') || 'es').slice(0, 12);

      if (!process.env.GEMINI_API_KEY) {
        clientWs.send(JSON.stringify({ error: 'Gemini API key is not configured on the server.' }));
        clientWs.close();
        return;
      }

      let liveSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;
      let closed = false;

      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          liveSession?.close();
        } catch {
          // ignore close errors
        }
        try {
          clientWs.close();
        } catch {
          // ignore
        }
      };

      try {
        if (mode === 'translate') {
          liveSession = await liveAi.live.connect({
            model: 'gemini-4-live-translate',
            config: {
              responseModalities: [Modality.AUDIO],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              translationConfig: {
                targetLanguageCode: targetLang,
                echoTargetLanguage: false,
              },
            },
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (clientWs.readyState !== clientWs.OPEN) return;
                const content = message.serverContent;
                if (content?.inputTranscription?.text) {
                  clientWs.send(JSON.stringify({ inputTranscript: content.inputTranscription.text }));
                }
                if (content?.outputTranscription?.text) {
                  clientWs.send(JSON.stringify({ outputTranscript: content.outputTranscription.text }));
                }
                for (const part of content?.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    clientWs.send(JSON.stringify({ audio: part.inlineData.data }));
                  }
                }
                if (content?.interrupted) {
                  clientWs.send(JSON.stringify({ interrupted: true }));
                }
              },
              onerror: (e) => {
                console.error('Live translate error:', e);
                if (clientWs.readyState === clientWs.OPEN) {
                  clientWs.send(JSON.stringify({ error: 'Live translation stream error.' }));
                }
              },
              onclose: () => safeClose(),
            },
          });
        } else {
          liveSession = await liveAi.live.connect({
            model: 'gemini-3.5-transcribe-live',
            config: {
              responseModalities: [Modality.TEXT],
              inputAudioTranscription: {
                languageCodes: [],
              },
            },
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (clientWs.readyState !== clientWs.OPEN) return;
                const content = message.serverContent;
                if (content?.interimInputTranscription?.text) {
                  clientWs.send(
                    JSON.stringify({ interimTranscript: content.interimInputTranscription.text }),
                  );
                }
                if (content?.inputTranscription?.text) {
                  clientWs.send(
                    JSON.stringify({ transcript: content.inputTranscription.text }),
                  );
                }
              },
              onerror: (e) => {
                console.error('Live transcribe error:', e);
                if (clientWs.readyState === clientWs.OPEN) {
                  clientWs.send(JSON.stringify({ error: 'Live transcription stream error.' }));
                }
              },
              onclose: () => safeClose(),
            },
          });
        }

        if (clientWs.readyState === clientWs.OPEN) {
          clientWs.send(JSON.stringify({ ready: true, mode, targetLang }));
        }

        clientWs.on('message', (raw) => {
          if (!liveSession || closed) return;
          try {
            const msg = JSON.parse(raw.toString()) as { audio?: string };
            if (msg.audio) {
              liveSession.sendRealtimeInput({
                audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
              });
            }
          } catch {
            // ignore malformed frame
          }
        });

        clientWs.on('close', safeClose);
        clientWs.on('error', safeClose);
      } catch (err) {
        console.error('Failed to connect Gemini Live session:', err);
        if (clientWs.readyState === clientWs.OPEN) {
          clientWs.send(JSON.stringify({ error: 'Could not start live audio session.' }));
        }
        safeClose();
      }
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`CardVault XR server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
