import type { SportsCard } from '../types.ts';
import { SORT_BIN_META } from '../types.ts';

function captureFrame(video: HTMLVideoElement, maxWidth = 960, quality = 0.82): string {
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const scale = Math.min(1, maxWidth / vw);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vw * scale);
  canvas.height = Math.round(vh * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', quality);
}

function makeThumb(dataUrl: string): Promise<string> {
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

export function mountPhoneCompanionMode(container: HTMLElement, pairCode: string) {
  let stream: MediaStream | null = null;
  let facing: 'environment' | 'user' = 'environment';
  let busy = false;
  let fastMode = true;
  let streamPreview = true;
  let autoScan = false;
  let count = 0;
  let syncWs: WebSocket | null = null;
  let previewTimer: number | null = null;
  let autoScanTimer: number | null = null;

  container.innerHTML = '';
  const shell = document.createElement('div');
  shell.className = 'cv-phone-shell';

  const topBar = document.createElement('div');
  topBar.className = 'cv-between';
  topBar.style.cssText =
    'padding:12px 16px;background:#0e1420;border-bottom:1px solid rgba(255,255,255,0.1);';
  const titleWrap = document.createElement('div');
  const t1 = document.createElement('div');
  t1.style.cssText = 'font-weight:700;font-size:15px;';
  t1.textContent = 'CardVault Live Phone Sender';
  const t2 = document.createElement('div');
  t2.style.cssText = 'font-size:11px;color:#d4af37;';
  t2.textContent = `Host Session: ${pairCode} · Connecting...`;
  titleWrap.append(t1, t2);
  const flipBtn = document.createElement('button');
  flipBtn.className = 'cv-btn cv-btn-sm';
  flipBtn.textContent = 'Flip';
  topBar.append(titleWrap, flipBtn);

  const videoWrap = document.createElement('div');
  videoWrap.className = 'cv-phone-video-wrap';
  const video = document.createElement('video');
  video.className = 'cv-phone-video';
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  const reticle = document.createElement('div');
  reticle.className = 'cv-phone-reticle';
  videoWrap.append(video, reticle);

  const footer = document.createElement('div');
  footer.className = 'cv-phone-footer';

  const lastSummary = document.createElement('div');
  lastSummary.style.cssText =
    'background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:10px;padding:8px 10px;font-size:12px;color:#cbd5e1;text-align:center;';
  lastSummary.textContent = 'Frame a card in the gold box — live feed streams to your desktop host.';

  const toggleRow = document.createElement('div');
  toggleRow.className = 'cv-row';
  toggleRow.style.justifyContent = 'center';

  const streamBtn = document.createElement('button');
  streamBtn.className = 'cv-btn cv-btn-sm cv-btn-blue';
  streamBtn.textContent = 'Live Host Feed: ON';

  const autoBtn = document.createElement('button');
  autoBtn.className = 'cv-btn cv-btn-sm';
  autoBtn.textContent = 'Auto-Scan: OFF';

  const fastToggle = document.createElement('button');
  fastToggle.className = 'cv-btn cv-btn-sm cv-btn-blue';
  fastToggle.textContent = 'Mode: Fast';

  toggleRow.append(streamBtn, autoBtn, fastToggle);

  const actionsRow = document.createElement('div');
  actionsRow.className = 'cv-row';
  actionsRow.style.justifyContent = 'center';

  const scanBtn = document.createElement('button');
  scanBtn.className = 'cv-btn cv-btn-primary';
  scanBtn.style.cssText = 'flex:1;padding:13px;font-size:14px;';
  scanBtn.textContent = 'Scan & Sort Now';

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/*';
  fileInput.capture = 'environment';
  fileInput.style.display = 'none';
  const uploadBtn = document.createElement('button');
  uploadBtn.className = 'cv-btn';
  uploadBtn.style.padding = '13px';
  uploadBtn.textContent = 'Photo';

  actionsRow.append(scanBtn, uploadBtn);
  footer.append(lastSummary, toggleRow, actionsRow);
  shell.append(topBar, videoWrap, footer, fileInput);
  container.append(shell);

  // Reusable offscreen canvas for low-latency binary preview frames
  const previewCanvas = document.createElement('canvas');
  const previewCtx = previewCanvas.getContext('2d', { alpha: false });
  let encodingPreview = false;

  function connectSyncWs() {
    if (syncWs) {
      try {
        syncWs.close();
      } catch {
        // ignore
      }
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(
      `${proto}://${location.host}/ws/sync?pair=${encodeURIComponent(pairCode)}`,
    );
    syncWs = ws;
    ws.onopen = () => {
      t2.textContent = `Host Session: ${pairCode} · Linked Live`;
    };
    ws.onclose = () => {
      t2.textContent = `Host Session: ${pairCode} · Reconnecting...`;
      window.setTimeout(() => {
        if (container.contains(shell)) connectSyncWs();
      }, 2500);
    };
  }

  function sendNextPreviewFrame() {
    if (!container.contains(shell)) return;
    if (
      streamPreview &&
      !encodingPreview &&
      !busy &&
      syncWs &&
      syncWs.readyState === WebSocket.OPEN &&
      syncWs.bufferedAmount < 48_000 &&
      video.srcObject &&
      video.readyState >= 2 &&
      (video.videoWidth || 0) > 0 &&
      previewCtx
    ) {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const scale = Math.min(1, 384 / vw);
      const w = Math.max(1, Math.round(vw * scale));
      const h = Math.max(1, Math.round(vh * scale));
      if (previewCanvas.width !== w || previewCanvas.height !== h) {
        previewCanvas.width = w;
        previewCanvas.height = h;
      }
      previewCtx.drawImage(video, 0, 0, w, h);
      encodingPreview = true;
      previewCanvas.toBlob(
        (blob) => {
          encodingPreview = false;
          if (
            blob &&
            blob.size > 0 &&
            blob.size <= 120_000 &&
            syncWs &&
            syncWs.readyState === WebSocket.OPEN &&
            syncWs.bufferedAmount < 48_000
          ) {
            syncWs.send(blob);
          }
        },
        'image/jpeg',
        0.48,
      );
    }
    previewTimer = window.setTimeout(sendNextPreviewFrame, 85);
  }

  function startPreviewLoop() {
    if (previewTimer) window.clearTimeout(previewTimer);
    sendNextPreviewFrame();
  }

  function updateAutoScanTimer() {
    if (autoScanTimer) {
      window.clearInterval(autoScanTimer);
      autoScanTimer = null;
    }
    if (autoScan) {
      autoScanTimer = window.setInterval(() => {
        if (!busy && video.srcObject && (video.videoWidth || 0) > 0) {
          void sendImage(captureFrame(video, 960, 0.8));
        }
      }, 5000);
    }
  }

  async function startCamera() {
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      video.srcObject = stream;
    } catch {
      lastSummary.textContent = 'Camera unavailable — tap Photo to upload a card image.';
    }
  }

  async function sendImage(dataUrl: string) {
    if (busy) return;
    busy = true;
    scanBtn.disabled = true;
    uploadBtn.disabled = true;
    lastSummary.textContent = 'Scanning card & reading Year, Set & Parallel...';
    if (syncWs?.readyState === WebSocket.OPEN) {
      syncWs.send(
        JSON.stringify({
          type: 'scan_status',
          stage: 'capturing',
          message: 'Phone captured card — uploading to host...',
        }),
      );
    }
    try {
      const thumbnailDataUrl = await makeThumb(dataUrl);
      const res = await fetch('/api/pair/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pairCode,
          imageDataUrl: dataUrl,
          thumbnailDataUrl,
          fastMode,
        }),
      });
      const json = (await res.json()) as { card?: SportsCard; error?: string };
      if (!res.ok || !json.card) {
        throw new Error(json.error || 'Upload failed.');
      }
      count += 1;
      const c = json.card;
      const setLabel = c.setName && c.setName !== 'Base' ? `${c.brand} ${c.setName}`.trim() : c.brand || 'Set';
      const binLabel = SORT_BIN_META[c.sortBin]?.label || c.sortBin;
      lastSummary.textContent = `#${count} · ${c.year || '—'} · ${setLabel} · ${c.parallel || 'Base'} → ${binLabel} ($${Number(c.estimatedPriceMid || 0).toFixed(2)})`;
    } catch (err) {
      lastSummary.textContent = err instanceof Error ? err.message : 'Scan failed.';
    } finally {
      busy = false;
      scanBtn.disabled = false;
      uploadBtn.disabled = false;
    }
  }

  flipBtn.onclick = () => {
    facing = facing === 'environment' ? 'user' : 'environment';
    void startCamera();
  };
  streamBtn.onclick = () => {
    streamPreview = !streamPreview;
    streamBtn.textContent = streamPreview ? 'Live Host Feed: ON' : 'Live Host Feed: OFF';
    streamBtn.className = streamPreview ? 'cv-btn cv-btn-sm cv-btn-blue' : 'cv-btn cv-btn-sm';
  };
  autoBtn.onclick = () => {
    autoScan = !autoScan;
    autoBtn.textContent = autoScan ? 'Auto-Scan: ON (5s)' : 'Auto-Scan: OFF';
    autoBtn.className = autoScan ? 'cv-btn cv-btn-sm cv-btn-primary' : 'cv-btn cv-btn-sm';
    updateAutoScanTimer();
  };
  fastToggle.onclick = () => {
    fastMode = !fastMode;
    fastToggle.textContent = fastMode ? 'Mode: Fast' : 'Mode: Detailed';
    fastToggle.className = fastMode ? 'cv-btn cv-btn-sm cv-btn-blue' : 'cv-btn cv-btn-sm';
  };
  scanBtn.onclick = () => {
    if (!video.srcObject) {
      fileInput.click();
      return;
    }
    void sendImage(captureFrame(video, 960, 0.82));
  };
  uploadBtn.onclick = () => fileInput.click();
  fileInput.onchange = () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') void sendImage(reader.result);
    };
    reader.readAsDataURL(file);
    fileInput.value = '';
  };

  connectSyncWs();
  startPreviewLoop();
  void startCamera();
}
