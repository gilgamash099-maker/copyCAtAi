import QRCode from 'qrcode';
import type { User } from 'firebase/auth';
import {
  authFetch,
  getWorkspaceAccessToken,
  googleSignIn,
  initAuth,
  logOut,
} from '../lib/firebase.ts';
import {
  createBuyerOfferForm,
  createCardInventorySheet,
  fetchFormResponses,
  listUserForms,
  listUserSpreadsheets,
  syncCardsToExistingSheet,
  type DriveFileSummary,
  type FormResponseRow,
} from '../services/workspaceService.ts';
import { LiveAudioClient } from '../services/liveAudioService.ts';
import type { CardVaultScene } from '../scene/CardVaultScene.ts';
import type {
  ChatMessage,
  PriceSourceCitation,
  ScanResultPayload,
  ScanSessionInfo,
  SortBinId,
  SportsCard,
} from '../types.ts';
import { SORT_BIN_META } from '../types.ts';

type ViewMode = 'host' | 'vault3d';
type DrawerKind = 'none' | 'phone' | 'vault' | 'workspace' | 'voice' | 'inspect';
type ScanStage = 'idle' | 'capturing' | 'identifying' | 'sorting' | 'sorted';

const BIN_ORDER: SortBinId[] = [
  'high_value_slab',
  'ebay_singles',
  'team_lot',
  'bulk_common',
];

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSetLabel(card: Pick<SportsCard, 'brand' | 'setName' | 'sport'>): string {
  const brand = (card.brand || '').trim();
  const set = (card.setName || '').trim();
  if (brand && set && set.toLowerCase() !== 'base' && !brand.toLowerCase().includes(set.toLowerCase())) {
    return `${brand} ${set}`;
  }
  return brand || set || card.sport || 'Sports Card';
}

function formatSimpleDesc(card: Pick<SportsCard, 'playerName' | 'team' | 'cardNumber' | 'isRookie' | 'isAutographed' | 'serialNumber'>): string {
  const parts: string[] = [];
  parts.push(card.playerName || 'Unknown Player');
  if (card.isRookie) parts.push('RC');
  if (card.isAutographed) parts.push('AUTO');
  if (card.cardNumber) parts.push(`#${card.cardNumber}`);
  if (card.serialNumber) parts.push(`(${card.serialNumber})`);
  if (card.team) parts.push(`· ${card.team}`);
  return parts.join(' ');
}

function makeThumbnail(dataUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 360 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', 0.72));
    };
    img.onerror = () => resolve('');
    img.src = dataUrl;
  });
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(typeof r.result === 'string' ? r.result : '');
    r.onerror = () => reject(new Error('Failed to read file.'));
    r.readAsDataURL(file);
  });
}

function renderGoogleSignInIcon(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="20" height="20">
    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
  </svg>`;
}

export class VaultAppController {
  private container: HTMLElement;
  private scene: CardVaultScene;

  private isCheckingAuth = true;
  private user: User | null = null;
  private authNotice = '';
  private isLoggingIn = false;

  private cards: SportsCard[] = [];
  private session: ScanSessionInfo | null = null;
  private savedSheetId = '';
  private syncWs: WebSocket | null = null;
  private liveAudio = new LiveAudioClient();

  private viewMode: ViewMode = 'host';
  private activeDrawer: DrawerKind = 'none';
  private inspectedCardId: number | null = null;
  private filterBin: SortBinId | 'all' = 'all';
  private searchQuery = '';

  // Live Hosting State
  private phoneConnected = false;
  private livePhoneFrame = '';
  private liveFrameObjectUrl = '';
  private scanStage: ScanStage = 'idle';
  private scanStatusMsg = 'Waiting for phone camera stream, local camera, or card photo.';
  private cameraStream: MediaStream | null = null;
  private fastMode = true;
  private scanning = false;
  private priceCompSummary = '';
  private priceCompSources: PriceSourceCitation[] = [];
  private deepGradeAnalysis = '';

  // Phone QR cache
  private qrDataUrl = '';
  private phoneLinkUrl = '';
  private ftpStatus = '';

  // Google Workspace state
  private driveSheets: DriveFileSummary[] = [];
  private driveForms: DriveFileSummary[] = [];
  private selectedSheetId = '';
  private selectedFormId = '';
  private formResponses: FormResponseRow[] = [];
  private formMetaTitle = '';
  private formResponderUri = '';
  private workspaceBusy = false;
  private workspaceNotice = '';

  // Voice & Copilot state
  private chatHistory: ChatMessage[] = [];
  private chatBusy = false;
  private liveMode: 'idle' | 'transcribe' | 'translate' = 'idle';
  private liveTranscript = '';
  private translateTargetLang = 'es';
  private translateInputLog = '';
  private translateOutputLog = '';

  // Toast & Confirm Modal
  private toastTimer: number | null = null;
  private toastMsg = '';
  private modal: {
    title: string;
    body: string;
    confirmLabel: string;
    onConfirm: () => Promise<void> | void;
  } | null = null;

  constructor(container: HTMLElement, scene: CardVaultScene) {
    this.container = container;
    this.scene = scene;

    this.scene.onBinSelected = (binId) => {
      this.filterBin = binId;
      this.activeDrawer = 'vault';
      this.render();
      this.showToast(`Opened ${SORT_BIN_META[binId].label}`);
    };
    this.scene.onCardSelected = (card) => {
      this.inspectedCardId = card.id;
      this.scene.focusCard(card.id);
      this.activeDrawer = 'inspect';
      this.render();
    };

    initAuth(
      (signedInUser) => {
        this.user = signedInUser;
        this.isCheckingAuth = false;
        this.authNotice = '';
        void this.bootstrapUserData();
        this.render();
      },
      () => {
        this.teardownSession();
        this.user = null;
        this.isCheckingAuth = false;
        this.render();
      },
    );

    this.render();
  }

  private revokeLiveFrameUrl() {
    if (this.liveFrameObjectUrl) {
      URL.revokeObjectURL(this.liveFrameObjectUrl);
      this.liveFrameObjectUrl = '';
    }
  }

  private applyLiveFrameBlob(blob: Blob) {
    const nextUrl = URL.createObjectURL(blob);
    const prevUrl = this.liveFrameObjectUrl;
    const wasConnected = this.phoneConnected;
    this.phoneConnected = true;
    this.liveFrameObjectUrl = nextUrl;

    const img = this.container.querySelector('#cv-host-live-img') as HTMLImageElement | null;
    if (img && img.tagName === 'IMG' && wasConnected) {
      img.onload = () => {
        if (prevUrl && prevUrl !== this.liveFrameObjectUrl) {
          URL.revokeObjectURL(prevUrl);
        }
      };
      img.onerror = () => {
        if (prevUrl && prevUrl !== this.liveFrameObjectUrl) {
          URL.revokeObjectURL(prevUrl);
        }
      };
      img.src = nextUrl;
      // Fallback revoke in case the image is replaced before onload fires
      if (prevUrl && prevUrl !== nextUrl) {
        window.setTimeout(() => {
          if (this.liveFrameObjectUrl !== prevUrl) URL.revokeObjectURL(prevUrl);
        }, 250);
      }
    } else if (!wasConnected || (this.viewMode === 'host' && !this.cameraStream && !img)) {
      if (prevUrl && prevUrl !== nextUrl) URL.revokeObjectURL(prevUrl);
      this.render();
    } else if (prevUrl && prevUrl !== nextUrl) {
      URL.revokeObjectURL(prevUrl);
    }
  }

  private teardownSession() {
    this.stopCamera();
    this.liveAudio.stop();
    this.liveMode = 'idle';
    if (this.syncWs) {
      this.syncWs.close();
      this.syncWs = null;
    }
    this.cards = [];
    this.session = null;
    this.phoneConnected = false;
    this.livePhoneFrame = '';
    this.revokeLiveFrameUrl();
    this.scene.syncCards([]);
    this.scene.setStatus('Sign in to host live scans');
  }

  private showToast(msg: string) {
    this.toastMsg = msg;
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.render();
    this.toastTimer = window.setTimeout(() => {
      this.toastMsg = '';
      this.render();
    }, 3400);
  }

  private async bootstrapUserData() {
    if (!this.user) return;
    try {
      const [meRes, cardsRes] = await Promise.all([
        authFetch('/api/me'),
        authFetch('/api/cards'),
      ]);
      if (meRes.ok) {
        const me = (await meRes.json()) as {
          user?: { sheetId?: string };
          session?: ScanSessionInfo;
        };
        this.savedSheetId = me.user?.sheetId || '';
        this.selectedSheetId = this.savedSheetId;
        this.session = me.session || null;
        if (this.session?.pairCode) {
          this.phoneLinkUrl = `${window.location.origin}/?mode=phone&pair=${encodeURIComponent(this.session.pairCode)}`;
          this.qrDataUrl = await QRCode.toDataURL(this.phoneLinkUrl, {
            width: 240,
            margin: 1,
            color: { dark: '#090c12', light: '#f8fafc' },
          });
        }
      }
      if (cardsRes.ok) {
        const data = (await cardsRes.json()) as { cards?: SportsCard[] };
        this.cards = data.cards || [];
        this.scene.syncCards(this.cards);
      }
      this.scene.setStatus(
        this.session ? `Live host ready · ${this.session.pairCode}` : 'Vault connected',
      );
      await this.connectSyncSocket();
      this.render();
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : 'Failed to load vault data.');
    }
  }

  private async connectSyncSocket() {
    if (!this.user) return;
    if (this.syncWs) {
      this.syncWs.close();
      this.syncWs = null;
    }
    try {
      const token = await this.user.getIdToken();
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${location.host}/ws/sync?token=${encodeURIComponent(token)}`);
      ws.binaryType = 'blob';
      this.syncWs = ws;
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') {
          if (ev.data instanceof Blob) {
            this.applyLiveFrameBlob(ev.data);
          } else if (ev.data instanceof ArrayBuffer) {
            this.applyLiveFrameBlob(new Blob([ev.data], { type: 'image/jpeg' }));
          }
          return;
        }
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            card?: SportsCard;
            cardId?: number;
            source?: string;
            connected?: boolean;
            frameDataUrl?: string;
            stage?: ScanStage;
            message?: string;
            previewDataUrl?: string;
          };
          if (msg.type === 'phone_status') {
            this.phoneConnected = Boolean(msg.connected);
            if (!this.phoneConnected) {
              this.livePhoneFrame = '';
              this.revokeLiveFrameUrl();
            }
            this.scanStatusMsg = this.phoneConnected
              ? 'Phone camera connected live — ready to scan.'
              : 'Phone disconnected.';
            this.render();
          } else if (msg.type === 'live_frame' && msg.frameDataUrl) {
            this.phoneConnected = true;
            this.livePhoneFrame = msg.frameDataUrl;
            this.revokeLiveFrameUrl();
            // Fast DOM image update without full re-render flicker
            const img = this.container.querySelector('#cv-host-live-img') as HTMLImageElement | null;
            if (img && img.tagName === 'IMG') {
              img.src = msg.frameDataUrl;
            } else {
              this.render();
            }
          } else if (msg.type === 'scan_status') {
            this.scanStage = msg.stage || 'idle';
            if (msg.message) this.scanStatusMsg = msg.message;
            if (msg.previewDataUrl) {
              this.revokeLiveFrameUrl();
              this.livePhoneFrame = msg.previewDataUrl;
            }
            this.render();
          } else if (msg.type === 'card_added' && msg.card) {
            if (!this.cards.some((c) => c.id === msg.card!.id)) {
              this.cards.unshift(msg.card);
              this.scene.syncCards(this.cards, msg.card.id);
              this.scanStage = 'sorted';
              this.scanStatusMsg = `Sorted ${msg.card.year || ''} ${formatSetLabel(msg.card)} · ${msg.card.parallel || 'Base'} → ${SORT_BIN_META[msg.card.sortBin].label}`.trim();
              this.showToast(`Sorted: ${msg.card.year || ''} ${formatSetLabel(msg.card)} · ${msg.card.parallel || 'Base'}`);
            }
          } else if (msg.type === 'card_updated' && msg.card) {
            this.cards = this.cards.map((c) => (c.id === msg.card!.id ? msg.card! : c));
            this.scene.syncCards(this.cards, msg.card.id);
            this.render();
          } else if (msg.type === 'card_deleted' && msg.cardId) {
            this.cards = this.cards.filter((c) => c.id !== msg.cardId);
            this.scene.syncCards(this.cards);
            this.render();
          }
        } catch {
          // ignore invalid frame
        }
      };
    } catch {
      // non-fatal
    }
  }

  private async handleSignIn() {
    this.isLoggingIn = true;
    this.authNotice = '';
    this.render();
    try {
      await googleSignIn();
    } catch (err) {
      this.authNotice =
        err instanceof Error
          ? `Sign-in could not complete: ${err.message}`
          : 'Sign-in was cancelled or blocked. Please allow pop-ups and try again.';
    } finally {
      this.isLoggingIn = false;
      this.render();
    }
  }

  private async startCamera() {
    this.stopCamera();
    try {
      this.cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      this.scanStatusMsg = 'Local camera active — click Capture & Sort to identify a card.';
      this.render();
      const vid = this.container.querySelector('#cv-cam-video') as HTMLVideoElement | null;
      if (vid) vid.srcObject = this.cameraStream;
    } catch {
      this.showToast('Camera unavailable — pair your phone QR or upload a card photo.');
    }
  }

  private stopCamera() {
    if (this.cameraStream) {
      for (const track of this.cameraStream.getTracks()) track.stop();
      this.cameraStream = null;
    }
  }

  // Host-side live scan: identifies AND auto-saves straight into the live sorting feed & bin!
  private async hostScanAndSort(dataUrl: string) {
    if (this.scanning) return;
    this.scanning = true;
    this.scanStage = 'identifying';
    this.scanStatusMsg = 'Reading Year, Set & Parallel from card...';
    const thumb = await makeThumbnail(dataUrl);
    if (!this.cameraStream) this.livePhoneFrame = thumb || dataUrl;
    this.render();

    try {
      const scanRes = await authFetch('/api/ai/scan-card', {
        method: 'POST',
        body: JSON.stringify({ imageDataUrl: dataUrl, fastMode: this.fastMode }),
      });
      const scanJson = (await scanRes.json()) as { scan?: ScanResultPayload; error?: string };
      if (!scanRes.ok || !scanJson.scan) throw new Error(scanJson.error || 'Scan failed.');
      const scan = scanJson.scan;

      this.scanStage = 'sorting';
      this.scanStatusMsg = `Found ${scan.year || ''} ${formatSetLabel(scan)} · ${scan.parallel || 'Base'} — assigning bin...`.trim();
      this.render();

      const saveRes = await authFetch('/api/cards', {
        method: 'POST',
        body: JSON.stringify({
          ...scan,
          scanSource: 'desktop',
          decisionSummary: scan.decision ? JSON.stringify(scan.decision) : '',
          priceSources: '[]',
          thumbnailDataUrl: thumb,
        }),
      });
      const saveJson = (await saveRes.json()) as { card?: SportsCard; error?: string };
      if (!saveRes.ok || !saveJson.card) throw new Error(saveJson.error || 'Save failed.');

      if (!this.cards.some((c) => c.id === saveJson.card!.id)) {
        this.cards.unshift(saveJson.card);
      }
      this.scene.syncCards(this.cards, saveJson.card.id);
      this.scanStage = 'sorted';
      this.scanStatusMsg = `Sorted ${saveJson.card.year || ''} ${formatSetLabel(saveJson.card)} · ${saveJson.card.parallel || 'Base'} → ${SORT_BIN_META[saveJson.card.sortBin].label}`.trim();
      this.showToast(this.scanStatusMsg);
    } catch (err) {
      this.scanStage = 'idle';
      this.scanStatusMsg = err instanceof Error ? err.message : 'Scan failed.';
      this.showToast(this.scanStatusMsg);
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async runLivePriceSearch(card: SportsCard) {
    this.scanning = true;
    this.priceCompSummary = '';
    this.priceCompSources = [];
    this.render();
    try {
      const q = `${card.year} ${formatSetLabel(card)} ${card.playerName} ${card.cardNumber ? `#${card.cardNumber}` : ''} ${card.parallel}`.trim();
      const res = await authFetch('/api/ai/price-comps', {
        method: 'POST',
        body: JSON.stringify({ query: q, cardId: card.id }),
      });
      const json = (await res.json()) as {
        lowUsd?: number;
        midUsd?: number;
        highUsd?: number;
        summary?: string;
        ebayTitle?: string;
        ebayDescription?: string;
        sources?: PriceSourceCitation[];
        error?: string;
      };
      if (!res.ok) throw new Error(json.error || 'Pricing lookup failed.');
      this.priceCompSummary = json.summary || '';
      this.priceCompSources = json.sources || [];
      if ((json.midUsd ?? 0) > 0) {
        card.estimatedPriceLow = json.lowUsd ?? card.estimatedPriceLow;
        card.estimatedPriceMid = json.midUsd ?? card.estimatedPriceMid;
        card.estimatedPriceHigh = json.highUsd ?? card.estimatedPriceHigh;
        if (json.ebayTitle) card.ebayTitle = json.ebayTitle;
        if (json.ebayDescription) card.ebayDescription = json.ebayDescription;
        card.priceSources = JSON.stringify(this.priceCompSources);
        this.scene.syncCards(this.cards, card.id);
      }
      this.showToast(`Live comps updated: $${Number(json.midUsd || 0).toFixed(2)}`);
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : 'Price lookup failed.');
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async runDeepGradeAnalysis(card: SportsCard) {
    this.scanning = true;
    this.deepGradeAnalysis = '';
    this.render();
    try {
      const details = `${card.year} ${formatSetLabel(card)} ${card.playerName} #${card.cardNumber} Parallel:${card.parallel} RC:${card.isRookie} Auto:${card.isAutographed} Est Mid:$${card.estimatedPriceMid}`;
      const res = await authFetch('/api/ai/deep-grade', {
        method: 'POST',
        body: JSON.stringify({ cardDetails: details, imageDataUrl: card.thumbnailDataUrl || '' }),
      });
      const json = (await res.json()) as { analysis?: string; error?: string };
      if (!res.ok) throw new Error(json.error || 'Analysis failed.');
      this.deepGradeAnalysis = json.analysis || '';
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : 'Deep analysis failed.');
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async handleVideoUpload(file: File) {
    if (file.size > 18 * 1024 * 1024) {
      this.showToast('Please select a short video clip under 18 MB.');
      return;
    }
    this.scanning = true;
    this.scanStage = 'identifying';
    this.scanStatusMsg = 'Analyzing video pan for multiple cards...';
    this.render();
    try {
      const videoDataUrl = await readFileAsDataUrl(file);
      const res = await authFetch('/api/ai/scan-video', {
        method: 'POST',
        body: JSON.stringify({ videoDataUrl, autoSave: true }),
      });
      const json = (await res.json()) as { saved?: SportsCard[]; error?: string };
      if (!res.ok) throw new Error(json.error || 'Video scan failed.');
      const added = json.saved || [];
      for (const c of added) {
        if (!this.cards.some((existing) => existing.id === c.id)) this.cards.unshift(c);
      }
      this.scene.syncCards(this.cards);
      this.scanStage = 'sorted';
      this.scanStatusMsg = `Video pan logged ${added.length} card(s) into sorting bins.`;
      this.showToast(this.scanStatusMsg);
    } catch (err) {
      this.scanStage = 'idle';
      this.scanStatusMsg = err instanceof Error ? err.message : 'Video scan failed.';
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async handleFtpBatchUpload(files: FileList) {
    const list = Array.from(files).slice(0, 10);
    if (list.length === 0) return;
    this.ftpStatus = `Processing ${list.length} card image(s)...`;
    this.scanStage = 'identifying';
    this.scanStatusMsg = `Batch sorting ${list.length} card(s)...`;
    this.render();
    try {
      const images = await Promise.all(
        list.map(async (f) => {
          const dataUrl = await readFileAsDataUrl(f);
          const thumb = await makeThumbnail(dataUrl);
          return { imageDataUrl: dataUrl, thumbnailDataUrl: thumb };
        }),
      );
      const res = await authFetch('/api/pair/ftp-drop', {
        method: 'POST',
        body: JSON.stringify({ images }),
      });
      const json = (await res.json()) as { count?: number; error?: string };
      if (!res.ok) throw new Error(json.error || 'Batch ingest failed.');
      this.ftpStatus = `Sorted ${json.count ?? 0} card(s) into your live bins.`;
      this.scanStage = 'sorted';
      this.scanStatusMsg = this.ftpStatus;
      this.showToast(this.ftpStatus);
    } catch (err) {
      this.ftpStatus = err instanceof Error ? err.message : 'Batch ingest failed.';
      this.scanStage = 'idle';
    } finally {
      this.render();
    }
  }

  private async downloadEbayCsv() {
    try {
      const res = await authFetch('/api/cards/ebay-csv');
      if (!res.ok) throw new Error('Could not export CSV.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'cardvault-ebay-drafts.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      this.showToast('Downloaded eBay Seller Hub CSV drafts');
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : 'Export failed.');
    }
  }

  private async requireWorkspaceToken(): Promise<string | null> {
    const existing = getWorkspaceAccessToken();
    if (existing) return existing;
    this.workspaceNotice = 'Please sign out and sign back in with Google to refresh Sheets & Forms permission.';
    this.render();
    return null;
  }

  private async loadDriveFiles() {
    const token = await this.requireWorkspaceToken();
    if (!token) return;
    this.workspaceBusy = true;
    this.workspaceNotice = 'Loading your Google Sheets & Forms...';
    this.render();
    try {
      const [sheets, forms] = await Promise.all([
        listUserSpreadsheets(token),
        listUserForms(token),
      ]);
      this.driveSheets = sheets;
      this.driveForms = forms;
      if (!this.selectedSheetId && sheets[0]) this.selectedSheetId = sheets[0].id;
      if (!this.selectedFormId && forms[0]) this.selectedFormId = forms[0].id;
      this.workspaceNotice = `Found ${sheets.length} spreadsheet(s) and ${forms.length} form(s).`;
    } catch (err) {
      this.workspaceNotice = err instanceof Error ? err.message : 'Could not load Drive files.';
    } finally {
      this.workspaceBusy = false;
      this.render();
    }
  }

  private async createNewSheetExport() {
    const token = await this.requireWorkspaceToken();
    if (!token) return;
    this.workspaceBusy = true;
    this.workspaceNotice = 'Creating Google Sheet...';
    this.render();
    try {
      const title = `CardVault XR Inventory — ${new Date().toLocaleDateString()}`;
      const res = await createCardInventorySheet(token, title, this.cards);
      this.savedSheetId = res.spreadsheetId;
      this.selectedSheetId = res.spreadsheetId;
      await authFetch('/api/me/sheet', {
        method: 'POST',
        body: JSON.stringify({ sheetId: res.spreadsheetId }),
      });
      this.workspaceNotice = `Created sheet with ${res.rowsWritten} row(s).`;
      this.showToast('Google Sheet created and synced!');
      await this.loadDriveFiles();
    } catch (err) {
      this.workspaceNotice = err instanceof Error ? err.message : 'Sheet creation failed.';
    } finally {
      this.workspaceBusy = false;
      this.render();
    }
  }

  private promptSyncExistingSheet() {
    if (!this.selectedSheetId) {
      this.showToast('Select a Google Sheet first.');
      return;
    }
    const chosen = this.driveSheets.find((s) => s.id === this.selectedSheetId);
    this.modal = {
      title: 'Overwrite Google Sheet?',
      body: `This will replace all existing rows in "${chosen?.name || this.selectedSheetId}" with your ${this.cards.length} current CardVault XR card(s).`,
      confirmLabel: 'Confirm Sync',
      onConfirm: async () => {
        const token = await this.requireWorkspaceToken();
        if (!token) return;
        this.workspaceBusy = true;
        this.render();
        try {
          const out = await syncCardsToExistingSheet(token, this.selectedSheetId, this.cards);
          this.workspaceNotice = `Synced ${out.rowsWritten} card(s) to tab "${out.sheetTab}".`;
          this.showToast('Google Sheet updated!');
        } catch (err) {
          this.workspaceNotice = err instanceof Error ? err.message : 'Sheet sync failed.';
        } finally {
          this.workspaceBusy = false;
          this.render();
        }
      },
    };
    this.render();
  }

  private async createOfferForm() {
    const token = await this.requireWorkspaceToken();
    if (!token) return;
    this.workspaceBusy = true;
    this.workspaceNotice = 'Creating Buyer Offer Google Form...';
    this.render();
    try {
      const title = `CardVault XR Buyer Offers — ${new Date().toLocaleDateString()}`;
      const topCards = [...this.cards]
        .sort((a, b) => Number(b.estimatedPriceMid) - Number(a.estimatedPriceMid))
        .slice(0, 12);
      const created = await createBuyerOfferForm(token, title, topCards);
      this.selectedFormId = created.formId;
      this.formResponderUri = created.responderUri;
      this.workspaceNotice = 'Buyer Offer Form created!';
      this.showToast('Google Form created!');
      await this.loadDriveFiles();
    } catch (err) {
      this.workspaceNotice = err instanceof Error ? err.message : 'Form creation failed.';
    } finally {
      this.workspaceBusy = false;
      this.render();
    }
  }

  private async loadSelectedFormResponses() {
    const token = await this.requireWorkspaceToken();
    if (!token || !this.selectedFormId) return;
    this.workspaceBusy = true;
    this.workspaceNotice = 'Loading form responses...';
    this.render();
    try {
      const data = await fetchFormResponses(token, this.selectedFormId);
      this.formMetaTitle = data.title;
      this.formResponderUri = data.responderUri;
      this.formResponses = data.responses;
      this.workspaceNotice = `Loaded ${data.responses.length} response(s) from "${data.title}".`;
    } catch (err) {
      this.workspaceNotice = err instanceof Error ? err.message : 'Could not fetch responses.';
    } finally {
      this.workspaceBusy = false;
      this.render();
    }
  }

  private async sendChatMessage(text: string) {
    if (!text.trim() || this.chatBusy) return;
    this.chatHistory.push({
      role: 'user',
      text: text.trim(),
      timestamp: new Date().toLocaleTimeString(),
    });
    this.chatBusy = true;
    this.render();
    try {
      const totalVal = this.cards.reduce((a, c) => a + Number(c.estimatedPriceMid || 0), 0);
      const summary = `Total cards: ${this.cards.length}, Est total value: $${totalVal.toFixed(2)}. Recent: ${this.cards
        .slice(0, 12)
        .map((c) => `${c.year} ${formatSetLabel(c)} ${c.parallel} - ${c.playerName} (${c.sortBin}, $${Number(c.estimatedPriceMid).toFixed(2)})`)
        .join('; ')}`;
      const res = await authFetch('/api/ai/chat', {
        method: 'POST',
        body: JSON.stringify({ message: text.trim(), collectionContext: summary }),
      });
      const json = (await res.json()) as { reply?: string; error?: string };
      if (!res.ok) throw new Error(json.error || 'Chat failed.');
      this.chatHistory.push({
        role: 'assistant',
        text: json.reply || '',
        timestamp: new Date().toLocaleTimeString(),
      });
    } catch (err) {
      this.chatHistory.push({
        role: 'assistant',
        text: err instanceof Error ? err.message : 'Chat request failed.',
        timestamp: new Date().toLocaleTimeString(),
      });
    } finally {
      this.chatBusy = false;
      this.render();
      const log = this.container.querySelector('.cv-chat-log');
      if (log) log.scrollTop = log.scrollHeight;
    }
  }

  private toggleLiveAudio(mode: 'transcribe' | 'translate') {
    if (this.liveMode === mode) {
      this.liveAudio.stop();
      this.liveMode = 'idle';
      this.render();
      return;
    }
    this.liveMode = mode;
    this.render();
    void this.liveAudio.start(mode, this.translateTargetLang, {
      onReady: () => {
        this.showToast(
          mode === 'translate'
            ? `Live translator active → ${this.translateTargetLang.toUpperCase()}`
            : 'Live voice dictation active',
        );
      },
      onTranscript: (text, isFinal) => {
        this.liveTranscript = isFinal ? `${this.liveTranscript} ${text}`.trim() : `${this.liveTranscript} [${text}]`.trim();
        const el = this.container.querySelector('#cv-live-transcript');
        if (el) el.textContent = this.liveTranscript;
      },
      onTranslatedTranscript: (inp, out) => {
        if (inp) this.translateInputLog = `${this.translateInputLog} ${inp}`.trim();
        if (out) this.translateOutputLog = `${this.translateOutputLog} ${out}`.trim();
        const inEl = this.container.querySelector('#cv-tr-in');
        const outEl = this.container.querySelector('#cv-tr-out');
        if (inEl) inEl.textContent = this.translateInputLog;
        if (outEl) outEl.textContent = this.translateOutputLog;
      },
      onError: (msg) => {
        this.showToast(msg);
        this.liveMode = 'idle';
        this.render();
      },
      onClose: () => {
        this.liveMode = 'idle';
        this.render();
      },
    });
  }

  private renderTopBar(): string {
    const totalUsd = this.cards.reduce((a, c) => a + (Number(c.estimatedPriceMid) || 0), 0);
    return `
      <div class="cv-topbar">
        <div class="cv-row cv-interactive">
          <div class="cv-brand">
            <div class="cv-brand-mark">CV</div>
            <div>
              <div class="cv-brand-title">CardVault XR</div>
              <div class="cv-brand-sub">${this.cards.length} cards · $${totalUsd.toFixed(2)}</div>
            </div>
          </div>
          <div class="cv-row" style="background:var(--cv-surface);border:1px solid var(--cv-border);border-radius:11px;padding:4px;">
            <button class="cv-btn cv-btn-sm ${this.viewMode === 'host' ? 'cv-btn-primary' : ''}" data-action="view-host">Live Host</button>
            <button class="cv-btn cv-btn-sm ${this.viewMode === 'vault3d' ? 'cv-btn-primary' : ''}" data-action="view-3d">3D Vault</button>
          </div>
        </div>
        <div class="cv-top-stats cv-interactive">
          <button class="cv-btn cv-btn-sm ${this.phoneConnected ? 'cv-btn-blue' : ''}" data-open-drawer="phone">
            ${this.phoneConnected ? 'Phone Live' : 'Phone Link'}
          </button>
          <button class="cv-btn cv-btn-sm" data-open-drawer="vault">eBay / List</button>
          <button class="cv-btn cv-btn-sm" data-open-drawer="workspace">Sheets & Forms</button>
          <button class="cv-btn cv-btn-sm" data-open-drawer="voice">Voice / AI</button>
          <button class="cv-btn cv-btn-sm" data-action="logout">Out</button>
        </div>
      </div>
    `;
  }

  private renderHostConsole(): string {
    const stageOrder: ScanStage[] = ['capturing', 'identifying', 'sorting', 'sorted'];
    const stageIdx = stageOrder.indexOf(this.scanStage);
    const stageClass = (s: ScanStage) => {
      const i = stageOrder.indexOf(s);
      if (this.scanStage === 'idle') return '';
      if (this.scanStage === 'sorted' || i < stageIdx) return 'done';
      if (i === stageIdx) return 'active';
      return '';
    };

    return `
      <div class="cv-host-shell">
        <div class="cv-host-top">
          <!-- LEFT: Live Camera / Phone Feed Host Monitor -->
          <div class="cv-host-card cv-interactive">
            <div class="cv-between" style="margin-bottom:8px;">
              <span class="cv-section-title" style="margin:0;">Live Scan Monitor</span>
              <div class="cv-row">
                <label style="font-size:11px;color:#cbd5e1;display:flex;align-items:center;gap:4px;cursor:pointer;">
                  <input type="checkbox" id="cv-fast-toggle" ${this.fastMode ? 'checked' : ''} /> Fast Mode
                </label>
                <button class="cv-btn cv-btn-sm" data-open-drawer="phone">Phone QR</button>
              </div>
            </div>
            <div class="cv-live-viewport">
              <div class="cv-live-badge ${this.phoneConnected || this.cameraStream ? 'on' : ''}">
                ${this.cameraStream ? 'Local Camera' : this.phoneConnected ? 'Phone Stream Connected' : 'Waiting for Feed'}
              </div>
              ${
                this.cameraStream
                  ? `<video id="cv-cam-video" autoplay playsinline muted></video>`
                  : this.liveFrameObjectUrl || this.livePhoneFrame
                    ? `<img id="cv-host-live-img" src="${esc(this.liveFrameObjectUrl || this.livePhoneFrame)}" decoding="async" alt="Live scan preview" />`
                    : `<div style="text-align:center;color:#64748b;padding:24px;font-size:12.5px;">
                        <div style="color:#d4af37;font-weight:700;margin-bottom:6px;">Host Ready for Live Scanning</div>
                        Scan the Phone QR link to stream cards live from your phone,<br/>or use Local Camera / Photo Upload below.
                      </div>`
              }
            </div>
            <div class="cv-pipeline">
              <div class="cv-pipe-step ${stageClass('capturing')}">1. Capture</div>
              <div class="cv-pipe-step ${stageClass('identifying')}">2. Year / Set / Parallel</div>
              <div class="cv-pipe-step ${stageClass('sorting')}">3. Auto-Sort</div>
              <div class="cv-pipe-step ${stageClass('sorted')}">4. Logged</div>
            </div>
            <div class="cv-between" style="margin-top:8px;">
              <span style="font-size:11.5px;color:#cbd5e1;">${esc(this.scanStatusMsg)}</span>
              <div class="cv-row">
                ${
                  this.cameraStream
                    ? `<button class="cv-btn cv-btn-primary cv-btn-sm" data-action="snap-cam" ${this.scanning ? 'disabled' : ''}>Capture & Sort</button>
                       <button class="cv-btn cv-btn-sm" data-action="toggle-cam">Stop Cam</button>`
                    : `<button class="cv-btn cv-btn-sm" data-action="toggle-cam">Local Cam</button>`
                }
                <label class="cv-btn cv-btn-sm cv-btn-primary" style="cursor:pointer;">
                  Upload Card
                  <input type="file" id="cv-photo-file" accept="image/*" style="display:none;" />
                </label>
                <label class="cv-btn cv-btn-sm cv-btn-blue" style="cursor:pointer;">
                  Video Pan
                  <input type="file" id="cv-video-file" accept="video/*" style="display:none;" />
                </label>
              </div>
            </div>
          </div>

          <!-- RIGHT: Live Scanned Card Stream (Year · Set · Parallel + Simple Description) -->
          <div class="cv-host-card cv-interactive">
            <div class="cv-between" style="margin-bottom:8px;">
              <span class="cv-section-title" style="margin:0;">Live Scan Feed (${this.cards.length})</span>
              <button class="cv-btn cv-btn-sm cv-btn-primary" data-action="export-csv">Export eBay CSV</button>
            </div>
            <div class="cv-feed-list">
              ${
                this.cards.length === 0
                  ? `<div style="padding:28px 16px;text-align:center;color:#64748b;font-size:12.5px;">
                      Scanned cards appear here live with a simple description showing:<br/>
                      <strong style="color:#fde68a;">Year</strong> · <strong style="color:#f8fafc;">Set</strong> · <strong style="color:#bae6fd;">Parallel</strong> · <strong>Sorting Bin</strong>
                    </div>`
                  : this.cards
                      .slice(0, 40)
                      .map((c) => {
                        const bin = SORT_BIN_META[c.sortBin];
                        return `
                          <div class="cv-feed-item">
                            ${
                              c.thumbnailDataUrl
                                ? `<img src="${esc(c.thumbnailDataUrl)}" class="cv-feed-thumb" alt="${esc(c.playerName)}" />`
                                : `<div class="cv-feed-thumb">${esc(c.year || 'CARD')}</div>`
                            }
                            <div style="min-width:0;">
                              <div style="font-weight:700;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                                ${esc(formatSimpleDesc(c))}
                              </div>
                              <div class="cv-meta-chips">
                                <span class="cv-meta-chip cv-meta-year">${esc(c.year || 'Year ?')}</span>
                                <span class="cv-meta-chip">${esc(formatSetLabel(c))}</span>
                                <span class="cv-meta-chip cv-meta-parallel">${esc(c.parallel || 'Base')}</span>
                              </div>
                              <div style="margin-top:4px;font-size:11px;color:#94a3b8;">
                                Est. <strong style="color:#fde68a;">$${Number(c.estimatedPriceMid || 0).toFixed(2)}</strong>
                                · Bin: <strong style="color:${bin.color};">${esc(bin.shortLabel)}</strong>
                                ${c.scanSource === 'phone_link' ? ' · via Phone' : c.scanSource === 'ftp_drop' ? ' · via Batch' : ''}
                              </div>
                            </div>
                            <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end;">
                              <select class="cv-select" data-move-bin="${c.id}" style="padding:3px 5px;font-size:10.5px;width:98px;">
                                ${BIN_ORDER.map((id) => `<option value="${id}" ${c.sortBin === id ? 'selected' : ''}>${esc(SORT_BIN_META[id].shortLabel)}</option>`).join('')}
                              </select>
                              <button class="cv-btn cv-btn-sm" data-inspect-card="${c.id}">Details</button>
                            </div>
                          </div>
                        `;
                      })
                      .join('')
              }
            </div>
          </div>
        </div>

        <!-- BOTTOM: 4 Live Sorting Columns -->
        <div class="cv-bins-row">
          ${BIN_ORDER.map((binId) => {
            const meta = SORT_BIN_META[binId];
            const items = this.cards.filter((c) => c.sortBin === binId);
            const sum = items.reduce((a, c) => a + (Number(c.estimatedPriceMid) || 0), 0);
            return `
              <div class="cv-bin-col cv-interactive" style="border-top-color:${meta.color};">
                <div class="cv-between">
                  <span style="font-size:11.5px;font-weight:700;color:${meta.color};text-transform:uppercase;">${esc(meta.label)}</span>
                  <span style="font-size:11px;color:#cbd5e1;font-variant-numeric:tabular-nums;">${items.length} · $${sum.toFixed(0)}</span>
                </div>
                <div class="cv-bin-items">
                  ${
                    items.length === 0
                      ? `<div style="font-size:11px;color:#64748b;padding-top:6px;">${esc(meta.description)}</div>`
                      : items
                          .slice(0, 8)
                          .map(
                            (c) => `
                              <div class="cv-bin-mini" data-inspect-card="${c.id}">
                                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                                  <b>${esc(c.year)}</b> ${esc(formatSetLabel(c))} · ${esc(c.parallel || 'Base')}
                                </span>
                                <span style="color:#fde68a;font-variant-numeric:tabular-nums;">$${Number(c.estimatedPriceMid || 0).toFixed(0)}</span>
                              </div>
                            `,
                          )
                          .join('')
                  }
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  private renderDrawerContent(): string {
    if (this.activeDrawer === 'phone') {
      return `
        <div class="cv-grid-2">
          <div class="cv-card-box" style="display:flex;gap:14px;align-items:center;">
            ${
              this.qrDataUrl
                ? `<img src="${esc(this.qrDataUrl)}" alt="Phone Scanner QR" style="width:140px;height:140px;border-radius:10px;border:2px solid #d4af37;background:#fff;padding:4px;" />`
                : `<div style="width:140px;height:140px;border-radius:10px;border:1px solid var(--cv-border);display:flex;align-items:center;justify-content:center;color:#64748b;">Loading QR</div>`
            }
            <div>
              <div class="cv-section-title">Phone Live Scanner Link</div>
              <p style="margin:0 0 8px;font-size:12px;color:#cbd5e1;">
                Scan this QR code with your phone to stream its camera directly into the Host Live Scan Monitor and auto-sort every card.
              </p>
              <div style="font-size:11.5px;color:#d4af37;font-weight:700;margin-bottom:8px;">Pair Code: ${esc(this.session?.pairCode || '...')} · ${this.phoneConnected ? 'Connected' : 'Ready'}</div>
              <div class="cv-row">
                <button class="cv-btn cv-btn-sm cv-btn-primary" data-action="copy-phone-url">Copy Link</button>
                <a class="cv-btn cv-btn-sm cv-btn-blue" href="${esc(this.phoneLinkUrl || '#')}" target="_blank" rel="noopener">Open Mobile View</a>
              </div>
            </div>
          </div>
          <div class="cv-card-box">
            <div class="cv-section-title">Batch / FTP Folder Drop</div>
            <p style="margin:0 0 10px;font-size:12px;color:#cbd5e1;">
              Select up to 10 card photos exported from an FTP transfer or phone folder. Every card is identified (Year, Set, Parallel), priced, and pushed live to the sorting bins.
            </p>
            <label class="cv-btn cv-btn-primary" style="cursor:pointer;">
              Drop / Select Batch Photos
              <input type="file" id="cv-ftp-files" accept="image/*" multiple style="display:none;" />
            </label>
            ${this.ftpStatus ? `<div style="margin-top:8px;font-size:12px;color:#7dd3fc;">${esc(this.ftpStatus)}</div>` : ''}
          </div>
        </div>
      `;
    }

    if (this.activeDrawer === 'inspect') {
      const c = this.cards.find((x) => x.id === this.inspectedCardId);
      if (!c) return `<div style="color:#64748b;">Card not found.</div>`;
      return `
        <div class="cv-grid-2">
          <div class="cv-card-box">
            ${
              c.thumbnailDataUrl
                ? `<img src="${esc(c.thumbnailDataUrl)}" alt="${esc(c.playerName)}" style="width:100%;max-height:260px;object-fit:contain;border-radius:10px;background:#05070b;margin-bottom:10px;" />`
                : ''
            }
            <div style="font-size:16px;font-weight:700;">${esc(formatSimpleDesc(c))}</div>
            <div class="cv-meta-chips" style="margin:8px 0;">
              <span class="cv-meta-chip cv-meta-year">Year: ${esc(c.year || '—')}</span>
              <span class="cv-meta-chip">Set: ${esc(formatSetLabel(c))}</span>
              <span class="cv-meta-chip cv-meta-parallel">Parallel: ${esc(c.parallel || 'Base')}</span>
            </div>
            <div style="font-size:12px;color:#94a3b8;margin-top:6px;">
              Estimate: <strong style="color:#fde68a;">$${Number(c.estimatedPriceMid || 0).toFixed(2)}</strong>
              (Range: $${Number(c.estimatedPriceLow || 0).toFixed(2)} – $${Number(c.estimatedPriceHigh || 0).toFixed(2)})
            </div>
          </div>
          <div class="cv-card-box" style="display:flex;flex-direction:column;gap:8px;">
            <div>
              <label class="cv-label">Sorting Bin</label>
              <select class="cv-select" data-move-bin="${c.id}">
                ${BIN_ORDER.map((id) => `<option value="${id}" ${c.sortBin === id ? 'selected' : ''}>${esc(SORT_BIN_META[id].label)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="cv-label">eBay Listing Title</label>
              <input class="cv-input" readonly value="${esc(c.ebayTitle)}" />
            </div>
            <div>
              <label class="cv-label">eBay Description</label>
              <textarea class="cv-textarea" rows="3" readonly>${esc(c.ebayDescription)}</textarea>
            </div>
            <div class="cv-row">
              <button class="cv-btn cv-btn-sm cv-btn-blue" data-price-card="${c.id}" ${this.scanning ? 'disabled' : ''}>Pull Live eBay Comps</button>
              <button class="cv-btn cv-btn-sm" data-deep-card="${c.id}" ${this.scanning ? 'disabled' : ''}>Deep Grade ROI</button>
              <button class="cv-btn cv-btn-sm cv-btn-primary" data-copy-ebay="${c.id}">Copy eBay Draft</button>
              <button class="cv-btn cv-btn-sm cv-btn-danger" data-del-card="${c.id}">Delete</button>
            </div>
            ${
              this.priceCompSummary
                ? `<div style="padding:8px;border-radius:8px;background:rgba(56,189,248,0.08);border:1px solid rgba(56,189,248,0.25);font-size:11.5px;">
                    ${esc(this.priceCompSummary.slice(0, 340))}
                    ${this.priceCompSources.length ? `<div style="margin-top:4px;display:flex;gap:8px;flex-wrap:wrap;">${this.priceCompSources.slice(0, 4).map((s, i) => `<a href="${esc(s.url)}" target="_blank" rel="noopener">Source ${i + 1}</a>`).join('')}</div>` : ''}
                  </div>`
                : ''
            }
            ${
              this.deepGradeAnalysis
                ? `<div style="padding:8px;border-radius:8px;background:rgba(212,175,55,0.08);border:1px solid rgba(212,175,55,0.25);font-size:11.5px;white-space:pre-wrap;max-height:140px;overflow-y:auto;">${esc(this.deepGradeAnalysis)}</div>`
                : ''
            }
          </div>
        </div>
      `;
    }

    if (this.activeDrawer === 'vault') {
      const filtered = this.cards.filter((c) => {
        if (this.filterBin !== 'all' && c.sortBin !== this.filterBin) return false;
        if (this.searchQuery) {
          const q = this.searchQuery.toLowerCase();
          return `${c.year} ${c.brand} ${c.setName} ${c.parallel} ${c.playerName} ${c.team}`.toLowerCase().includes(q);
        }
        return true;
      });
      return `
        <div class="cv-between" style="margin-bottom:10px;flex-wrap:wrap;">
          <div class="cv-row">
            <input class="cv-input" id="cv-search" placeholder="Search year, set, parallel, player..." value="${esc(this.searchQuery)}" style="width:240px;" />
            <select class="cv-select" id="cv-bin-filter" style="width:165px;">
              <option value="all" ${this.filterBin === 'all' ? 'selected' : ''}>All Bins (${this.cards.length})</option>
              ${BIN_ORDER.map((id) => `<option value="${id}" ${this.filterBin === id ? 'selected' : ''}>${esc(SORT_BIN_META[id].label)} (${this.cards.filter((c) => c.sortBin === id).length})</option>`).join('')}
            </select>
          </div>
          <button class="cv-btn cv-btn-primary cv-btn-sm" data-action="export-csv">Export eBay CSV</button>
        </div>
        ${
          filtered.length === 0
            ? `<div style="padding:20px;text-align:center;color:#64748b;">No cards match this filter yet.</div>`
            : `<div style="max-height:360px;overflow-y:auto;">
                <table class="cv-table">
                  <thead>
                    <tr><th>Year</th><th>Set</th><th>Parallel</th><th>Description</th><th>Bin</th><th>Est.</th><th></th></tr>
                  </thead>
                  <tbody>
                    ${filtered
                      .map(
                        (c) => `<tr>
                          <td><strong>${esc(c.year || '—')}</strong></td>
                          <td>${esc(formatSetLabel(c))}</td>
                          <td><span class="cv-meta-chip cv-meta-parallel">${esc(c.parallel || 'Base')}</span></td>
                          <td>${esc(formatSimpleDesc(c))}</td>
                          <td>${esc(SORT_BIN_META[c.sortBin].shortLabel)}</td>
                          <td style="color:#fde68a;">$${Number(c.estimatedPriceMid || 0).toFixed(2)}</td>
                          <td><button class="cv-btn cv-btn-sm" data-inspect-card="${c.id}">Open</button></td>
                        </tr>`,
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>`
        }
      `;
    }

    if (this.activeDrawer === 'workspace') {
      return `
        <div class="cv-grid-2">
          <div class="cv-card-box">
            <div class="cv-between" style="margin-bottom:8px;">
              <span class="cv-section-title" style="margin:0;">Google Sheets Sync</span>
              <button class="cv-btn cv-btn-sm" data-action="load-drive" ${this.workspaceBusy ? 'disabled' : ''}>Refresh Drive</button>
            </div>
            <label class="cv-label">Target Spreadsheet</label>
            <select class="cv-select" id="cv-sheet-select" style="margin-bottom:8px;">
              <option value="">-- Choose a spreadsheet --</option>
              ${this.driveSheets.map((s) => `<option value="${esc(s.id)}" ${this.selectedSheetId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
            </select>
            <div class="cv-row">
              <button class="cv-btn cv-btn-primary" data-action="create-sheet" ${this.workspaceBusy ? 'disabled' : ''}>Create New Sheet</button>
              <button class="cv-btn cv-btn-blue" data-action="sync-sheet" ${this.workspaceBusy || !this.selectedSheetId ? 'disabled' : ''}>Sync to Selected</button>
              ${this.selectedSheetId ? `<a class="cv-btn cv-btn-sm" href="https://docs.google.com/spreadsheets/d/${encodeURIComponent(this.selectedSheetId)}/edit" target="_blank" rel="noopener">Open</a>` : ''}
            </div>
          </div>
          <div class="cv-card-box">
            <div class="cv-between" style="margin-bottom:8px;">
              <span class="cv-section-title" style="margin:0;">Google Forms Buyer Intake</span>
              <button class="cv-btn cv-btn-sm cv-btn-primary" data-action="create-form" ${this.workspaceBusy ? 'disabled' : ''}>New Offer Form</button>
            </div>
            <label class="cv-label">Linked Form</label>
            <select class="cv-select" id="cv-form-select" style="margin-bottom:8px;">
              <option value="">-- Choose a Google Form --</option>
              ${this.driveForms.map((f) => `<option value="${esc(f.id)}" ${this.selectedFormId === f.id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}
            </select>
            <div class="cv-row">
              <button class="cv-btn cv-btn-blue" data-action="load-responses" ${this.workspaceBusy || !this.selectedFormId ? 'disabled' : ''}>Load Responses</button>
              ${this.formResponderUri ? `<a class="cv-btn cv-btn-sm" href="${esc(this.formResponderUri)}" target="_blank" rel="noopener">Share Form Link</a>` : ''}
            </div>
            ${
              this.formResponses.length > 0
                ? `<div style="margin-top:8px;max-height:110px;overflow-y:auto;font-size:11px;border-top:1px solid var(--cv-border);padding-top:6px;">
                    <strong>${esc(this.formMetaTitle)} (${this.formResponses.length}):</strong>
                    ${this.formResponses.slice(0, 8).map((r) => `<div style="margin-top:4px;color:#cbd5e1;">${r.answers.map((a) => `${esc(a.question)}: <b>${esc(a.value)}</b>`).join(' · ')}</div>`).join('')}
                  </div>`
                : ''
            }
          </div>
        </div>
        ${this.workspaceNotice ? `<div style="margin-top:10px;font-size:12px;color:#7dd3fc;">${esc(this.workspaceNotice)}</div>` : ''}
      `;
    }

    if (this.activeDrawer === 'voice') {
      return `
        <div class="cv-grid-2">
          <div class="cv-card-box">
            <div class="cv-between" style="margin-bottom:6px;">
              <span class="cv-section-title" style="margin:0;">VaultCopilot Chat</span>
              <button class="cv-btn cv-btn-sm" data-action="reset-chat">Clear</button>
            </div>
            <div class="cv-chat-log">
              ${
                this.chatHistory.length === 0
                  ? `<div style="color:#64748b;font-size:11.5px;">Ask about sorting strategies, parallel values, grading break-evens, or eBay listings.</div>`
                  : this.chatHistory.map((m) => `<div class="cv-msg cv-msg-${m.role}">${esc(m.text)}</div>`).join('')
              }
            </div>
            <form id="cv-chat-form" class="cv-row" style="flex-wrap:nowrap;">
              <input class="cv-input" id="cv-chat-input" placeholder="Ask VaultCopilot..." ${this.chatBusy ? 'disabled' : ''} />
              <button class="cv-btn cv-btn-primary" type="submit" ${this.chatBusy ? 'disabled' : ''}>${this.chatBusy ? '...' : 'Send'}</button>
            </form>
          </div>
          <div class="cv-card-box" style="display:flex;flex-direction:column;gap:12px;">
            <div>
              <div class="cv-section-title">Live Voice Dictation & Audio Upload</div>
              <div class="cv-row">
                <button class="cv-btn cv-btn-sm ${this.liveMode === 'transcribe' ? 'cv-btn-danger' : 'cv-btn-blue'}" data-action="toggle-transcribe">
                  ${this.liveMode === 'transcribe' ? 'Stop Dictation' : 'Live Mic Note'}
                </button>
                <label class="cv-btn cv-btn-sm" style="cursor:pointer;">
                  Upload Audio
                  <input type="file" id="cv-audio-file" accept="audio/*" style="display:none;" />
                </label>
              </div>
              <div id="cv-live-transcript" style="margin-top:6px;min-height:42px;padding:7px 9px;border-radius:8px;background:#0a0e17;border:1px solid var(--cv-border);font-size:12px;color:#cbd5e1;">${esc(this.liveTranscript || 'Voice notes appear here...')}</div>
            </div>
            <div>
              <div class="cv-section-title">Live Buyer Speech Translator</div>
              <div class="cv-row" style="margin-bottom:6px;">
                <select class="cv-select" id="cv-tr-lang" style="width:125px;padding:4px 8px;">
                  ${[
                    ['es', 'Spanish'],
                    ['ja', 'Japanese'],
                    ['fr', 'French'],
                    ['de', 'German'],
                    ['zh', 'Chinese'],
                    ['ko', 'Korean'],
                    ['pt', 'Portuguese'],
                    ['it', 'Italian'],
                  ]
                    .map(([code, name]) => `<option value="${code}" ${this.translateTargetLang === code ? 'selected' : ''}>${name}</option>`)
                    .join('')}
                </select>
                <button class="cv-btn cv-btn-sm ${this.liveMode === 'translate' ? 'cv-btn-danger' : 'cv-btn-primary'}" data-action="toggle-translate">
                  ${this.liveMode === 'translate' ? 'Stop Translator' : 'Start Live Translate'}
                </button>
              </div>
              <div style="font-size:11.5px;color:#94a3b8;">Heard: <span id="cv-tr-in" style="color:#f8fafc;">${esc(this.translateInputLog)}</span></div>
              <div style="font-size:11.5px;color:#d4af37;">Translated: <span id="cv-tr-out" style="color:#fde68a;">${esc(this.translateOutputLog)}</span></div>
            </div>
          </div>
        </div>
      `;
    }

    return '';
  }

  private render() {
    if (this.isCheckingAuth) {
      this.container.innerHTML = `<div class="cv-auth-gate cv-interactive"><div class="cv-auth-card"><div class="cv-brand-mark" style="margin:0 auto 12px;">CV</div><h2>CardVault XR</h2><p>Loading your live sorting host...</p></div></div>`;
      return;
    }

    if (!this.user) {
      this.container.innerHTML = `
        <div class="cv-auth-gate cv-interactive">
          <div class="cv-auth-card">
            <div class="cv-brand-mark" style="width:44px;height:44px;font-size:18px;margin:0 auto;">CV</div>
            <h2>CardVault XR</h2>
            <p>Host your live phone card-scanning session and watch every card sort automatically with Year, Set, Parallel, and pricing.</p>
            <div class="cv-feature-list">
              <div>• Live phone camera stream straight into the host monitor</div>
              <div>• Simple card feed highlighting Year, Set & Parallel</div>
              <div>• Live sorting bins synced to the 3D XR Vault</div>
              <div>• eBay CSV export, Google Sheets sync & Buyer Offer Forms</div>
            </div>
            <button class="gsi-material-button" id="cv-google-signin" ${this.isLoggingIn ? 'disabled' : ''}>
              <span class="gsi-material-button-icon">${renderGoogleSignInIcon()}</span>
              <span>${this.isLoggingIn ? 'Signing in...' : 'Sign in with Google'}</span>
            </button>
            ${this.authNotice ? `<p style="color:#fb7185;margin-top:12px;margin-bottom:0;font-size:12px;">${esc(this.authNotice)}</p>` : ''}
          </div>
        </div>
      `;
      this.container.querySelector('#cv-google-signin')?.addEventListener('click', () => {
        void this.handleSignIn();
      });
      return;
    }

    const drawerTitles: Record<DrawerKind, string> = {
      none: '',
      phone: 'Phone Live Link & Batch Drop',
      vault: `Vault & eBay Export (${this.cards.length} cards)`,
      workspace: 'Google Sheets & Forms',
      voice: 'Voice Notes, Live Translator & Copilot',
      inspect: 'Card Details & eBay Listing Draft',
    };

    this.container.innerHTML = `
      ${this.renderTopBar()}
      ${this.toastMsg ? `<div class="cv-toast cv-interactive">${esc(this.toastMsg)}</div>` : ''}
      ${this.viewMode === 'host' ? this.renderHostConsole() : ''}
      ${
        this.activeDrawer !== 'none'
          ? `<div class="cv-drawer-backdrop cv-interactive" data-action="close-drawer-bg">
              <div class="cv-drawer" role="dialog">
                <div class="cv-drawer-head">
                  <strong style="font-size:14px;color:#d4af37;">${esc(drawerTitles[this.activeDrawer])}</strong>
                  <button class="cv-btn cv-btn-sm" data-action="close-drawer">Close</button>
                </div>
                <div class="cv-drawer-body">${this.renderDrawerContent()}</div>
              </div>
            </div>`
          : ''
      }
      ${
        this.modal
          ? `<div class="cv-modal-backdrop cv-interactive">
              <div class="cv-modal">
                <h3 style="margin:0 0 8px;font-size:17px;">${esc(this.modal.title)}</h3>
                <p style="margin:0 0 18px;color:#cbd5e1;font-size:13px;">${esc(this.modal.body)}</p>
                <div class="cv-row" style="justify-content:flex-end;">
                  <button class="cv-btn" data-action="modal-cancel">Cancel</button>
                  <button class="cv-btn cv-btn-primary" data-action="modal-confirm">${esc(this.modal.confirmLabel)}</button>
                </div>
              </div>
            </div>`
          : ''
      }
    `;

    this.bindEvents();
    const camEl = this.container.querySelector('#cv-cam-video') as HTMLVideoElement | null;
    if (camEl && this.cameraStream) camEl.srcObject = this.cameraStream;
  }

  private bindEvents() {
    this.container.querySelectorAll('[data-open-drawer]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = (btn as HTMLElement).dataset.openDrawer as DrawerKind;
        this.activeDrawer = d;
        this.render();
      });
    });

    this.container.querySelectorAll('[data-inspect-card]').forEach((el) => {
      el.addEventListener('click', () => {
        const id = Number((el as HTMLElement).dataset.inspectCard);
        this.inspectedCardId = id;
        this.priceCompSummary = '';
        this.priceCompSources = [];
        this.deepGradeAnalysis = '';
        this.scene.focusCard(id);
        this.activeDrawer = 'inspect';
        this.render();
      });
    });

    this.container.querySelectorAll('[data-action]').forEach((el) => {
      el.addEventListener('click', (ev) => {
        const act = (el as HTMLElement).dataset.action;
        if (act === 'close-drawer-bg' && ev.target !== el) return;
        if (act === 'close-drawer' || act === 'close-drawer-bg') {
          this.activeDrawer = 'none';
          this.render();
        } else if (act === 'view-host') {
          this.viewMode = 'host';
          this.render();
        } else if (act === 'view-3d') {
          this.viewMode = 'vault3d';
          this.activeDrawer = 'none';
          this.render();
        } else if (act === 'logout') {
          void logOut();
        } else if (act === 'toggle-cam') {
          if (this.cameraStream) {
            this.stopCamera();
            this.scanStatusMsg = 'Local camera stopped.';
            this.render();
          } else {
            void this.startCamera();
          }
        } else if (act === 'snap-cam') {
          const v = this.container.querySelector('#cv-cam-video') as HTMLVideoElement | null;
          if (!v) return;
          const c = document.createElement('canvas');
          c.width = v.videoWidth || 1280;
          c.height = v.videoHeight || 720;
          c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
          void this.hostScanAndSort(c.toDataURL('image/jpeg', 0.85));
        } else if (act === 'export-csv') {
          void this.downloadEbayCsv();
        } else if (act === 'copy-phone-url') {
          if (this.phoneLinkUrl) {
            void navigator.clipboard.writeText(this.phoneLinkUrl);
            this.showToast('Phone companion link copied!');
          }
        } else if (act === 'load-drive') {
          void this.loadDriveFiles();
        } else if (act === 'create-sheet') {
          void this.createNewSheetExport();
        } else if (act === 'sync-sheet') {
          this.promptSyncExistingSheet();
        } else if (act === 'create-form') {
          void this.createOfferForm();
        } else if (act === 'load-responses') {
          void this.loadSelectedFormResponses();
        } else if (act === 'reset-chat') {
          this.chatHistory = [];
          void authFetch('/api/ai/chat', { method: 'POST', body: JSON.stringify({ reset: true }) });
          this.render();
        } else if (act === 'toggle-transcribe') {
          this.toggleLiveAudio('transcribe');
        } else if (act === 'toggle-translate') {
          this.toggleLiveAudio('translate');
        } else if (act === 'modal-cancel') {
          this.modal = null;
          this.render();
        } else if (act === 'modal-confirm') {
          const fn = this.modal?.onConfirm;
          this.modal = null;
          this.render();
          if (fn) void fn();
        }
      });
    });

    this.container.querySelector('#cv-fast-toggle')?.addEventListener('change', (e) => {
      this.fastMode = (e.target as HTMLInputElement).checked;
    });
    this.container.querySelector('#cv-photo-file')?.addEventListener('change', async (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      const url = await readFileAsDataUrl(f);
      void this.hostScanAndSort(url);
      (e.target as HTMLInputElement).value = '';
    });
    this.container.querySelector('#cv-video-file')?.addEventListener('change', (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (f) void this.handleVideoUpload(f);
      (e.target as HTMLInputElement).value = '';
    });
    this.container.querySelector('#cv-ftp-files')?.addEventListener('change', (e) => {
      const files = (e.target as HTMLInputElement).files;
      if (files) void this.handleFtpBatchUpload(files);
    });
    this.container.querySelector('#cv-search')?.addEventListener('input', (e) => {
      this.searchQuery = (e.target as HTMLInputElement).value;
      this.render();
    });
    this.container.querySelector('#cv-bin-filter')?.addEventListener('change', (e) => {
      this.filterBin = (e.target as HTMLSelectElement).value as SortBinId | 'all';
      this.render();
    });
    this.container.querySelector('#cv-sheet-select')?.addEventListener('change', (e) => {
      this.selectedSheetId = (e.target as HTMLSelectElement).value;
      this.render();
    });
    this.container.querySelector('#cv-form-select')?.addEventListener('change', (e) => {
      this.selectedFormId = (e.target as HTMLSelectElement).value;
      this.render();
    });
    this.container.querySelector('#cv-tr-lang')?.addEventListener('change', (e) => {
      this.translateTargetLang = (e.target as HTMLSelectElement).value;
    });
    this.container.querySelector('#cv-audio-file')?.addEventListener('change', async (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      this.showToast('Transcribing audio file...');
      try {
        const audioDataUrl = await readFileAsDataUrl(f);
        const res = await authFetch('/api/ai/transcribe', {
          method: 'POST',
          body: JSON.stringify({ audioDataUrl }),
        });
        const json = (await res.json()) as { transcript?: string; error?: string };
        if (!res.ok) throw new Error(json.error || 'Transcription failed.');
        this.liveTranscript = `${this.liveTranscript} ${json.transcript || ''}`.trim();
        this.render();
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : 'Transcription failed.');
      }
    });

    this.container.querySelector('#cv-chat-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = this.container.querySelector('#cv-chat-input') as HTMLInputElement | null;
      const val = input?.value || '';
      if (input) input.value = '';
      void this.sendChatMessage(val);
    });

    this.container.querySelectorAll('[data-move-bin]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const id = Number((sel as HTMLElement).dataset.moveBin);
        const sortBin = (sel as HTMLSelectElement).value as SortBinId;
        const res = await authFetch(`/api/cards/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ sortBin }),
        });
        if (res.ok) {
          const card = this.cards.find((c) => c.id === id);
          if (card) card.sortBin = sortBin;
          this.scene.syncCards(this.cards, id);
          this.showToast(`Sorted into ${SORT_BIN_META[sortBin].label}`);
        }
      });
    });

    this.container.querySelectorAll('[data-price-card]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number((btn as HTMLElement).dataset.priceCard);
        const c = this.cards.find((x) => x.id === id);
        if (c) void this.runLivePriceSearch(c);
      });
    });

    this.container.querySelectorAll('[data-deep-card]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number((btn as HTMLElement).dataset.deepCard);
        const c = this.cards.find((x) => x.id === id);
        if (c) void this.runDeepGradeAnalysis(c);
      });
    });

    this.container.querySelectorAll('[data-copy-ebay]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number((btn as HTMLElement).dataset.copyEbay);
        const c = this.cards.find((x) => x.id === id);
        if (!c) return;
        const listing = `${c.ebayTitle}\n${c.year} ${formatSetLabel(c)} · ${c.parallel}\nPrice: $${Number(c.estimatedPriceMid).toFixed(2)}\n\n${c.ebayDescription}`;
        void navigator.clipboard.writeText(listing);
        this.showToast('Copied eBay listing draft');
      });
    });

    this.container.querySelectorAll('[data-del-card]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number((btn as HTMLElement).dataset.delCard);
        const c = this.cards.find((x) => x.id === id);
        if (!c) return;
        this.modal = {
          title: 'Remove Card?',
          body: `Delete "${c.year} ${formatSetLabel(c)} ${c.playerName}" from your vault?`,
          confirmLabel: 'Delete',
          onConfirm: async () => {
            const res = await authFetch(`/api/cards/${id}`, { method: 'DELETE' });
            if (res.ok) {
              this.cards = this.cards.filter((x) => x.id !== id);
              this.activeDrawer = 'none';
              this.scene.syncCards(this.cards);
              this.showToast('Card deleted');
            }
          },
        };
        this.render();
      });
    });
  }
}
