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

type DockTab = 'scan' | 'vault' | 'phone' | 'workspace' | 'voice';

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

  private activeTab: DockTab = 'scan';
  private dockCollapsed = false;
  private filterBin: SortBinId | 'all' = 'all';
  private searchQuery = '';

  // Scan state
  private cameraStream: MediaStream | null = null;
  private capturedImage = '';
  private capturedThumb = '';
  private fastMode = false;
  private scanning = false;
  private pendingScan: ScanResultPayload | null = null;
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
      this.activeTab = 'vault';
      this.filterBin = binId;
      this.dockCollapsed = false;
      this.render();
      this.showToast(`Filtered vault to ${SORT_BIN_META[binId].label}`);
    };
    this.scene.onCardSelected = (card) => {
      this.scene.focusCard(card.id);
      this.activeTab = 'vault';
      this.dockCollapsed = false;
      this.render();
      this.showToast(`Inspecting ${card.year} ${card.playerName}`);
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
    this.scene.syncCards([]);
    this.scene.setStatus('Sign in to sync vault');
  }

  private showToast(msg: string) {
    this.toastMsg = msg;
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.render();
    this.toastTimer = window.setTimeout(() => {
      this.toastMsg = '';
      this.render();
    }, 3600);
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
            width: 220,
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
        this.session ? `Phone link ready · ${this.session.pairCode}` : 'Vault connected',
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
      this.syncWs = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            card?: SportsCard;
            cardId?: number;
            source?: string;
          };
          if (msg.type === 'card_added' && msg.card) {
            if (!this.cards.some((c) => c.id === msg.card!.id)) {
              this.cards.unshift(msg.card);
              this.scene.syncCards(this.cards, msg.card.id);
              const tag = msg.source === 'phone_link' ? 'Phone Scan' : msg.source === 'ftp_drop' ? 'FTP Drop' : 'Vault';
              this.showToast(`${tag}: Added ${msg.card.playerName} → ${SORT_BIN_META[msg.card.sortBin]?.label}`);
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
          // ignore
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
      this.render();
      const vid = this.container.querySelector('#cv-cam-video') as HTMLVideoElement | null;
      if (vid) vid.srcObject = this.cameraStream;
    } catch {
      this.showToast('Camera permission unavailable — upload a card photo instead.');
    }
  }

  private stopCamera() {
    if (this.cameraStream) {
      for (const track of this.cameraStream.getTracks()) track.stop();
      this.cameraStream = null;
    }
  }

  private async scanImageDataUrl(dataUrl: string) {
    this.scanning = true;
    this.capturedImage = dataUrl;
    this.capturedThumb = await makeThumbnail(dataUrl);
    this.deepGradeAnalysis = '';
    this.render();

    try {
      const res = await authFetch('/api/ai/scan-card', {
        method: 'POST',
        body: JSON.stringify({ imageDataUrl: dataUrl, fastMode: this.fastMode }),
      });
      const json = (await res.json()) as { scan?: ScanResultPayload; error?: string };
      if (!res.ok || !json.scan) throw new Error(json.error || 'Scan failed.');
      this.pendingScan = json.scan;
      this.showToast(`Identified ${json.scan.year} ${json.scan.playerName}`);
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : 'Scan failed.');
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async savePendingScan() {
    if (!this.pendingScan) return;
    try {
      const res = await authFetch('/api/cards', {
        method: 'POST',
        body: JSON.stringify({
          ...this.pendingScan,
          scanSource: 'desktop',
          decisionSummary: this.pendingScan.decision ? JSON.stringify(this.pendingScan.decision) : '',
          priceSources: JSON.stringify(this.priceCompSources),
          thumbnailDataUrl: this.capturedThumb,
        }),
      });
      const json = (await res.json()) as { card?: SportsCard; error?: string };
      if (!res.ok || !json.card) throw new Error(json.error || 'Save failed.');
      if (!this.cards.some((c) => c.id === json.card!.id)) {
        this.cards.unshift(json.card);
      }
      this.scene.syncCards(this.cards, json.card.id);
      this.pendingScan = null;
      this.capturedImage = '';
      this.capturedThumb = '';
      this.priceCompSummary = '';
      this.priceCompSources = [];
      this.deepGradeAnalysis = '';
      this.showToast(`Saved ${json.card.playerName} to ${SORT_BIN_META[json.card.sortBin].label}`);
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : 'Could not save card.');
    }
  }

  private async runLivePriceSearch(cardQuery: string, targetCardId?: number) {
    this.scanning = true;
    this.render();
    try {
      const res = await authFetch('/api/ai/price-comps', {
        method: 'POST',
        body: JSON.stringify({ query: cardQuery, cardId: targetCardId }),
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

      if (this.pendingScan && !targetCardId) {
        if ((json.midUsd ?? 0) > 0) {
          this.pendingScan.estimatedPriceLow = json.lowUsd ?? this.pendingScan.estimatedPriceLow;
          this.pendingScan.estimatedPriceMid = json.midUsd ?? this.pendingScan.estimatedPriceMid;
          this.pendingScan.estimatedPriceHigh = json.highUsd ?? this.pendingScan.estimatedPriceHigh;
        }
        if (json.ebayTitle) this.pendingScan.ebayTitle = json.ebayTitle;
        if (json.ebayDescription) this.pendingScan.ebayDescription = json.ebayDescription;
      }
      if (targetCardId && (json.midUsd ?? 0) > 0) {
        const card = this.cards.find((c) => c.id === targetCardId);
        if (card) {
          card.estimatedPriceLow = json.lowUsd ?? card.estimatedPriceLow;
          card.estimatedPriceMid = json.midUsd ?? card.estimatedPriceMid;
          card.estimatedPriceHigh = json.highUsd ?? card.estimatedPriceHigh;
          card.priceSources = JSON.stringify(this.priceCompSources);
          this.scene.syncCards(this.cards, card.id);
        }
      }
      this.showToast(`Live comps found: $${Number(json.midUsd || 0).toFixed(2)} est.`);
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : 'Price lookup failed.');
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async runDeepGradeAnalysis() {
    if (!this.pendingScan && !this.capturedImage) return;
    this.scanning = true;
    this.render();
    try {
      const details = this.pendingScan
        ? `${this.pendingScan.year} ${this.pendingScan.brand} ${this.pendingScan.playerName} #${this.pendingScan.cardNumber} (${this.pendingScan.parallel}) RC:${this.pendingScan.isRookie} Auto:${this.pendingScan.isAutographed} Est Mid:$${this.pendingScan.estimatedPriceMid}`
        : 'Scanned sports card photo';
      const res = await authFetch('/api/ai/deep-grade', {
        method: 'POST',
        body: JSON.stringify({ cardDetails: details, imageDataUrl: this.capturedImage }),
      });
      const json = (await res.json()) as { analysis?: string; error?: string };
      if (!res.ok) throw new Error(json.error || 'Analysis failed.');
      this.deepGradeAnalysis = json.analysis || '';
      this.showToast('Deep grading ROI analysis ready');
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : 'Deep analysis failed.');
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async handleVideoUpload(file: File) {
    if (file.size > 18 * 1024 * 1024) {
      this.showToast('Please select a short clip under 18 MB.');
      return;
    }
    this.scanning = true;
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
      this.showToast(`Video scan logged ${added.length} card(s) into your vault`);
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : 'Video scan failed.');
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async handleFtpBatchUpload(files: FileList) {
    const list = Array.from(files).slice(0, 10);
    if (list.length === 0) return;
    this.ftpStatus = `Processing ${list.length} card image(s) from folder drop...`;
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
      this.ftpStatus = `Batch complete: ${json.count ?? 0} cards identified, sorted, and saved.`;
      this.showToast(this.ftpStatus);
    } catch (err) {
      this.ftpStatus = err instanceof Error ? err.message : 'Batch ingest failed.';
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
      this.showToast('Select or enter a Google Sheet ID first.');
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
      const summary = `Total cards: ${this.cards.length}, Est total value: $${totalVal.toFixed(2)}. Top cards: ${this.cards
        .slice(0, 12)
        .map((c) => `${c.year} ${c.brand} ${c.playerName} (${c.sortBin}, $${Number(c.estimatedPriceMid).toFixed(2)})`)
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
    const listedCount = this.cards.filter((c) => c.listingStatus === 'listed').length;
    return `
      <div class="cv-topbar">
        <div class="cv-brand cv-interactive">
          <div class="cv-brand-mark">CV</div>
          <div>
            <div class="cv-brand-title">CardVault XR</div>
            <div class="cv-brand-sub">${esc(this.user?.email || 'Spatial Card Studio')}</div>
          </div>
        </div>
        <div class="cv-top-stats cv-interactive">
          <div class="cv-stat-chip">
            <span class="cv-stat-label">Vault</span>
            <span class="cv-stat-value">${this.cards.length}</span>
          </div>
          <div class="cv-stat-chip">
            <span class="cv-stat-label">Est. Value</span>
            <span class="cv-stat-value cv-stat-gold">$${totalUsd.toFixed(2)}</span>
          </div>
          <div class="cv-stat-chip">
            <span class="cv-stat-label">Listed</span>
            <span class="cv-stat-value">${listedCount}</span>
          </div>
          <button class="cv-btn cv-btn-sm cv-btn-blue" data-action="open-phone">Phone Link</button>
          <button class="cv-btn cv-btn-sm" data-action="logout">Sign Out</button>
        </div>
      </div>
    `;
  }

  private renderScanTab(): string {
    const p = this.pendingScan;
    const dec = p?.decision;
    return `
      <div class="cv-grid-2">
        <div class="cv-card-box">
          <div class="cv-between" style="margin-bottom:8px;">
            <span class="cv-section-title" style="margin:0;">Live Card Scanner</span>
            <div class="cv-row">
              <label style="font-size:11px;color:#cbd5e1;display:flex;align-items:center;gap:4px;cursor:pointer;">
                <input type="checkbox" id="cv-fast-toggle" ${this.fastMode ? 'checked' : ''} /> Fast Scan
              </label>
              <button class="cv-btn cv-btn-sm" data-action="toggle-cam">${this.cameraStream ? 'Stop Cam' : 'Live Cam'}</button>
            </div>
          </div>
          ${
            this.cameraStream
              ? `<video id="cv-cam-video" class="cv-video-frame" autoplay playsinline muted></video>`
              : this.capturedImage
                ? `<img src="${esc(this.capturedImage)}" class="cv-video-frame" alt="Captured card" style="object-fit:contain;" />`
                : `<div class="cv-video-frame" style="display:flex;align-items:center;justify-content:center;color:#64748b;font-size:12px;text-align:center;padding:16px;">Start live camera, upload a card photo, or upload a binder video pan.</div>`
          }
          <div class="cv-row" style="margin-top:8px;">
            ${this.cameraStream ? `<button class="cv-btn cv-btn-primary" data-action="snap-cam" ${this.scanning ? 'disabled' : ''}>Capture & Identify</button>` : ''}
            <label class="cv-btn ${this.scanning ? 'disabled' : ''}" style="cursor:pointer;">
              Upload Photo
              <input type="file" id="cv-photo-file" accept="image/*" style="display:none;" />
            </label>
            <label class="cv-btn cv-btn-blue" style="cursor:pointer;">
              Video Pan Scan
              <input type="file" id="cv-video-file" accept="video/*" style="display:none;" />
            </label>
          </div>
          ${this.scanning ? `<div style="margin-top:8px;color:#d4af37;font-size:12px;">Analyzing with AI recognition, calibrated sorting & pricing...</div>` : ''}
        </div>

        <div class="cv-card-box">
          <div class="cv-between" style="margin-bottom:8px;">
            <span class="cv-section-title" style="margin:0;">Identification & eBay Draft</span>
            ${p ? `<span class="cv-tag cv-tag-gold">${esc(SORT_BIN_META[p.sortBin]?.label)}</span>` : ''}
          </div>
          ${
            !p
              ? `<div style="color:#64748b;font-size:12px;padding:12px 0;">Scan a card on the left or from your paired Phone Link to extract player, brand, year, card number, condition score, pricing comps, and an eBay listing draft.</div>`
              : `
                <div class="cv-grid-3" style="margin-bottom:8px;">
                  <div><label class="cv-label">Player</label><input class="cv-input" id="f-player" value="${esc(p.playerName)}" /></div>
                  <div><label class="cv-label">Year</label><input class="cv-input" id="f-year" value="${esc(p.year)}" /></div>
                  <div><label class="cv-label">Card #</label><input class="cv-input" id="f-num" value="${esc(p.cardNumber)}" /></div>
                  <div><label class="cv-label">Brand / Set</label><input class="cv-input" id="f-brand" value="${esc(p.brand)}" /></div>
                  <div><label class="cv-label">Parallel</label><input class="cv-input" id="f-parallel" value="${esc(p.parallel)}" /></div>
                  <div><label class="cv-label">Est. Mid ($)</label><input class="cv-input" id="f-mid" type="number" step="0.01" value="${esc(p.estimatedPriceMid)}" /></div>
                </div>
                <div class="cv-row" style="margin-bottom:8px;">
                  ${p.isRookie ? '<span class="cv-tag cv-tag-gold">RC</span>' : ''}
                  ${p.isAutographed ? '<span class="cv-tag cv-tag-blue">AUTO</span>' : ''}
                  ${p.isGraded ? `<span class="cv-tag cv-tag-green">${esc(p.grader || 'GRADED')}</span>` : ''}
                  ${dec ? `<span class="cv-tag">Cond: ${dec.conditionScore}/5 (${esc(dec.conditionLabel)})</span>` : ''}
                </div>
                <label class="cv-label">eBay Title (max 80 chars)</label>
                <input class="cv-input" id="f-title" maxlength="80" value="${esc(p.ebayTitle)}" style="margin-bottom:8px;" />
                <div class="cv-row">
                  <button class="cv-btn cv-btn-primary" data-action="save-scan">Save to Vault</button>
                  <button class="cv-btn cv-btn-blue" data-action="price-pending" ${this.scanning ? 'disabled' : ''}>Pull eBay Comps</button>
                  <button class="cv-btn" data-action="deep-grade" ${this.scanning ? 'disabled' : ''}>Deep Grade ROI</button>
                </div>
              `
          }
          ${
            this.priceCompSummary
              ? `<div style="margin-top:8px;padding:8px;border-radius:8px;background:rgba(56,189,248,0.08);border:1px solid rgba(56,189,248,0.25);font-size:11.5px;">
                  <strong style="color:#7dd3fc;">Live Sold Comps:</strong> ${esc(this.priceCompSummary.slice(0, 320))}
                  ${this.priceCompSources.length ? `<div style="margin-top:4px;display:flex;gap:8px;flex-wrap:wrap;">${this.priceCompSources.slice(0, 4).map((s, i) => `<a href="${esc(s.url)}" target="_blank" rel="noopener">Source ${i + 1}</a>`).join('')}</div>` : ''}
                </div>`
              : ''
          }
          ${
            this.deepGradeAnalysis
              ? `<div style="margin-top:8px;padding:8px;border-radius:8px;background:rgba(212,175,55,0.08);border:1px solid rgba(212,175,55,0.25);font-size:11.5px;white-space:pre-wrap;max-height:110px;overflow-y:auto;">${esc(this.deepGradeAnalysis)}</div>`
              : ''
          }
        </div>
      </div>
    `;
  }

  private renderVaultTab(): string {
    const filtered = this.cards.filter((c) => {
      if (this.filterBin !== 'all' && c.sortBin !== this.filterBin) return false;
      if (this.searchQuery) {
        const q = this.searchQuery.toLowerCase();
        return `${c.playerName} ${c.brand} ${c.year} ${c.team} ${c.cardNumber}`.toLowerCase().includes(q);
      }
      return true;
    });

    return `
      <div>
        <div class="cv-between" style="margin-bottom:10px;flex-wrap:wrap;">
          <div class="cv-row">
            <input class="cv-input" id="cv-search" placeholder="Search player, brand, year..." value="${esc(this.searchQuery)}" style="width:220px;" />
            <select class="cv-select" id="cv-bin-filter" style="width:165px;">
              <option value="all" ${this.filterBin === 'all' ? 'selected' : ''}>All Bins (${this.cards.length})</option>
              ${Object.entries(SORT_BIN_META)
                .map(
                  ([id, m]) =>
                    `<option value="${id}" ${this.filterBin === id ? 'selected' : ''}>${esc(m.label)} (${this.cards.filter((c) => c.sortBin === id).length})</option>`,
                )
                .join('')}
            </select>
          </div>
          <div class="cv-row">
            <button class="cv-btn cv-btn-primary cv-btn-sm" data-action="export-csv">Export eBay CSV</button>
          </div>
        </div>
        ${
          filtered.length === 0
            ? `<div style="padding:20px;text-align:center;color:#64748b;">No cards match this filter yet. Scan a card, pair your phone, or drop a folder batch to populate your vault.</div>`
            : `<div style="max-height:220px;overflow-y:auto;">
                <table class="cv-table">
                  <thead>
                    <tr>
                      <th>Card</th>
                      <th>Brand / #</th>
                      <th>Bin</th>
                      <th>Est. USD</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${filtered
                      .map(
                        (c) => `
                        <tr>
                          <td><strong>${esc(c.year)} ${esc(c.playerName)}</strong>${c.isRookie ? ' <span class="cv-tag cv-tag-gold">RC</span>' : ''}</td>
                          <td>${esc(c.brand)} ${c.cardNumber ? `#${esc(c.cardNumber)}` : ''}</td>
                          <td>
                            <select class="cv-select" data-move-bin="${c.id}" style="padding:3px 6px;font-size:11px;width:128px;">
                              ${Object.entries(SORT_BIN_META)
                                .map(
                                  ([id, m]) =>
                                    `<option value="${id}" ${c.sortBin === id ? 'selected' : ''}>${esc(m.shortLabel)}</option>`,
                                )
                                .join('')}
                            </select>
                          </td>
                          <td style="font-variant-numeric:tabular-nums;color:#f3d77c;">$${Number(c.estimatedPriceMid || 0).toFixed(2)}</td>
                          <td>
                            <select class="cv-select" data-move-status="${c.id}" style="padding:3px 6px;font-size:11px;width:82px;">
                              ${['draft', 'ready', 'listed', 'sold']
                                .map((st) => `<option value="${st}" ${c.listingStatus === st ? 'selected' : ''}>${st}</option>`)
                                .join('')}
                            </select>
                          </td>
                          <td>
                            <div class="cv-row" style="gap:4px;">
                              <button class="cv-btn cv-btn-sm" data-focus-card="${c.id}">3D</button>
                              <button class="cv-btn cv-btn-sm cv-btn-blue" data-price-card="${c.id}">Comps</button>
                              <button class="cv-btn cv-btn-sm" data-copy-ebay="${c.id}">Copy</button>
                              <button class="cv-btn cv-btn-sm cv-btn-danger" data-del-card="${c.id}">Del</button>
                            </div>
                          </td>
                        </tr>`,
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>`
        }
      </div>
    `;
  }

  private renderPhoneTab(): string {
    return `
      <div class="cv-grid-2">
        <div class="cv-card-box" style="display:flex;gap:14px;align-items:center;">
          ${
            this.qrDataUrl
              ? `<img src="${esc(this.qrDataUrl)}" alt="Phone Scanner QR" style="width:132px;height:132px;border-radius:10px;border:2px solid #d4af37;background:#fff;padding:4px;" />`
              : `<div style="width:132px;height:132px;border-radius:10px;border:1px solid var(--cv-border);display:flex;align-items:center;justify-content:center;color:#64748b;font-size:11px;text-align:center;">Pair Code Loading</div>`
          }
          <div style="flex:1;min-width:0;">
            <div class="cv-section-title">Phone Live-Scan Companion</div>
            <div style="font-size:12px;color:#cbd5e1;margin-bottom:6px;">
              Scan this QR code on your phone to stream photos directly into your sorting table in real time.
            </div>
            <div style="font-size:11px;color:#d4af37;font-weight:700;margin-bottom:6px;">Pair Code: ${esc(this.session?.pairCode || '...')}</div>
            <div class="cv-row">
              <button class="cv-btn cv-btn-sm cv-btn-primary" data-action="copy-phone-url">Copy Phone Link</button>
              <a class="cv-btn cv-btn-sm cv-btn-blue" href="${esc(this.phoneLinkUrl || '#')}" target="_blank" rel="noopener">Open Mobile View</a>
            </div>
          </div>
        </div>
        <div class="cv-card-box">
          <div class="cv-section-title">FTP / Watch-Folder Batch Drop</div>
          <div style="font-size:12px;color:#cbd5e1;margin-bottom:10px;">
            Upload up to 10 card photos exported from an FTP transfer or phone album. Each card is automatically identified, sorted, priced, and pushed live to the 3D bins.
          </div>
          <label class="cv-btn cv-btn-primary" style="cursor:pointer;">
            Select Card Folder / Batch Photos
            <input type="file" id="cv-ftp-files" accept="image/*" multiple style="display:none;" />
          </label>
          ${this.ftpStatus ? `<div style="margin-top:8px;font-size:12px;color:#7dd3fc;">${esc(this.ftpStatus)}</div>` : ''}
        </div>
      </div>
    `;
  }

  private renderWorkspaceTab(): string {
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
            ${this.driveSheets
              .map(
                (s) =>
                  `<option value="${esc(s.id)}" ${this.selectedSheetId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`,
              )
              .join('')}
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
            ${this.driveForms
              .map(
                (f) =>
                  `<option value="${esc(f.id)}" ${this.selectedFormId === f.id ? 'selected' : ''}>${esc(f.name)}</option>`,
              )
              .join('')}
          </select>
          <div class="cv-row">
            <button class="cv-btn cv-btn-blue" data-action="load-responses" ${this.workspaceBusy || !this.selectedFormId ? 'disabled' : ''}>Load Responses</button>
            ${this.formResponderUri ? `<a class="cv-btn cv-btn-sm" href="${esc(this.formResponderUri)}" target="_blank" rel="noopener">Share Form Link</a>` : ''}
          </div>
          ${
            this.formResponses.length > 0
              ? `<div style="margin-top:8px;max-height:95px;overflow-y:auto;font-size:11px;border-top:1px solid var(--cv-border);padding-top:6px;">
                  <strong>${esc(this.formMetaTitle)} (${this.formResponses.length}):</strong>
                  ${this.formResponses
                    .slice(0, 6)
                    .map(
                      (r) =>
                        `<div style="margin-top:4px;color:#cbd5e1;">${r.answers.map((a) => `${esc(a.question)}: <b>${esc(a.value)}</b>`).join(' · ')}</div>`,
                    )
                    .join('')}
                </div>`
              : ''
          }
        </div>
      </div>
      ${this.workspaceNotice ? `<div style="margin-top:8px;font-size:11.5px;color:#7dd3fc;">${esc(this.workspaceNotice)}</div>` : ''}
    `;
  }

  private renderVoiceTab(): string {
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
                ? `<div style="color:#64748b;font-size:11.5px;">Ask about sorting strategies, PSA grading break-evens, or eBay lot bundling for your collection.</div>`
                : this.chatHistory
                    .map((m) => `<div class="cv-msg cv-msg-${m.role}">${esc(m.text)}</div>`)
                    .join('')
            }
          </div>
          <form id="cv-chat-form" class="cv-row" style="flex-wrap:nowrap;">
            <input class="cv-input" id="cv-chat-input" placeholder="Ask VaultCopilot..." ${this.chatBusy ? 'disabled' : ''} />
            <button class="cv-btn cv-btn-primary" type="submit" ${this.chatBusy ? 'disabled' : ''}>${this.chatBusy ? '...' : 'Send'}</button>
          </form>
        </div>

        <div class="cv-card-box" style="display:flex;flex-direction:column;gap:10px;">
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
            <div id="cv-live-transcript" style="margin-top:6px;min-height:36px;padding:6px 8px;border-radius:7px;background:#0a0e17;border:1px solid var(--cv-border);font-size:11.5px;color:#cbd5e1;">${esc(this.liveTranscript || 'Voice notes for serial numbers & box labels appear here...')}</div>
          </div>
          <div>
            <div class="cv-section-title">Live Buyer Speech Translator</div>
            <div class="cv-row" style="margin-bottom:6px;">
              <select class="cv-select" id="cv-tr-lang" style="width:120px;padding:4px 8px;">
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
            <div style="font-size:11px;color:#94a3b8;">Heard: <span id="cv-tr-in" style="color:#f8fafc;">${esc(this.translateInputLog)}</span></div>
            <div style="font-size:11px;color:#d4af37;">Translated: <span id="cv-tr-out" style="color:#fde68a;">${esc(this.translateOutputLog)}</span></div>
          </div>
        </div>
      </div>
    `;
  }

  private render() {
    if (this.isCheckingAuth) {
      this.container.innerHTML = `<div class="cv-auth-gate cv-interactive"><div class="cv-auth-card"><div class="cv-brand-mark" style="margin:0 auto 12px;">CV</div><h2>CardVault XR</h2><p>Loading your sorting studio...</p></div></div>`;
      return;
    }

    if (!this.user) {
      this.container.innerHTML = `
        <div class="cv-auth-gate cv-interactive">
          <div class="cv-auth-card">
            <div class="cv-brand-mark" style="width:44px;height:44px;font-size:18px;margin:0 auto;">CV</div>
            <h2>CardVault XR</h2>
            <p>Sign in with Google to unlock your persistent Cloud SQL card vault, live phone scanning link, Google Sheets sync, and Google Forms buyer intake.</p>
            <div class="cv-feature-list">
              <div>• Live phone camera link & folder batch card recognition</div>
              <div>• Automated sorting bins, condition scoring & eBay sold comps</div>
              <div>• One-click eBay CSV export, Google Sheets sync & Offer Forms</div>
              <div>• Live voice notes & real-time buyer translation</div>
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

    let tabHtml = '';
    if (this.activeTab === 'scan') tabHtml = this.renderScanTab();
    else if (this.activeTab === 'vault') tabHtml = this.renderVaultTab();
    else if (this.activeTab === 'phone') tabHtml = this.renderPhoneTab();
    else if (this.activeTab === 'workspace') tabHtml = this.renderWorkspaceTab();
    else tabHtml = this.renderVoiceTab();

    const tabs: Array<[DockTab, string]> = [
      ['scan', 'Scan & Price'],
      ['vault', `Vault & eBay (${this.cards.length})`],
      ['phone', 'Phone & FTP'],
      ['workspace', 'Sheets & Forms'],
      ['voice', 'Voice & Copilot'],
    ];

    this.container.innerHTML = `
      ${this.renderTopBar()}
      ${this.toastMsg ? `<div class="cv-toast cv-interactive">${esc(this.toastMsg)}</div>` : ''}
      <div class="cv-dock-wrap">
        <button class="cv-dock-toggle cv-interactive" data-action="toggle-dock">${this.dockCollapsed ? 'Show Controls' : 'Hide Controls'}</button>
        <div class="cv-dock cv-interactive ${this.dockCollapsed ? 'collapsed' : ''}">
          <div class="cv-tabs">
            ${tabs.map(([id, label]) => `<button class="cv-tab-btn ${this.activeTab === id ? 'active' : ''}" data-tab="${id}">${esc(label)}</button>`).join('')}
          </div>
          <div class="cv-panel">${tabHtml}</div>
        </div>
      </div>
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
    this.container.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = (btn as HTMLElement).dataset.tab as DockTab;
        this.activeTab = next;
        this.dockCollapsed = false;
        this.render();
      });
    });

    this.container.querySelectorAll('[data-action]').forEach((el) => {
      el.addEventListener('click', () => {
        const act = (el as HTMLElement).dataset.action;
        if (act === 'toggle-dock') {
          this.dockCollapsed = !this.dockCollapsed;
          this.render();
        } else if (act === 'logout') {
          void logOut();
        } else if (act === 'open-phone') {
          this.activeTab = 'phone';
          this.dockCollapsed = false;
          this.render();
        } else if (act === 'toggle-cam') {
          if (this.cameraStream) {
            this.stopCamera();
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
          void this.scanImageDataUrl(c.toDataURL('image/jpeg', 0.85));
        } else if (act === 'save-scan') {
          this.syncPendingEditsFromInputs();
          void this.savePendingScan();
        } else if (act === 'price-pending') {
          this.syncPendingEditsFromInputs();
          if (this.pendingScan) {
            const q = `${this.pendingScan.year} ${this.pendingScan.brand} ${this.pendingScan.playerName} #${this.pendingScan.cardNumber} ${this.pendingScan.parallel}`;
            void this.runLivePriceSearch(q);
          }
        } else if (act === 'deep-grade') {
          this.syncPendingEditsFromInputs();
          void this.runDeepGradeAnalysis();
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
      void this.scanImageDataUrl(url);
    });
    this.container.querySelector('#cv-video-file')?.addEventListener('change', (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (f) void this.handleVideoUpload(f);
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

    // Vault table row controls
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
          this.showToast(`Moved to ${SORT_BIN_META[sortBin].label}`);
        }
      });
    });

    this.container.querySelectorAll('[data-move-status]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const id = Number((sel as HTMLElement).dataset.moveStatus);
        const listingStatus = (sel as HTMLSelectElement).value;
        const res = await authFetch(`/api/cards/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ listingStatus }),
        });
        if (res.ok) {
          const card = this.cards.find((c) => c.id === id);
          if (card) card.listingStatus = listingStatus as SportsCard['listingStatus'];
          this.render();
        }
      });
    });

    this.container.querySelectorAll('[data-focus-card]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number((btn as HTMLElement).dataset.focusCard);
        this.scene.focusCard(id);
        this.showToast('Focused card on 3D inspection pedestal');
      });
    });

    this.container.querySelectorAll('[data-price-card]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number((btn as HTMLElement).dataset.priceCard);
        const c = this.cards.find((x) => x.id === id);
        if (!c) return;
        this.activeTab = 'scan';
        void this.runLivePriceSearch(`${c.year} ${c.brand} ${c.playerName} #${c.cardNumber} ${c.parallel}`, c.id);
      });
    });

    this.container.querySelectorAll('[data-copy-ebay]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number((btn as HTMLElement).dataset.copyEbay);
        const c = this.cards.find((x) => x.id === id);
        if (!c) return;
        const listing = `${c.ebayTitle}\nPrice: $${Number(c.estimatedPriceMid).toFixed(2)}\n\n${c.ebayDescription}`;
        void navigator.clipboard.writeText(listing);
        this.showToast('Copied formatted eBay listing draft');
      });
    });

    this.container.querySelectorAll('[data-del-card]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number((btn as HTMLElement).dataset.delCard);
        const c = this.cards.find((x) => x.id === id);
        if (!c) return;
        this.modal = {
          title: 'Remove Card?',
          body: `Delete "${c.year} ${c.playerName}" from your Cloud SQL inventory vault?`,
          confirmLabel: 'Delete',
          onConfirm: async () => {
            const res = await authFetch(`/api/cards/${id}`, { method: 'DELETE' });
            if (res.ok) {
              this.cards = this.cards.filter((x) => x.id !== id);
              this.scene.syncCards(this.cards);
              this.showToast('Card deleted');
            }
          },
        };
        this.render();
      });
    });
  }

  private syncPendingEditsFromInputs() {
    if (!this.pendingScan) return;
    const g = (id: string) => (this.container.querySelector(`#${id}`) as HTMLInputElement | null)?.value;
    const p = g('f-player');
    const y = g('f-year');
    const n = g('f-num');
    const b = g('f-brand');
    const par = g('f-parallel');
    const m = g('f-mid');
    const t = g('f-title');
    if (p !== undefined) this.pendingScan.playerName = p;
    if (y !== undefined) this.pendingScan.year = y;
    if (n !== undefined) this.pendingScan.cardNumber = n;
    if (b !== undefined) this.pendingScan.brand = b;
    if (par !== undefined) this.pendingScan.parallel = par;
    if (m !== undefined) this.pendingScan.estimatedPriceMid = Number(m) || 0;
    if (t !== undefined) this.pendingScan.ebayTitle = t.slice(0, 80);
  }
}
