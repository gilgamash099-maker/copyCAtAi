export type SortBinId =
  | 'high_value_slab'
  | 'ebay_singles'
  | 'team_lot'
  | 'bulk_common';

export type ListingStatus = 'draft' | 'ready' | 'listed' | 'sold';

export type ScanSource =
  | 'desktop'
  | 'phone_link'
  | 'ftp_drop'
  | 'video_scan'
  | 'manual';

export interface PriceSourceCitation {
  url: string;
  title?: string;
}

export interface DecisionBreakdown {
  isRookieProb: number;
  isAutoProb: number;
  isGradedProb: number;
  ebayReadyProb: number;
  suggestedBin: SortBinId;
  binConfidence: number;
  conditionScore: number; // 0 to 5
  conditionLabel: string;
}

export interface SportsCard {
  id: number;
  userId: number;
  playerName: string;
  sport: string;
  year: string;
  brand: string;
  setName: string;
  cardNumber: string;
  team: string;
  parallel: string;
  serialNumber: string;
  isRookie: boolean;
  isAutographed: boolean;
  isGraded: boolean;
  grader: string;
  gradeEstimate: string;
  conditionScore: number;
  conditionNotes: string;
  sortBin: SortBinId;
  estimatedPriceLow: number;
  estimatedPriceMid: number;
  estimatedPriceHigh: number;
  ebayTitle: string;
  ebayDescription: string;
  ebayCategory: string;
  listingStatus: ListingStatus;
  scanSource: ScanSource;
  aiConfidence: number;
  decisionSummary: string;
  priceSources: string;
  thumbnailDataUrl: string;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface ScanResultPayload {
  playerName: string;
  sport: string;
  year: string;
  brand: string;
  setName: string;
  cardNumber: string;
  team: string;
  parallel: string;
  serialNumber: string;
  isRookie: boolean;
  isAutographed: boolean;
  isGraded: boolean;
  grader: string;
  gradeEstimate: string;
  conditionScore: number;
  conditionNotes: string;
  sortBin: SortBinId;
  estimatedPriceLow: number;
  estimatedPriceMid: number;
  estimatedPriceHigh: number;
  ebayTitle: string;
  ebayDescription: string;
  aiConfidence: number;
  decision?: DecisionBreakdown;
  priceSources?: PriceSourceCitation[];
}

export interface ScanSessionInfo {
  id: number;
  pairCode: string;
  label: string;
  cardsScanned: number;
  isActive: boolean;
  createdAt?: string | null;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
}

export const SORT_BIN_META: Record<
  SortBinId,
  { label: string; shortLabel: string; color: string; hex: number; description: string }
> = {
  high_value_slab: {
    label: 'High-Value Slab',
    shortLabel: 'Vault Slab',
    color: '#d4af37',
    hex: 0xd4af37,
    description: 'Graded, autos, SP/rookies $50+',
  },
  ebay_singles: {
    label: 'eBay Singles',
    shortLabel: 'Singles',
    color: '#38bdf8',
    hex: 0x38bdf8,
    description: 'Individual listings $5–$49',
  },
  team_lot: {
    label: 'Team Lot',
    shortLabel: 'Team Lot',
    color: '#a78bfa',
    hex: 0xa78bfa,
    description: 'Bundle by team or player ($1–$4)',
  },
  bulk_common: {
    label: 'Bulk / Common',
    shortLabel: 'Bulk',
    color: '#94a3b8',
    hex: 0x94a3b8,
    description: 'Base cards under $1 value',
  },
};

export const CONDITION_LABELS = [
  'Poor (1)',
  'Good (2-3)',
  'VG-EX (4-5)',
  'EX-MT (6-7)',
  'NM-MT (8)',
  'Mint / Gem (9-10)',
];

export const EBAY_SPORTS_CATEGORIES: Record<string, string> = {
  Baseball: '261328',
  Basketball: '261328',
  Football: '261328',
  Hockey: '261328',
  Soccer: '261328',
  UFC: '261328',
  Other: '261328',
};
