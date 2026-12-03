import { interviewSourceUrl } from '../shared/interviewBank';
/* Modified for OfferMe (2026); derived from MeetingCopilot. See UPSTREAM.md. */
/**
 * OfferMe main process: overlay window, stealth, hotkeys,
 * settings, IPC hub, ASR worker host. PLAN.en.md §5.
 */
import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
} from 'electron';
import { bundledDocFile } from '../shared/docsLinks';
import { checkAudioRoute, configureAudioRoute } from './services/audioRoute';
import { buildAsrOptions } from './services/asrOptions';
import { revealWindow, toggleWindowVisibility, windowIsShown } from './windows/visibility';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { release } from 'os';
import { join } from 'path';
import {
  captureKindForPlatform,
} from '../shared/platform';
import { AsrHost } from './asrHost';
import {
  buildDiagnosticsReport,
  recentDiagnosticErrors,
  recordDiagnosticError,
} from './diagnostics';
import { openExternalUrl } from './externalLinks';
import { resolveTestApiKey, runProviderTest, withoutCandidateKey } from './providerTest';
import { getResourceRoot } from './resourcePaths';
import { SettingsStore, plainCipher, type SecretCipher } from './settings';
import { SETUP_READY_MARKER, createSetupWindow } from './setupWindow';
import { AppTray, trayIconPath } from './tray';
import { isRendererCommand, type TrayCommand, type TrayMenuState } from '../shared/trayMenu';
import { KnowledgeStore } from './knowledge';
import { SessionStore } from './sessions';
import { importDocuments } from './services/documents';
import type { ReferenceDocument } from '../shared/protocol';
import { DOC_EXTENSIONS, extractDocText } from './docparse';
import { basename } from 'path';
import { chatOnce, chatStream, type ChatResult } from './llm/adapter';
import { runInterview } from './llm/interview';
import type { InterviewRequest, InterviewResult } from '../shared/interview';
import { visionChat } from './llm/vision';
import { safeVisionError } from './llm/visionErrors';
import {
  buildAnswerMessages,
  buildMemoUpdateMessages,
  buildPrewarmMessages,
  buildStablePrefix,
  buildTranslateMessages,
  buildVisionMessages,
  clampMemo,
} from './llm/prompts';
import type { AppInfo, PublicSettings, UiLang } from '../shared/protocol';
import {
  IPC,
  type AsrEvent,
  type LlmAskPayload,
  type LlmEvent,
  type OnboardingCompletePayload,
  type OnboardingProgressPatch,
  type ProviderTestRequest,
  type ProviderTestResult,
  type SettingsPatch,
} from '../shared/protocol';
import { mainStrings } from './uiStrings';


/** tray 「检查更新」 (Phase 4). A real updater is Phase 5; until then the honest
 * answer is the releases page, opened through the same allowlist as every other
 * documentation link. */

/** Region-selection overlay: shows the captured screen as an opaque bg (so a
 * content-protected window never renders black locally) and lets the user drag
 * a rectangle. Uses window.offerme from the shared preload. */
const regionOverlayHtml = (tip: string) => `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;cursor:crosshair;user-select:none}
#img{position:fixed;inset:0;width:100vw;height:100vh;object-fit:fill}
#dim{position:fixed;inset:0;background:rgba(0,0,0,0.35)}
#sel{position:fixed;display:none;border:2px solid #2a6df4;box-shadow:0 0 0 9999px rgba(0,0,0,0.35)}
#tip{position:fixed;top:14px;left:50%;transform:translateX(-50%);color:#fff;background:rgba(0,0,0,0.65);padding:6px 14px;border-radius:8px;font:13px 'Microsoft YaHei',sans-serif;z-index:9}
</style></head><body>
<img id="img"/><div id="dim"></div><div id="sel"></div>
<div id="tip">${tip}</div>
<script>
(async()=>{try{const u=await window.offerme.regionImage();if(u){document.getElementById('img').src=u;}}catch(e){}})();
let sx,sy,drag=false;const sel=document.getElementById('sel'),dim=document.getElementById('dim');
function rect(e){return{x:Math.min(sx,e.clientX),y:Math.min(sy,e.clientY),width:Math.abs(e.clientX-sx),height:Math.abs(e.clientY-sy)};}
function upd(e){const r=rect(e);sel.style.left=r.x+'px';sel.style.top=r.y+'px';sel.style.width=r.width+'px';sel.style.height=r.height+'px';}
addEventListener('mousedown',e=>{drag=true;sx=e.clientX;sy=e.clientY;dim.style.display='none';sel.style.display='block';upd(e);});
addEventListener('mousemove',e=>{if(drag)upd(e);});
addEventListener('mouseup',e=>{if(!drag)return;drag=false;const r=rect(e);if(r.width>4&&r.height>4)window.offerme.regionRect(r);else window.offerme.regionCancel();});
addEventListener('keydown',e=>{if(e.key==='Escape')window.offerme.regionCancel();});
</script></body></html>`;

// OfferMe owns its application identity, keychain namespace and user profile.
// Other applications and earlier design previews are never read or migrated implicitly.
app.setName('OfferMe');
app.setPath('userData', join(app.getPath('appData'), 'OfferMe'));

// E2E/demo hook: run against an isolated profile — must precede the
// single-instance lock so a test instance never collides with a real one
if (process.env.OFFERME_USERDATA) app.setPath('userData', process.env.OFFERME_USERDATA);

// Support probe: reports only display/source IDs and permission state. It never
// saves or prints screen pixels, and can run while the main app is open.
if (process.argv.includes('--screen-probe')) {
  void app.whenReady().then(async () => {
    const access = systemPreferences.getMediaAccessStatus('screen');
    const displays = screen.getAllDisplays().map((d) => ({ id: d.id, internal: d.internal, label: d.label }));
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 2560, height: 1440 } });
    ipcMain.handle(IPC.regionImage, () => null);
    const overlay = new BrowserWindow({ show: false, webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true } });
    await overlay.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(regionOverlayHtml('probe')));
    const preloadAvailable = await overlay.webContents.executeJavaScript('typeof window.offerme?.regionImage === "function"');
    overlay.close();
    console.log(JSON.stringify({ access, displays, preloadAvailable, sources: sources.map((s) => ({ displayId: s.display_id, empty: s.thumbnail.isEmpty(), encodedLength: s.thumbnail.toDataURL().length })) }));
    app.quit();
  }).catch((error) => { console.error('Screen probe failed:', (error as Error).message); app.exit(1); });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  bootstrap();
}

function bootstrap(): void {
  let win: BrowserWindow | null = null;
  /** first-run wizard window; mutually exclusive with `win` until completion */
  let setupWin: BrowserWindow | null = null;
  /** the wizard was reopened from a running main window (设置 → 重新运行配置
   * 向导 / the upgrade notice). Re-run mode never quits the app. */
  let setupRerun = false;
  let settings: SettingsStore;
  let knowledge: KnowledgeStore;
  let sessionStore: SessionStore;
  let osLang: UiLang = 'zh';
  /** set by before-quit so window handlers stop prompting mid-shutdown */
  let quitting = false;
  /** an ASR-affecting settings patch arrived while the wizard owned the flow */
  let pendingAsrRestart = false;
  /** renderer capture lifecycle; the tray menu and the diagnostics report read it */
  let capturing = false;
  const asr = new AsrHost();
  const tray = new AppTray();

  /** main-process strings in the current UI language */
  const T = () => mainStrings(settings.data.ui.lang, osLang);

  /** Native application menu follows the saved UI language. */
  function refreshApplicationMenu(): void {
    if (process.platform === 'darwin') {
      const zh = settings.getPublic().ui.lang === 'zh';
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: 'OfferMe', submenu: [
          { role: 'about', label: zh ? '关于 OfferMe' : 'About OfferMe' }, { type: 'separator' },
          { role: 'services' }, { type: 'separator' },
          { role: 'hide', label: zh ? '隐藏 OfferMe' : 'Hide OfferMe' }, { role: 'hideOthers' }, { role: 'unhide' },
          { type: 'separator' }, { role: 'quit', label: zh ? '退出 OfferMe' : 'Quit OfferMe' },
        ] },
        { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
      ]));
    }
  }

  /** getPublic() + real knowledge char count (KB lives outside settings.json) */
  function publicSettings(): PublicSettings {
    const pub = settings.getPublic();
    pub.knowledge = { chars: knowledge.chars };
    return pub;
  }

  async function startAsr(): Promise<void> {
    asr.start(buildAsrOptions(settings));
  }

  const safeCipher: SecretCipher = {
    available: () => safeStorage.isEncryptionAvailable(),
    secure: true,
    encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
    decrypt: (b64) => safeStorage.decryptString(Buffer.from(b64, 'base64')),
  };

  function cipher(): SecretCipher {
    if (safeCipher.available()) return safeCipher;
    console.warn('[security] OS secret storage unavailable; API keys will only be obfuscated');
    return plainCipher;
  }

  // ---- window visibility + system tray ----------------------------------
  // Quit/hide matrix (Phase 4):
  //   hide  (hotkey / 「—」 / tray toggle) -> window stays alive, app keeps
  //         running, tray is the way back; NEVER quits.
  //   quit  (titlebar ✕ / tray 退出 / OS shutdown) -> app.quit() -> before-quit
  //         reaps the ASR utilityProcess, the python sidecar and the tray.
  //   first-run wizard closed without completing -> app.quit() (Phase 2), since
  //         nothing is configured and no main window exists yet.
  //   re-run wizard closed -> main window keeps running; window-all-closed does
  //         not fire because the overlay is still open (possibly hidden).

  function showWindow(): void { revealWindow(win); }
  function toggleWindow(): void { toggleWindowVisibility(win); }
  function trayState(): TrayMenuState {
    return { windowVisible: windowIsShown(win), capturing };
  }

  /** rebuild the tray menu — call after anything the menu shows has changed */
  function refreshTray(): void {
    tray.refresh();
  }

  function handleTrayCommand(command: TrayCommand): void {
    if (command === 'quit') {
      app.quit();
      return;
    }
    if (command === 'toggle-window') {
      toggleWindow();
      return;
    }
    if (command === 'check-updates') {
      void openExternalUrl('https://github.com/Xiao-0309/OfferMe/releases');
      return;
    }
    if (isRendererCommand(command)) {
      // capture, sessions and the panels live in the renderer; a hidden window
      // would swallow the result, so make it visible first
      showWindow();
      win?.webContents.send(IPC.trayCommand, { command });
    }
  }

  function ensureTray(): void {
    if (tray.exists) return;
    tray.create({
      iconPath: trayIconPath(getResourceRoot()),
      labels: () => T().tray,
      state: trayState,
      onCommand: handleTrayCommand,
      onClick: toggleWindow,
      onDoubleClick: showWindow,
    });
  }

  /** one-shot balloon the first time the window disappears (spec §A) */
  function noticeWindowHidden(): void {
    if (!tray.exists || settings.data.ui.trayNoticeShown) return;
    settings.applyPatch({ ui: { trayNoticeShown: true } });
    const t = T();
    tray.notifyHidden(t.trayNoticeTitle, t.trayNoticeBody);
    console.log('[tray] hide notice shown once');
  }

  /**
   * 开机自动启动. Deliberately inert in development: `setLoginItemSettings`
   * would register the electron.exe dev launcher (and on Linux Electron does
   * not implement it at all), so the stored intent is kept and applied by the
   * installed build instead.
   */
  function applyAutoLaunch(enabled: boolean): void {
    if (process.platform === 'linux') return;
    if (!app.isPackaged) {
      console.log(`[autolaunch] ${enabled ? 'on' : 'off'} stored; not applied in a dev build`);
      return;
    }
    try {
      app.setLoginItemSettings({ openAtLogin: enabled });
    } catch (e) {
      console.warn('[autolaunch] could not be applied:', (e as Error).message);
    }
  }

  /** the OS is the source of truth; reconcile it with the stored intent once */
  function syncAutoLaunch(): void {
    if (process.platform === 'linux' || !app.isPackaged) return;
    const wanted = !!settings.data.ui.autoLaunch;
    try {
      if (app.getLoginItemSettings().openAtLogin !== wanted) applyAutoLaunch(wanted);
    } catch (e) {
      console.warn('[autolaunch] could not be read:', (e as Error).message);
    }
  }

  function registerHotkeys(): void {
    globalShortcut.unregisterAll();
    const toggle = settings.data.ui.hotkeyToggle;
    const shot = settings.data.ui.hotkeyShot;
    try {
      if (toggle) {
        const ok = globalShortcut.register(toggle, () => toggleWindow());
        if (!ok) console.warn(`[main] hotkey ${toggle} registration failed (in use?)`);
      }
      if (shot) {
        const ok = globalShortcut.register(shot, () => win?.webContents.send(IPC.shotHotkey));
        if (!ok) console.warn(`[main] shot hotkey ${shot} registration failed (in use?)`);
      }
    } catch (e) {
      console.warn('[main] hotkey register error:', (e as Error).message);
    }
  }

  function createWindow(): void {
    win = new BrowserWindow({
      width: 1240,
      height: 800,
      minWidth: 880,
      minHeight: 600,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      resizable: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setContentProtection(settings.data.ui.stealth);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());

    win.webContents.on('did-finish-load', () => {
      // replay cached ASR state for late-attaching renderer
      if (asr.lastReady) win?.webContents.send(IPC.asrEvent, asr.lastReady);
      if (asr.lastStatus) win?.webContents.send(IPC.asrEvent, asr.lastStatus);
      if (process.env.OFFERME_AUTOSTART === '1') {
        // executeJavaScript(code, true) supplies the user gesture that
        // getDisplayMedia needs — used by the E2E smoke test.
        void win?.webContents.executeJavaScript(
          'window.__offermeAutoStart && window.__offermeAutoStart()',
          true,
        );
      }
      // E2E: exercise the FULL renderer->IPC->main->LLM->stream->renderer path.
      if (process.env.OFFERME_E2E_LLM) {
        const q = process.env.OFFERME_E2E_LLM;
        const js = `(async()=>{const d=[];const done=new Promise(r=>{const off=window.offerme.onLlmEvent(e=>{if(e.kind==='delta')d.push(e.text);else if(e.kind==='done'){off();r({ok:true,text:e.text||d.join('')});}else if(e.kind==='error'){off();r({ok:false,error:e.message});}});});window.offerme.llmAsk({requestId:'e2e-llm',mode:'free',freeQuestion:${JSON.stringify(q)},recentTranscript:[]});return await done;})()`;
        void win?.webContents
          .executeJavaScript(js, true)
          .then((r) => console.log('[e2e-llm]', JSON.stringify(r)))
          .catch((e) => console.log('[e2e-llm] threw', (e as Error).message));
      }
      // Visual QA of the main window (same spirit as OFFERME_SETUP_SHOT for the
      // wizard): open the settings panel, let it paint, capture a PNG.
      if (process.env.OFFERME_MAIN_SHOT) {
        const dir = process.env.OFFERME_MAIN_SHOT;
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const shoot = async (name: string): Promise<void> => {
          const image = await win?.webContents.capturePage();
          if (!image) return;
          mkdirSync(dir, { recursive: true });
          const file = join(dir, `${name}.png`);
          writeFileSync(file, image.toPNG());
          console.log(`[main] screenshot ${file}`);
        };
        void (async () => {
          try {
            await win?.webContents.executeJavaScript(
              'window.__offermeOpenSettings && window.__offermeOpenSettings()',
              true,
            );
            await wait(1200);
            await shoot('main-settings-common');
            // expand 高级 and scroll to it, so the collapsed half is reviewable too
            await win?.webContents.executeJavaScript(
              `(()=>{const p=document.querySelector('.settings');if(!p)return 0;p.querySelectorAll('details').forEach(d=>d.open=true);p.scrollTop=p.scrollHeight;return p.scrollHeight;})()`,
            );
            await wait(600);
            await shoot('main-settings-advanced');
          } catch (e) {
            console.warn('[main] screenshot failed:', (e as Error).message);
          }
        })();
      }
      if (process.env.OFFERME_E2E_SHOT) {
        const q = process.env.OFFERME_E2E_SHOT;
        const js = `(async()=>{const d=[];const done=new Promise(r=>{const off=window.offerme.onLlmEvent(e=>{if(e.kind==='delta')d.push(e.text);else if(e.kind==='done'){off();r({ok:true,text:e.text||d.join('')});}else if(e.kind==='error'){off();r({ok:false,error:e.message});}});});window.offerme.shotAsk({requestId:'e2e-shot',question:${JSON.stringify(q)}});return await done;})()`;
        void win?.webContents
          .executeJavaScript(js, true)
          .then((r) => console.log('[e2e-shot]', JSON.stringify(r)))
          .catch((e) => console.log('[e2e-shot] threw', (e as Error).message));
      }
    });

    // the tray menu shows 显示/隐藏窗口, so it has to follow the real state —
    // whichever of the four hide paths was used (hotkey, 「—」, tray, IPC)
    // "where did my window go" is THE support question for a frameless,
    // taskbar-less, content-protected overlay, so both transitions are logged
    win.on('show', () => {
      console.log('[window] shown');
      refreshTray();
    });
    win.on('hide', () => {
      console.log('[window] hidden');
      refreshTray();
      noticeWindowHidden();
    });
    win.on('minimize', refreshTray);

    win.on('closed', () => {
      win = null;
    });

    if (process.env.ELECTRON_RENDERER_URL) {
      void win.loadURL(process.env.ELECTRON_RENDERER_URL);
    } else {
      void win.loadFile(join(__dirname, '../renderer/index.html'));
    }

    // the tray belongs to the running app, not to the first-run wizard: an
    // unconfigured machine that closes the wizard must still quit (Phase 2)
    ensureTray();
  }

  /** normal boot: warm the ASR worker, bind hotkeys, show the overlay */
  function startMainApp(): void {
    void startAsr();
    registerHotkeys();
    syncAutoLaunch();
    createWindow();
  }

  /**
   * First-run gate. While the wizard is up there is no ASR worker, no python
   * sidecar, no cloud connection and no LLM prewarm — an unconfigured machine
   * must not spawn anything.
   */
  function openSetupWindow(rerun = false): void {
    if (setupWin) {
      if (setupWin.isMinimized()) setupWin.restore();
      setupWin.show();
      setupWin.focus();
      return;
    }
    setupRerun = rerun;
    const w = createSetupWindow();
    setupWin = w;

    // E2E: drive the wizard->main-app handover without a human click
    if (process.env.OFFERME_E2E_ONBOARDING_COMPLETE === '1') {
      w.webContents.on('did-finish-load', () => {
        void w.webContents.executeJavaScript('window.offermeSetup.completeOnboarding({})', true);
      });
    }

    w.on('close', (e) => {
      // completion closes this window programmatically, an OS shutdown /
      // app.quit() must never be blocked by a modal, and a re-run just puts
      // the user back into a working app — no prompt in any of those cases
      if (quitting || setupRerun || settings.data.onboarding.completed) return;
      const t = T();
      const choice = dialog.showMessageBoxSync(w, {
        type: 'warning',
        title: t.setupQuitTitle,
        message: t.setupQuitTitle,
        detail: t.setupQuitMessage,
        buttons: [t.setupQuitConfirm, t.setupQuitCancel],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (choice !== 0) e.preventDefault();
    });

    w.on('closed', () => {
      const wasRerun = setupRerun;
      setupWin = null;
      setupRerun = false;
      if (wasRerun) {
        // keys saved before the user backed out still have to reach the engine
        if (pendingAsrRestart) {
          pendingAsrRestart = false;
          void asr.stop().then(() => startAsr());
        }
        win?.focus();
        return;
      }
      // first-run launch closed without finishing => nothing is configured and
      // there is no other window; Phase 4 adds a tray
      if (!settings.data.onboarding.completed) app.quit();
    });
  }

  app.whenReady().then(() => {
    app.setAboutPanelOptions({ applicationName: 'OfferMe', applicationVersion: app.getVersion() });
    // Audio routing is opt-in through the saved native route state.
    const audioRouteOptions = {
      platform: process.platform, packaged: app.isPackaged,
      resourceRoot: getResourceRoot(), dataDirectory: app.getPath('userData'),
      isolated: !!process.env.OFFERME_USERDATA,
    };
    void configureAudioRoute(audioRouteOptions);

    // users who never chose a UI language get their OS language (zh → zh, else en)
    osLang = app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en';
    settings = new SettingsStore(join(app.getPath('userData'), 'settings.json'), cipher(), osLang);
    refreshApplicationMenu();
    knowledge = new KnowledgeStore(join(app.getPath('userData'), 'knowledge.md'));
    sessionStore = new SessionStore(join(app.getPath('userData'), 'sessions.json'));

    // Electron's `audio: loopback` display-media source is Windows-only.
    // macOS/Linux use a selectable ordinary input in the renderer instead.
    if (captureKindForPlatform(process.platform) === 'loopback') {
      session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
        desktopCapturer
          .getSources({ types: ['screen'] })
          .then((sources) => callback({ video: sources[0], audio: 'loopback' }))
          .catch((e) => {
            console.error('[main] display media handler failed:', e);
            callback({});
          });
      });
    }

    // ---- IPC ----
    ipcMain.handle(IPC.audioRouteCheck, (_e, prepare: unknown) => checkAudioRoute(audioRouteOptions, prepare === true));
    ipcMain.on(IPC.capturePcm, (_e, buf: ArrayBuffer, captureTs: number, channel: 'them' | 'me') => {
      asr.sendPcm(buf, captureTs, channel === 'me' ? 'me' : 'them');
    });

    // ---- P1-6: DeepSeek prefix-cache prewarm + keep-warm while capturing ----
    // One max_tokens=1 request with the byte-identical stable prefix builds the
    // provider-side KV cache, so the first real answer prefills at 0.1x price
    // and lower latency. Re-ping when the cache would go cold (same pattern as
    // the ASR 45s keep-warm). Real answer requests refresh the cache themselves.
    const PREWARM_IDLE_MS = 4 * 60_000;
    let lastPrefix: string | null = null;
    let lastPrefixActivity = 0; // last time the answer prefix hit the provider
    let keepWarmTimer: NodeJS.Timeout | null = null;

    /** same material fallback as llmAsk — prewarm MUST match real requests byte-for-byte */
    function stablePrefixFor(resume?: string, jd?: string, documents?: ReferenceDocument[]): string {
      const hasMaterial = !!(resume || jd || documents?.some((doc) => doc.enabled));
      const effResume = resume || (hasMaterial ? '' : knowledge.text);
      return buildStablePrefix(effResume, jd ?? '', settings.data.llm.answerLang, documents);
    }

    async function doPrewarm(prefix: string, reason: string): Promise<void> {
      const apiKey = settings.getLlmApiKey();
      if (!apiKey || settings.data.llm.answerWithVision) return; // vision path ≠ DeepSeek
      lastPrefix = prefix;
      lastPrefixActivity = Date.now();
      try {
        const r = await chatOnce(
          { baseUrl: settings.data.llm.baseUrl, model: settings.data.llm.model, apiKey },
          buildPrewarmMessages(prefix),
          { maxTokens: 1 },
        );
        console.log(
          `[prewarm] ${reason}: cache_hit=${r.usage?.prompt_cache_hit_tokens ?? '?'} cache_miss=${r.usage?.prompt_cache_miss_tokens ?? '?'} prompt=${r.usage?.prompt_tokens ?? '?'}`,
        );
      } catch (e) {
        console.warn('[prewarm] failed:', (e as Error).message);
      }
    }

    ipcMain.on(
      IPC.llmPrewarm,
      (_e, payload: { resume?: string; jd?: string; documents?: ReferenceDocument[]; immediate?: boolean; invalidateOnly?: boolean } = {}) => {
        if (payload.invalidateOnly) { lastPrefix = null; return; }
        const prefix = stablePrefixFor(payload.resume, payload.jd, payload.documents);
        const dirty = prefix !== lastPrefix;
        const cold = Date.now() - lastPrefixActivity >= PREWARM_IDLE_MS;
        if (!dirty && !cold) return;
        if (payload.immediate || capturing) {
          void doPrewarm(prefix, dirty ? 'dirty' : 'refresh');
        } else {
          lastPrefix = null; // mark stale; the next ▶ prewarm sees dirty and reheats
        }
      },
    );

    // last-known capture lifecycle, for the diagnostics report only
    let lastCaptureStartedAt: string | undefined;
    let lastCaptureStoppedAt: string | undefined;

    ipcMain.on(IPC.captureStarted, () => {
      console.log('[main] capture started');
      lastCaptureStartedAt = new Date().toISOString();
      capturing = true;
      refreshTray(); // 开始转写 -> 停止转写
      if (!keepWarmTimer) {
        keepWarmTimer = setInterval(() => {
          if (!capturing || !lastPrefix) return;
          if (Date.now() - lastPrefixActivity >= PREWARM_IDLE_MS) {
            void doPrewarm(lastPrefix, 'keep-warm');
          }
        }, 60_000);
      }
    });
    ipcMain.on(IPC.captureStopped, () => {
      console.log('[main] capture stopped');
      lastCaptureStoppedAt = new Date().toISOString();
      capturing = false;
      refreshTray();
      if (keepWarmTimer) {
        clearInterval(keepWarmTimer);
        keepWarmTimer = null;
      }
      asr.flush();
    });
    ipcMain.handle(IPC.settingsGet, () => publicSettings());
    // pull-based replay: renderer asks after subscribing, so instant-ready
    // cloud engines can't race the subscription (stuck "模型加载中" bug)
    ipcMain.handle(IPC.asrReplay, () => ({ ready: asr.lastReady, status: asr.lastStatus }));
    ipcMain.handle(IPC.settingsSet, (_e, patch: SettingsPatch) => {
      settings.applyPatch(patch);
      if (patch.ui?.hotkeyToggle !== undefined || patch.ui?.hotkeyShot !== undefined) {
        registerHotkeys();
      }
      if (patch.ui?.stealth !== undefined) {
        win?.setContentProtection(patch.ui.stealth);
      }
      // the tray menu is a snapshot: rebuild it in the newly chosen language
      if (patch.ui?.lang !== undefined) { refreshTray(); refreshApplicationMenu(); }
      if (patch.ui?.autoLaunch !== undefined) applyAutoLaunch(patch.ui.autoLaunch);
      // backend/cloud change => rebuild the ASR worker with the new engine.
      // language alone can hot-update without a restart.
      if (
        patch.asr &&
        (patch.asr.backend !== undefined ||
          patch.asr.cloud !== undefined ||
          patch.asr.realtime !== undefined)
      ) {
        // While the wizard is up the engine must NOT be rebuilt per key save:
        // on a first run nothing is configured yet (a restart would spawn the
        // unconfigured cloud engine), and in a re-run it
        // would bounce the live engine once per card. The wizard writes its
        // plan as one final patch; the restart happens exactly once after it.
        if (setupWin || !settings.data.onboarding.completed) pendingAsrRestart = true;
        else void asr.stop().then(() => startAsr());
      } else if (patch.asr?.language) {
        asr.setLanguage(patch.asr.language);
      }
      return publicSettings();
    });
    // ---- first-run wizard state (settings v2) ----
    let wizardReadyLogged = false;
    ipcMain.handle(IPC.onboardingGet, (e) => {
      // one-shot boot marker: the wizard's own renderer reached main, which
      // proves setup.html loaded, its module graph ran and the setup preload
      // bridge is live. tools/packaged-smoke.mjs asserts it.
      if (!wizardReadyLogged && setupWin && e.sender === setupWin.webContents) {
        wizardReadyLogged = true;
        console.log(SETUP_READY_MARKER);
      }
      return settings.getOnboarding();
    });
    ipcMain.handle(IPC.onboardingSaveProgress, (_e, patch: OnboardingProgressPatch = {}) =>
      settings.saveOnboardingProgress(patch ?? {}),
    );
    ipcMain.handle(IPC.onboardingComplete, (_e, payload: OnboardingCompletePayload = {}) => {
      const state = settings.completeOnboarding(payload ?? {});
      // create the main window BEFORE closing the wizard: closing the last
      // window first would fire window-all-closed and quit the app mid-handover
      if (!win) {
        // startMainApp() already builds the engine from the finished settings
        startMainApp();
      } else if (pendingAsrRestart) {
        // re-run: the main window kept running, so apply the deferred rebuild
        void asr.stop().then(() => startAsr());
      }
      pendingAsrRestart = false;
      setupWin?.close();
      return state;
    });
    // main window -> "重新运行配置向导" / the upgrade notice
    ipcMain.handle(IPC.onboardingRerun, () => {
      openSetupWindow(true);
      return true;
    });

    // ---- app shell services (wizard + main window) ----
    // The renderer never navigates: window.open is denied and will-navigate is
    // prevented, so documentation links come back here to be validated.
    ipcMain.handle(IPC.interviewSourceOpen, async (event, sourceId: unknown) => {
      if (event.sender !== win?.webContents) return false;
      const url = interviewSourceUrl(sourceId);
      if (!url) return false;
      try { await shell.openExternal(url); return true; } catch { return false; }
    });
    ipcMain.handle(IPC.externalOpen, async (_e, url: unknown) => {
      const doc = bundledDocFile(url);
      if (doc) {
        const root = app.isPackaged ? join(getResourceRoot(), 'docs') : app.getAppPath();
        const file = app.isPackaged || ['LICENSE', 'UPSTREAM.md', 'CHANGELOG.md', 'CONTRIBUTING.md'].includes(doc)
          ? join(root, doc) : join(root, 'docs', doc);
        return (await shell.openPath(file)) === '';
      }
      return openExternalUrl(url);
    });
    // read on an explicit paste-button click only — never polled
    ipcMain.handle(IPC.clipboardReadText, () => clipboard.readText());
    ipcMain.handle(
      IPC.appGetInfo,
      (): AppInfo => ({
        version: app.getVersion(),
        platform: process.platform,
        packaged: app.isPackaged,
      }),
    );

    // ---- provider connection tests (Phase 3) ----
    // Runs ONLY on an explicit user action from the wizard or Settings. The
    // candidate key lives in a local const for the duration of one call: it is
    // never persisted here, never logged, and never travels back to the
    // renderer inside the result.
    ipcMain.handle(
      IPC.providerTest,
      async (_e, incoming: ProviderTestRequest): Promise<ProviderTestResult> => {
        const req = incoming ?? ({} as ProviderTestRequest);
        const apiKey = resolveTestApiKey(req, (slot) => settings.getApiKeyForSlot(slot));
        // the plaintext candidate stops here: everything downstream sees a
        // request without it, and the key only as a separate argument
        const request = withoutCandidateKey(req);
        const result = await runProviderTest(
          { ...request, language: request.language ?? settings.data.asr.language },
          apiKey,
        );
        // one dedicated write; applyPatch() would restart the ASR engine
        if (request.slot) {
          settings.recordVerification(request.slot, {
            lastTestAt: new Date().toISOString(),
            lastTestOk: result.ok,
            lastTestCode: result.code,
            latencyMs: result.latencyMs,
          });
        }
        if (!result.ok) {
          recordDiagnosticError(
            `provider-test/${request.capability}`,
            `${result.code} (${request.providerId} ${request.model})`,
          );
        }
        console.log(
          `[provider-test] ${request.capability} ${request.providerId} -> ${result.code} (${result.latencyMs ?? '?'}ms)`,
        );
        return result;
      },
    );

    // ---- local diagnostics (Phase 3) ----
    // Purely local: built on request, returned to the renderer for the user to
    // copy. Nothing is uploaded, nothing is written to disk, and the builder
    // never receives a key, a transcript or any knowledge-base text.
    ipcMain.handle(IPC.diagnosticsGet, (): string => {
      const ready = asr.lastReady?.kind === 'ready' ? asr.lastReady : null;
      const status = asr.lastStatus?.kind === 'status' ? asr.lastStatus : null;
      return buildDiagnosticsReport({
        appVersion: app.getVersion(),
        packaged: app.isPackaged,
        platform: process.platform,
        arch: process.arch,
        osRelease: release(),
        electronVersion: process.versions.electron,
        nodeVersion: process.versions.node,
        uiLang: osLang,
        settings: settings.data,
        weakCrypto: settings.getPublic().weakCrypto,
        knowledgeChars: knowledge.chars,
        capture: {
          active: capturing,
          lastStartedAt: lastCaptureStartedAt,
          lastStoppedAt: lastCaptureStoppedAt,
        },
        asr: {
          ready: !!ready,
          ep: ready?.ep,
          gpuSuspect: ready?.gpuSuspect,
          state: status?.state,
        },
        errors: recentDiagnosticErrors(),
        generatedAt: new Date(),
      });
    });

    ipcMain.handle(IPC.logsOpenFolder, async (): Promise<boolean> => {
      // userData holds settings.json, sessions.json and knowledge.md -- the
      // exact folder a user needs when asked to check or wipe their data
      const err = await shell.openPath(app.getPath('userData'));
      if (err) console.warn('[diagnostics] could not open the data folder:', err);
      return err === '';
    });

    ipcMain.handle(IPC.knowledgeImport, async () => {
      const r = await dialog.showOpenDialog({
        title: T().kbImportTitle,
        filters: [{ name: 'Markdown/Text', extensions: ['md', 'markdown', 'txt'] }],
        properties: ['openFile'],
      });
      if (!r.canceled && r.filePaths[0]) {
        try {
          knowledge.setFromText(readFileSync(r.filePaths[0], 'utf8'));
        } catch (e) {
          console.error('[knowledge] import failed:', (e as Error).message);
        }
      }
      return { chars: knowledge.chars };
    });
    ipcMain.handle(IPC.knowledgeClear, () => {
      knowledge.clear();
      return { chars: knowledge.chars };
    });
    ipcMain.handle(IPC.knowledgePick, async (_e, slot: 'resume' | 'jd' = 'resume') => {
      const r = await dialog.showOpenDialog({
        title: slot === 'jd' ? T().pickJdTitle : T().pickResumeTitle,
        filters: [{ name: T().docFilter, extensions: [...DOC_EXTENSIONS] }],
        properties: ['openFile'],
      });
      if (r.canceled || !r.filePaths[0]) return null;
      try {
        // deterministic parse (mammoth / pdf-parse) — no LLM in the loop;
        // '' for scanned PDFs, the renderer warns the user
        const text = await extractDocText(r.filePaths[0]);
        return { name: basename(r.filePaths[0]), text, chars: text.length };
      } catch (e) {
        console.error('[knowledge] pick failed:', (e as Error).message);
        return { name: basename(r.filePaths[0]), text: '', chars: 0, error: 'parse-failed' };
      }
    });
    ipcMain.handle(IPC.documentsPick, async (_e, kind: unknown) => {
      if (kind !== 'project' && kind !== 'paper') throw new Error('Invalid document category');
      const selection = await dialog.showOpenDialog({
        title: kind === 'paper' ? '添加论文 / Add papers' : '添加项目资料 / Add project documents',
        filters: [{ name: 'PDF / Word / Text', extensions: [...DOC_EXTENSIONS] }],
        properties: ['openFile', 'multiSelections'],
      });
      if (selection.canceled) return null;
      return importDocuments(selection.filePaths, kind);
    });
    ipcMain.handle(IPC.sessionsLoad, () => sessionStore.load());
    ipcMain.on(IPC.sessionsSave, (_e, data) => sessionStore.save(data));

    const screenshotDisplay = () => {
      const selected = settings.data.ui.screenshotDisplay ?? 'internal';
      const displays = screen.getAllDisplays();
      if (selected.startsWith('display:')) {
        const id = Number(selected.slice('display:'.length));
        const match = displays.find((display) => display.id === id);
        if (match) return match;
      }
      if (selected === 'primary') return screen.getPrimaryDisplay();
      return displays.find((display) => display.internal) ?? screen.getPrimaryDisplay();
    };
    const screenshotSource = async (disp: Electron.Display, size: { width: number; height: number }) => {
      let sources: Electron.DesktopCapturerSource[];
      try {
        sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
      } catch (error) {
        recordDiagnosticError('screenshot', (error as Error).message);
        throw new Error(systemPreferences.getMediaAccessStatus('screen') === 'granted' ? 'SCREEN_CAPTURE_FAILED' : 'SCREEN_PERMISSION');
      }
      const source = sources.find((s) => s.display_id === String(disp.id)) ?? (sources.length === 1 ? sources[0] : undefined);
      if (!source || source.thumbnail.isEmpty()) {
        throw new Error(systemPreferences.getMediaAccessStatus('screen') === 'granted' ? 'SCREEN_SOURCE_MISSING' : 'SCREEN_PERMISSION');
      }
      return source;
    };
    ipcMain.handle(IPC.screenDisplays, () => {
      const displays = screen.getAllDisplays();
      const hasInternal = displays.some((display) => display.internal);
      const primaryId = screen.getPrimaryDisplay().id;
      return displays.map((display, index) => ({
        value: display.internal ? 'internal' : !hasInternal && display.id === primaryId ? 'primary' : `display:${display.id}`,
        label: display.label || `Display ${index + 1}`,
        internal: display.internal,
      }));
    });

    // Region selection uses content protection, which is only best-effort on
    // recent macOS ScreenCaptureKit apps. The hotkey below avoids opening a
    // selector at all; it cannot guarantee that a screen share hides OfferMe.
    ipcMain.handle(IPC.screenCapture, async () => {
      const disp = screenshotDisplay();
      const source = await screenshotSource(disp, { width: 1600, height: 900 });
      return source.thumbnail.toDataURL();
    });

    // ---- region screenshot: capture full screen, then crop a selected region ----
    let regionResolve: ((r: { x: number; y: number; width: number; height: number } | null) => void) | null = null;
    let pendingRegionImage: string | null = null;
    let regionWin: BrowserWindow | null = null;

    ipcMain.handle(IPC.regionImage, () => pendingRegionImage);
    ipcMain.on(IPC.regionRect, (_e, r) => {
      const f = regionResolve;
      regionResolve = null;
      regionWin?.close();
      f?.(r);
    });
    ipcMain.on(IPC.regionCancel, () => {
      const f = regionResolve;
      regionResolve = null;
      regionWin?.close();
      f?.(null);
    });

    ipcMain.handle(IPC.regionPick, async () => {
      const disp = screenshotDisplay();
      const sf = disp.scaleFactor;
      const w = Math.round(disp.size.width * sf);
      const h = Math.round(disp.size.height * sf);
      const src = await screenshotSource(disp, { width: w, height: h });
      const full = src.thumbnail;
      pendingRegionImage = full.toDataURL();
      let overlayLoadFailed = false;

      const rect = await new Promise<{ x: number; y: number; width: number; height: number } | null>((resolve) => {
        regionResolve = resolve;
        const b = disp.bounds;
        const ov = new BrowserWindow({
          x: b.x,
          y: b.y,
          width: b.width,
          height: b.height,
          frame: false,
          show: false,
          alwaysOnTop: true,
          skipTaskbar: true,
          hasShadow: false,
          resizable: false,
          movable: false,
          fullscreenable: false,
          enableLargerThanScreen: true,
          webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true },
        });
        regionWin = ov;
        ov.setContentProtection(true); // best-effort capture protection
        ov.setAlwaysOnTop(true, 'screen-saver');
        if (process.platform === 'darwin') ov.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        ov.on('closed', () => {
          if (regionResolve) {
            const f = regionResolve;
            regionResolve = null;
            f(null);
          }
          regionWin = null;
        });
        void ov.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(regionOverlayHtml(T().regionTip)))
          .then(() => { if (!ov.isDestroyed()) { ov.show(); ov.focus(); } })
          .catch(() => { overlayLoadFailed = true; if (!ov.isDestroyed()) ov.close(); });
      });

      const img = pendingRegionImage;
      pendingRegionImage = null;
      if (overlayLoadFailed) throw new Error('SCREEN_OVERLAY_FAILED');
      if (!rect || rect.width < 4 || rect.height < 4 || !img) return null;
      try {
        const cropped = full.crop({
          x: Math.round(rect.x * sf),
          y: Math.round(rect.y * sf),
          width: Math.round(rect.width * sf),
          height: Math.round(rect.height * sf),
        });
        return cropped.toDataURL();
      } catch (e) {
        console.error('[region] crop failed:', (e as Error).message);
        return null;
      }
    });
    ipcMain.handle(IPC.stealthSet, (_e, on: boolean) => {
      settings.applyPatch({ ui: { stealth: on } });
      win?.setContentProtection(on);
      return on;
    });
    ipcMain.on(IPC.winHide, () => win?.hide());
    ipcMain.on(IPC.appQuit, () => app.quit());

    // ---- LLM (R4): streaming answers; key stays in the main process ----
    const interviewControllers = new Map<string, AbortController>();
    ipcMain.handle(IPC.interviewRun, async (event, input: InterviewRequest): Promise<InterviewResult> => {
      if (event.sender !== win?.webContents || !input?.requestId || interviewControllers.has(input.requestId)) {
        return { ok: false, error: 'Invalid interview request.' };
      }
      const ac = new AbortController();
      interviewControllers.set(input.requestId, ac);
      const timer = setTimeout(() => ac.abort(), 120_000);
      try {
        return await runInterview({ baseUrl: settings.data.llm.baseUrl, model: settings.data.llm.model,
          apiKey: settings.getLlmApiKey() ?? '' }, input, ac.signal);
      } finally {
        clearTimeout(timer);
        interviewControllers.delete(input.requestId);
      }
    });
    ipcMain.on(IPC.interviewCancel, (event, id: string) => {
      if (event.sender === win?.webContents) interviewControllers.get(id)?.abort();
    });
    app.on('before-quit', () => { for (const ac of interviewControllers.values()) ac.abort(); });
    const llmControllers = new Map<string, AbortController>();
    ipcMain.on(IPC.llmAsk, (_e, payload: LlmAskPayload) => {
      const sendEv = (ev: LlmEvent) => win?.webContents.send(IPC.llmEvent, ev);
      const apiKey = settings.getLlmApiKey();
      if (!apiKey) {
        sendEv({ requestId: payload.requestId, kind: 'error', message: T().noApiKey });
        return;
      }
      const ac = new AbortController();
      llmControllers.set(payload.requestId, ac);
      const isTranslate = payload.mode === 'translate';
      // session dual-slot material first; the global default KB only fills in
      // when the session has nothing (translate stays a clean pass-through)
      const hasMaterial = !!(payload.resume || payload.jd || payload.background || payload.documents?.some((doc) => doc.enabled));
      const messages = buildAnswerMessages({
        mode: payload.mode,
        question: payload.question,
        freeQuestion: payload.freeQuestion,
        recentTranscript: payload.recentTranscript,
        answerLang: payload.answerLang ?? settings.data.llm.answerLang,
        history: payload.history,
        resume: isTranslate ? undefined : payload.resume,
        jd: isTranslate ? undefined : payload.jd,
        documents: isTranslate ? undefined : payload.documents,
        memo: isTranslate ? undefined : payload.memo,
        background: isTranslate ? undefined : payload.background || (hasMaterial ? undefined : knowledge.text),
      });

      // "answer with multimodal": route through the vision provider (proxy-aware,
      // non-streaming). Otherwise stream from the text LLM (direct, fastest).
      const useVision =
        settings.data.llm.answerWithVision &&
        payload.mode !== 'translate' &&
        !!settings.data.vision.baseUrl &&
        !!settings.data.vision.model &&
        !!settings.getVisionApiKey();

      // a real answer request refreshes the provider-side prefix cache itself
      if (!isTranslate && !useVision && payload.mode !== 'free') {
        lastPrefix = stablePrefixFor(payload.resume || payload.background, payload.jd, payload.documents);
        lastPrefixActivity = Date.now();
      }

      const work = useVision
        ? visionChat(
            {
              baseUrl: settings.data.vision.baseUrl!,
              model: settings.data.vision.model!,
              apiKey: settings.getVisionApiKey()!,
              proxyUrl: settings.data.vision.proxyUrl,
            },
            messages,
            ac.signal,
          ).then((text) => {
            sendEv({ requestId: payload.requestId, kind: 'delta', text });
            return { text };
          })
        : chatStream(
            { baseUrl: settings.data.llm.baseUrl, model: settings.data.llm.model, apiKey },
            messages,
            { onDelta: (text) => sendEv({ requestId: payload.requestId, kind: 'delta', text }) },
            ac.signal,
          );

      work
        .then((r) => {
          const u = (r as ChatResult).usage;
          if (u) {
            // prewarm acceptance signal: after a warm, hit ≈ prefix length
            console.log(
              `[llm] done mode=${payload.mode} cache_hit=${u.prompt_cache_hit_tokens ?? '?'} cache_miss=${u.prompt_cache_miss_tokens ?? '?'}`,
            );
          }
          sendEv({ requestId: payload.requestId, kind: 'done', text: r.text });
        })
        .catch((e: Error) => {
          if (ac.signal.aborted) return; // user cancelled — not an error
          console.error('[llm] request failed:', e.message);
          sendEv({ requestId: payload.requestId, kind: 'error', message: e.message });
        })
        .finally(() => llmControllers.delete(payload.requestId));
    });
    ipcMain.on(IPC.llmCancel, (_e, requestId: string) => {
      llmControllers.get(requestId)?.abort();
      llmControllers.delete(requestId);
    });

    // P1-5: fold a finished Q&A into the rolling interview memo. Async and
    // off the critical answer path — renderer serializes calls per session.
    ipcMain.handle(
      IPC.memoUpdate,
      async (_e, p: { memo: string; question: string; answer: string }): Promise<string> => {
        const apiKey = settings.getLlmApiKey();
        if (!apiKey) return '';
        try {
          const r = await chatOnce(
            { baseUrl: settings.data.llm.baseUrl, model: settings.data.llm.model, apiKey },
            buildMemoUpdateMessages(p.memo ?? '', p.question ?? '', p.answer ?? ''),
            { maxTokens: 700, temperature: 0.2 },
          );
          return clampMemo(r.text);
        } catch (e) {
          console.warn('[memo] update failed:', (e as Error).message);
          return '';
        }
      },
    );

    // Cheap one-shot translation to Chinese (inline transcript 对照; off-session,
    // no history pollution). Uses the fast text model (deepseek-chat).
    ipcMain.handle(IPC.translateText, async (_e, text: string) => {
      const apiKey = settings.getLlmApiKey();
      if (!apiKey) throw new Error(T().noApiKeyShort);
      const r = await chatStream(
        { baseUrl: settings.data.llm.baseUrl, model: settings.data.llm.model, apiKey },
        buildTranslateMessages(text),
        { onDelta: () => {} },
      );
      return r.text;
    });

    // ---- R5: screenshot or uploaded image -> vision model. Content
    // protection is best-effort and does not guarantee capture exclusion. ----
    ipcMain.on(
      IPC.shotAsk,
      (_e, payload: { requestId: string; question: string; background?: string; imageDataUrl?: string }) => {
      const sendEv = (ev: LlmEvent) => win?.webContents.send(IPC.llmEvent, ev);
      const vision = settings.data.vision;
      const apiKey = settings.getVisionApiKey();
      if (!vision.baseUrl || !vision.model || !apiKey) {
        sendEv({
          requestId: payload.requestId,
          kind: 'error',
          message: T().noVision,
        });
        return;
      }
      const ac = new AbortController();
      llmControllers.set(payload.requestId, ac);
      // Use the supplied screenshot/upload, or capture the selected display.
      const imgP = payload.imageDataUrl
        ? Promise.resolve(payload.imageDataUrl)
        : screenshotSource(screenshotDisplay(), { width: 1600, height: 900 })
            .then((source) => source.thumbnail.toDataURL());
      imgP
        .then((dataUrl) =>
          visionChat(
            { baseUrl: vision.baseUrl!, model: vision.model!, apiKey, proxyUrl: vision.proxyUrl },
            buildVisionMessages(payload.question, dataUrl, payload.background || knowledge.text),
            ac.signal,
          ),
        )
        .then((text) => {
          sendEv({ requestId: payload.requestId, kind: 'delta', text });
          sendEv({ requestId: payload.requestId, kind: 'done', text });
        })
        .catch((e: Error) => {
          if (ac.signal.aborted) return;
          const safeMessage = safeVisionError(e.message, apiKey);
          console.error('[vision] request failed:', safeMessage);
          sendEv({ requestId: payload.requestId, kind: 'error', message: safeMessage });
        })
        .finally(() => llmControllers.delete(payload.requestId));
    });

    // ---- ASR: warm the worker at launch (PLAN §6.3) ----
    asr.onEvent((ev: AsrEvent) => {
      if (ev.kind === 'segment') {
        const e2e = ev.timings.inferEndTs - ev.timings.speechEndTs;
        console.log(`[asr] #${ev.id} (${ev.audioMs}ms audio, e2e ${e2e}ms)`);
      } else if (ev.kind === 'ready') {
        console.log(`[asr] ready ep=${ev.ep} load=${ev.loadMs}ms warm=${ev.warmMs}ms gpuSuspect=${ev.gpuSuspect}`);
        if (process.env.OFFERME_E2E_QUIT_ON_ASR_READY === '1') {
          setTimeout(() => app.quit(), 250);
        }
      } else if (ev.kind === 'error') {
        console.error(`[asr] error (fatal=${ev.fatal}): ${ev.message}`);
        // only fatal events belong in the support report — a transient
        // per-segment failure would flood the 50-entry buffer
        if (ev.fatal) recordDiagnosticError('asr', ev.message);
        if (ev.fatal) {
          // engine diagnostics are deliberately English (they end up in logs
          // and in the diagnostics report); the sentence AROUND them is the
          // part the user reads, so it gets localized here
          win?.webContents.send(IPC.asrEvent, { ...ev, message: T().asrEngineFail(ev.message) });
          return;
        }
      } else if (ev.kind === 'status') {
        console.log(`[asr] status=${ev.state} queued=${ev.queuedSegments}`);
      }
      win?.webContents.send(IPC.asrEvent, ev);
    });

    // First run (or OFFERME_FORCE_ONBOARDING=1 for testing): the wizard owns the
    // whole startup — no overlay window, no ASR worker, no sidecar spawn.
    if (process.env.OFFERME_FORCE_ONBOARDING === '1' || !settings.data.onboarding.completed) {
      openSetupWindow();
    } else {
      startMainApp();
    }
  });

  app.on('second-instance', () => {
    revealWindow(setupWin ?? win);
  });

  // macOS Dock activation must bring back a hidden or minimized overlay.
  app.on('activate', () => {
    revealWindow(setupWin ?? win);
  });

  app.on('before-quit', () => {
    quitting = true;
    globalShortcut.unregisterAll();
    tray.destroy();
    void asr.stop();
  });

  /**
   * Still a quit, tray or not: hiding the overlay does NOT close it, so this
   * only fires on a real teardown (app.quit() destroying the windows, or the
   * first-run wizard being closed before completion). A "close to tray" app
   * would return here instead — OfferMe deliberately has no window
   * close button that leaves the app running headless without a window.
   */
  app.on('window-all-closed', () => {
    app.quit();
  });
}
