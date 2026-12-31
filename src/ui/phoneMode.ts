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
  let count = 0;

  container.innerHTML = '';
  const shell = document.createElement('div');
  shell.className = 'cv-phone-shell';

  const topBar = document.createElement('div');
  topBar.className = 'cv-between';
  topBar.style.cssText = 'padding:12px 16px;background:#0e1420;border-bottom:1px solid rgba(255,255,255,0.1);';
  const titleWrap = document.createElement('div');
  const t1 = document.createElement('div');
  t1.style.cssText = 'font-weight:700;font-size:15px;';
  t1.textContent = 'CardVault Mobile Scanner';
  const t2 = document.createElement('div');
  t2.style.cssText = 'font-size:11px;color:#d4af37;';
  t2.textContent = `Paired Session: ${pairCode}`;
  titleWrap.append(t1, t2);
  const flipBtn = document.createElement('button');
  flipBtn.className = 'cv-btn cv-btn-sm';
  flipBtn.textContent = 'Flip Camera';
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

  const status = document.createElement('div');
  status.style.cssText = 'font-size:12.5px;color:#cbd5e1;text-align:center;';
  status.textContent = 'Frame a sports card inside the gold border and tap Scan Card.';

  const actionsRow = document.createElement('div');
  actionsRow.className = 'cv-row';
  actionsRow.style.justifyContent = 'center';

  const scanBtn = document.createElement('button');
  scanBtn.className = 'cv-btn cv-btn-primary';
  scanBtn.style.cssText = 'flex:1;padding:13px;font-size:14px;';
  scanBtn.textContent = 'Scan & Send to Vault';

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/*';
  fileInput.capture = 'environment';
  fileInput.style.display = 'none';
  const uploadBtn = document.createElement('button');
  uploadBtn.className = 'cv-btn';
  uploadBtn.style.padding = '13px';
  uploadBtn.textContent = 'Photo';

  const fastToggle = document.createElement('button');
  fastToggle.className = 'cv-btn cv-btn-blue';
  fastToggle.style.padding = '13px';
  fastToggle.textContent = 'Fast';

  actionsRow.append(scanBtn, uploadBtn, fastToggle);
  footer.append(status, actionsRow);
  shell.append(topBar, videoWrap, footer, fileInput);
  container.append(shell);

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
      status.textContent = 'Camera unavailable — tap Photo to upload a card image.';
    }
  }

  async function sendImage(dataUrl: string) {
    if (busy) return;
    busy = true;
    scanBtn.disabled = true;
    uploadBtn.disabled = true;
    status.textContent = 'Identifying card & calculating bin...';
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
      const binLabel = SORT_BIN_META[json.card.sortBin]?.label || json.card.sortBin;
      status.textContent = `Logged #${count}: ${json.card.year} ${json.card.playerName} → ${binLabel} ($${Number(json.card.estimatedPriceMid).toFixed(2)})`;
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : 'Scan failed.';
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
  fastToggle.onclick = () => {
    fastMode = !fastMode;
    fastToggle.textContent = fastMode ? 'Fast' : 'Pro';
    fastToggle.className = fastMode ? 'cv-btn cv-btn-blue' : 'cv-btn';
  };
  scanBtn.onclick = () => {
    if (!video.srcObject) {
      fileInput.click();
      return;
    }
    const frame = captureFrame(video);
    void sendImage(frame);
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

  void startCamera();
}
