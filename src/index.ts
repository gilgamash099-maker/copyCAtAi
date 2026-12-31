import * as xb from 'xrblocks';
import { CardVaultScene } from './scene/CardVaultScene.ts';
import { VaultAppController } from './ui/vaultApp.ts';
import { mountPhoneCompanionMode } from './ui/phoneMode.ts';

document.addEventListener('DOMContentLoaded', () => {
  const hudRoot = document.getElementById('app-hud')!;
  const params = new URLSearchParams(window.location.search);

  // Mobile companion live-scanner mode paired via QR code URL
  if (params.get('mode') === 'phone') {
    const pairCode = (params.get('pair') || '').trim().toUpperCase();
    if (!pairCode) {
      hudRoot.innerHTML =
        '<div class="cv-auth-gate cv-interactive"><div class="cv-auth-card"><h2>Missing Pair Code</h2><p>Please scan the QR code from your CardVault XR desktop screen to pair this phone camera.</p></div></div>';
      return;
    }
    mountPhoneCompanionMode(hudRoot, pairCode);
    return;
  }

  // Desktop & WebXR spatial sorting vault
  const vaultScene = new CardVaultScene();
  const options = new xb.Options();
  options.ai.promptForApiKey = false;

  xb.add(vaultScene);
  xb.init(options)
    .then(() => {
      new VaultAppController(hudRoot, vaultScene);
    })
    .catch((err) => {
      console.error('XR Blocks initialization failed:', err);
      new VaultAppController(hudRoot, vaultScene);
    });
});
