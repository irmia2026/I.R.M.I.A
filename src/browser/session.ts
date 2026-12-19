import { statSync } from 'node:fs';
import { chmod, mkdir, readFile, rm } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChildProcess } from 'node:child_process';

import { killProcessTree, spawnManagedProcess } from '../process/kill-tree.ts';
import { scopedShellEnv } from '../runtime/subagent-shell.ts';
import { BrowserError, CdpConnection } from './cdp.ts';
import { DEFAULT_BROWSER_CONFIG, type BrowserConfig } from './config.ts';
import { BrowserSnapshotBuilder, type BrowserSnapshot } from './observation.ts';

export interface BrowserTab {
  id: string;
  targetId: string;
  sessionId: string;
  url: string;
  title: string;
  refs: Map<string, number>;
  snapshotBuilder?: BrowserSnapshotBuilder;
  logs: string[];
  requests: Array<{ url: string; method: string; status?: number; type?: string; error?: string }>;
  pendingRequests: Map<string, { url: string; method: string }>;
  dialog?: { type: string; message: string };
}

export function findBrowser(config: BrowserConfig = DEFAULT_BROWSER_CONFIG): string | null {
  const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };
  if (config.executablePath) return isAbsolute(config.executablePath) && isFile(config.executablePath) ? config.executablePath : null;
  const env = process.env;
  const candidates = process.platform === 'win32'
    ? [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(Boolean).flatMap(root => [
      join(root!, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(root!, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(root!, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      join(root!, 'Chromium', 'Application', 'chrome.exe'),
    ]) : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'] : [];
  const names = process.platform === 'win32' ? ['msedge.exe', 'chrome.exe']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser'];
  for (const dir of (env['PATH'] ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) candidates.push(join(dir, name));
  }
  return candidates.find(isFile) ?? null;
}

export class BrowserSession {
  private config: BrowserConfig;
  private child: ChildProcess | null = null;
  private connection: CdpConnection | null = null;
  private readonly tabs = new Map<string, BrowserTab>();
  private readonly pageTargets = new Set<string>();
  private readonly dialogWaiters = new Set<(tab: BrowserTab) => void>();
  private nextTab = 0;
  private nextSnapshot = 0;
  private active: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private calls = new AbortController();

  readonly dataDir: string;
  readonly protectedPaths: readonly string[];
  constructor(dataDir: string, config: BrowserConfig = DEFAULT_BROWSER_CONFIG, protectedPaths: readonly string[] = []) {
    this.dataDir = dataDir; this.config = { ...config };
    this.protectedPaths = [...protectedPaths, join(dataDir, 'browser', 'profile')];
  }

  get enabled(): boolean { return this.config.enabled && !this.lifetime.signal.aborted; }
  get operationSignal(): AbortSignal { return this.calls.signal; }

  cancelOperations(): void { this.calls.abort(); this.calls = new AbortController(); }

  status(): Record<string, unknown> {
    const executable = findBrowser(this.config);
    return { config: { ...this.config }, available: executable !== null, executable,
      running: this.connection !== null, tabs: this.tabList(), profile: join(this.dataDir, 'browser', 'profile') };
  }

  async configure(config: BrowserConfig): Promise<void> {
    if (!config.enabled || config.executablePath !== this.config.executablePath || config.headless !== this.config.headless) this.cancelOperations();
    await this.exclusive(async () => {
      if (!config.enabled || config.executablePath !== this.config.executablePath || config.headless !== this.config.headless) await this.stop();
      this.config = { ...config };
    });
  }

  exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      clearTimeout(this.idleTimer);
      try { return await action(); }
      finally {
        if (this.connection !== null) {
          this.idleTimer = setTimeout(() => { void this.exclusive(() => this.stop()); }, this.config.idleTimeoutMin * 60_000);
          this.idleTimer.unref();
        }
      }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  tabList(): Array<{ tab: string; url: string; title: string; active: boolean }> {
    return [...this.tabs.values()].map(tab => ({ tab: tab.id, url: tab.url, title: tab.title, active: tab.id === this.active }));
  }

  tab(id?: string): BrowserTab {
    const tab = this.tabs.get(id || this.active || '');
    if (!tab) throw new BrowserError('找不到标签页，请先用 browser_open 打开页面或 browser_read 查看 tabs。', 'BROWSER_TAB_MISSING');
    return tab;
  }

  async command(method: string, params: Record<string, unknown>, tab?: BrowserTab, signal?: AbortSignal): Promise<any> {
    if (!this.connection) throw new BrowserError('浏览器已关闭，请重新打开页面。', 'BROWSER_DISCONNECTED');
    const handlesDialog = method === 'Page.handleJavaScriptDialog';
    const dialogError = (): BrowserError => new BrowserError('页面对话框暂停了操作。请先用 browser_act 的 dialog 动作处理，再读取页面核对结果。', 'BROWSER_DIALOG_PENDING');
    if (tab?.dialog && !handlesDialog) throw dialogError();
    const pending = this.connection.send(method, params, tab?.sessionId,
      AbortSignal.any([signal ?? AbortSignal.timeout(15_000), this.lifetime.signal]));
    if (!tab || handlesDialog) return pending;
    let opened!: (current: BrowserTab) => void;
    const dialog = new Promise<Record<string, unknown>>((resolve, reject) => {
      opened = current => {
        if (current !== tab) return;
        // A click was dispatched even when its renderer acknowledgement waits for the dialog.
        // Scripts/other commands remain incomplete and must report that fact instead.
        if (method.startsWith('Input.')) resolve({ dialogPending: true });
        else reject(dialogError());
      };
      this.dialogWaiters.add(opened);
    });
    try { return await Promise.race([pending, dialog]); }
    finally { this.dialogWaiters.delete(opened); }
  }

  async start(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.enabled) throw new BrowserError('请先在「扩展 → 官方拓展 → 浏览器操控」开启此功能。', 'BROWSER_DISABLED');
    if (this.connection) return;
    const executable = findBrowser(this.config);
    if (!executable) throw new BrowserError('未找到 Chrome、Edge 或 Chromium，请安装浏览器或填写可执行文件路径。', 'BROWSER_ENGINE_MISSING');
    const profile = join(this.dataDir, 'browser', 'profile');
    await mkdir(profile, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(profile, 0o700);
    const portFile = join(profile, 'DevToolsActivePort');
    await rm(portFile, { force: true });
    const child = spawnManagedProcess(executable, [
      `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      '--no-first-run', '--no-default-browser-check', '--disable-background-mode', '--disable-extensions',
      '--disable-sync', '--disable-component-update', '--disable-default-apps',
      '--disable-features=Translate,MediaRouter', '--window-size=1280,900',
      '--force-device-scale-factor=1',
      ...(this.config.headless ? ['--headless=new'] : []), 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: this.config.headless,
      // Desktop session connection variables are required by Linux browsers. The shared shell
      // environment filter otherwise strips SESSION/AUTH names together with application secrets.
      env: { ...scopedShellEnv(), ...Object.fromEntries(['DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY']
        .flatMap(name => process.env[name] ? [[name, process.env[name]]] : [])) } });
    this.child = child;
    let failure = '';
    child.stderr?.on('data', (chunk: Buffer) => { failure = (failure + chunk.toString()).slice(-2500); });
    child.on('error', error => { failure = error.message; });
    child.once('exit', () => {
      if (this.child === child) { this.child = null; this.connection?.close(); this.connection = null; this.tabs.clear(); this.pageTargets.clear(); this.active = null; }
    });
    const deadline = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(20_000)]);
    try {
      let endpoint = '';
      while (!deadline.aborted) {
        if (child.exitCode !== null || child.signalCode !== null || this.child !== child) {
          throw new BrowserError('浏览器未能启动。' + failure, 'BROWSER_LAUNCH_FAILED');
        }
        const portInfo = await readFile(portFile, 'utf8').catch(() => '');
        const [port, path] = portInfo.trim().split(/\r?\n/u);
        if (port && /^\d+$/u.test(port) && path?.startsWith('/devtools/browser/')) {
          endpoint = `ws://127.0.0.1:${port}${path}`;
          break;
        }
        await delay(100, undefined, { signal: deadline });
      }
      deadline.throwIfAborted();
      this.connection = await CdpConnection.connect(endpoint, deadline);
      this.connection.onEvent(message => this.onEvent(message));
      await this.command('Target.setDiscoverTargets', { discover: true }, undefined, deadline);
      await this.command('Browser.setDownloadBehavior', { behavior: 'deny' }, undefined, deadline);
      const targets = await this.command('Target.getTargets', {}, undefined, deadline);
      for (const info of targets.targetInfos) if (info.type === 'page') await this.attach(info.targetId, deadline);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  private onEvent(message: { method?: string; sessionId?: string; params?: Record<string, any> }): void {
    if (!this.connection) return;
    const params = message.params ?? {};
    if (message.method === 'Target.targetCreated' && params.targetInfo?.type === 'page') {
      const id = String(params.targetInfo.targetId);
      if (!this.pageTargets.has(id) && this.pageTargets.size >= 8) {
        void this.command('Target.closeTarget', { targetId: id }).catch(() => this.stop());
      } else this.pageTargets.add(id);
      return;
    }
    if (message.method === 'Target.targetDestroyed') {
      this.pageTargets.delete(String(params.targetId));
      for (const tab of this.tabs.values()) if (tab.targetId === params.targetId) this.tabs.delete(tab.id);
      if (!this.tabs.has(this.active ?? '')) this.active = this.tabs.keys().next().value ?? null;
      return;
    }
    const tab = [...this.tabs.values()].find(current => current.sessionId === message.sessionId);
    if (!tab) return;
    switch (message.method) {
      case 'Page.javascriptDialogOpening':
        tab.dialog = { type: String(params.type), message: String(params.message ?? '').slice(0, 1200) };
        for (const waiter of this.dialogWaiters) waiter(tab);
        break;
      case 'Page.javascriptDialogClosed': delete tab.dialog; break;
      case 'Page.frameNavigated':
        if (!params.frame.parentId) { tab.url = params.frame.url; tab.refs.clear(); delete tab.snapshotBuilder; }
        break;
      case 'Network.requestWillBeSent':
        tab.pendingRequests.set(String(params.requestId), {
          url: String(params.request?.url ?? '').slice(0, 2000), method: String(params.request?.method ?? '').slice(0, 20),
        });
        if (tab.pendingRequests.size > 100) tab.pendingRequests.delete(tab.pendingRequests.keys().next().value!);
        break;
      case 'Runtime.exceptionThrown':
        tab.logs.push(String(params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? '页面异常').slice(0, 1200));
        if (tab.logs.length > 80) tab.logs.shift();
        break;
      case 'Network.responseReceived':
        tab.requests.push({ url: String(params.response?.url ?? '').slice(0, 2000), method: tab.pendingRequests.get(String(params.requestId))?.method ?? '',
          status: params.response?.status, type: params.type });
        tab.pendingRequests.delete(String(params.requestId));
        if (tab.requests.length > 100) tab.requests.shift();
        break;
      case 'Network.loadingFailed': {
        const request = tab.pendingRequests.get(String(params.requestId));
        tab.pendingRequests.delete(String(params.requestId));
        if (request) tab.requests.push({ ...request, error: String(params.errorText ?? '').slice(0, 300), type: params.type });
        if (tab.requests.length > 100) tab.requests.shift();
        break;
      }
      case 'Runtime.consoleAPICalled':
        tab.logs.push(`${params.type}: ${(params.args ?? []).slice(0, 10).map((arg: any) =>
          String(arg.value ?? arg.description ?? arg.type).slice(0, 300)).join(' ')}`.slice(0, 1200));
        if (tab.logs.length > 80) tab.logs.shift();
        break;
    }
  }

  private async attach(targetId: string, signal: AbortSignal): Promise<BrowserTab> {
    const existing = [...this.tabs.values()].find(tab => tab.targetId === targetId);
    if (existing) return existing;
    const result = await this.command('Target.attachToTarget', { targetId, flatten: true }, undefined, signal);
    const tab: BrowserTab = { id: `t${++this.nextTab}`, targetId, sessionId: result.sessionId,
      title: '', url: 'about:blank', refs: new Map(), logs: [], requests: [], pendingRequests: new Map() };
    this.tabs.set(tab.id, tab);
    this.active = tab.id;
    await this.command('Page.enable', {}, tab, signal);
    await this.command('Runtime.enable', {}, tab, signal);
    // CDP guarantees consistent AXNodeIds between calls while this domain is enabled.
    await this.command('Accessibility.enable', {}, tab, signal);
    await this.command('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 }, tab, signal);
    return tab;
  }

  /** Pick up tabs created by links/popups; bound their process and event footprint too. */
  async syncTabs(signal: AbortSignal): Promise<void> {
    if (!this.connection) return;
    const targets = await this.command('Target.getTargets', {}, undefined, signal);
    const pages = targets.targetInfos.filter((info: any) => info.type === 'page');
    const previous = this.active;
    for (const info of pages) {
      const known = [...this.tabs.values()].find(tab => tab.targetId === info.targetId);
      if (known) { known.url = info.url; known.title = info.title; continue; }
      if (this.tabs.size >= 8) await this.command('Target.closeTarget', { targetId: info.targetId }, undefined, signal);
      else { const tab = await this.attach(info.targetId, signal); tab.url = info.url; tab.title = info.title; }
    }
    const ids = new Set(pages.map((info: any) => info.targetId));
    for (const tab of this.tabs.values()) if (!ids.has(tab.targetId)) this.tabs.delete(tab.id);
    if (previous && this.tabs.has(previous)) this.active = previous;
  }

  async open(url: string | undefined, id: string | undefined, newTab: boolean, signal: AbortSignal): Promise<BrowserTab> {
    await this.start(signal);
    await this.syncTabs(signal);
    let tab: BrowserTab;
    if (newTab || this.tabs.size === 0) {
      if (this.tabs.size >= 8) throw new BrowserError('最多打开 8 个标签页，请先关闭不需要的页面。', 'BROWSER_TAB_LIMIT');
      const created = await this.command('Target.createTarget', { url: 'about:blank' }, undefined, signal);
      tab = await this.attach(created.targetId, signal);
    } else tab = this.tab(id);
    this.active = tab.id;
    await this.command('Target.activateTarget', { targetId: tab.targetId }, undefined, signal);
    if (url) {
      tab.refs.clear();
      delete tab.snapshotBuilder;
      const result = await this.command('Page.navigate', { url }, tab, signal);
      if (result.errorText) throw new BrowserError(String(result.errorText), 'BROWSER_NAVIGATION');
      await this.ready(tab, signal);
    }
    return tab;
  }

  async ready(tab: BrowserTab, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (tab.dialog) return;
      try {
        if (await this.evaluate(tab, 'document.readyState', signal) !== 'loading') return;
      } catch (error) { if (signal.aborted) throw error; }
      await delay(100, undefined, { signal });
    }
    throw new BrowserError('页面加载超时，可用 browser_read 查看当前页面。', 'BROWSER_NAVIGATION_TIMEOUT');
  }

  async evaluate(tab: BrowserTab, expression: string, signal: AbortSignal): Promise<any> {
    const result = await this.command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true,
      timeout: 10_000 }, tab, signal);
    if (result.exceptionDetails) throw new BrowserError(String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text), 'BROWSER_SCRIPT');
    return result.result?.value;
  }

  async snapshot(tab: BrowserTab, signal: AbortSignal): Promise<BrowserSnapshot> {
    if (tab.dialog) {
      tab.refs.clear();
      delete tab.snapshotBuilder;
      const line = `[对话框] ${JSON.stringify(tab.dialog)}；用 browser_act 的 dialog 动作处理。`;
      return { id: `dialog${++this.nextSnapshot}`, document: 'dialog', url: tab.url, title: tab.title,
        rows: [{ key: 'dialog', parent: '', line }], lines: [line], truncated: false, dialog: true };
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const builder = tab.snapshotBuilder ??= new BrowserSnapshotBuilder(`e${++this.nextSnapshot}`);
      try {
        const info = await this.evaluate(tab, '({url:location.href,title:document.title})', signal);
        const result = await this.command('Accessibility.getFullAXTree', {}, tab, signal);
        if (tab.snapshotBuilder !== builder) continue;
        const snapshot = builder.capture(result.nodes, String(info.url), String(info.title));
        tab.url = snapshot.url; tab.title = snapshot.title;
        tab.refs.clear();
        for (const row of snapshot.rows) if (row.ref && row.backendNodeId) tab.refs.set(row.ref, row.backendNodeId);
        return snapshot;
      } catch (error) {
        if (signal.aborted || tab.snapshotBuilder === builder) throw error;
      }
    }
    throw new BrowserError('页面在观察期间连续导航；请 browser_read 核对当前页面，不要重复已执行的动作。', 'BROWSER_PAGE_CHANGED');
  }

  async element(tab: BrowserTab, ref: string, signal: AbortSignal): Promise<string> {
    const backendNodeId = tab.refs.get(ref);
    if (!backendNodeId) throw new BrowserError('元素已移除或页面已导航，请先 browser_read 获取当前引用。', 'BROWSER_STALE_REF');
    const result = await this.command('DOM.resolveNode', { backendNodeId, objectGroup: 'irmia-actions' }, tab, signal);
    if (!result.object?.objectId) throw new BrowserError('元素已不存在，请重读快照。', 'BROWSER_STALE_REF');
    return result.object.objectId;
  }

  async closeTab(id?: string, signal?: AbortSignal): Promise<void> {
    const tab = this.tab(id);
    await this.command('Target.closeTarget', { targetId: tab.targetId }, undefined, signal);
    this.tabs.delete(tab.id);
    if (this.active === tab.id) this.active = this.tabs.keys().next().value ?? null;
    if (this.tabs.size === 0) await this.stop();
  }

  async stop(): Promise<void> {
    clearTimeout(this.idleTimer);
    const connection = this.connection;
    const child = this.child;
    this.connection = null;
    this.child = null;
    this.tabs.clear();
    this.pageTargets.clear();
    this.active = null;
    if (connection) {
      await connection.send('Browser.close', {}, undefined, AbortSignal.timeout(1500)).catch(() => undefined);
      connection.close();
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), delay(500)]);
      if (child.exitCode === null && child.signalCode === null) killProcessTree(child, { forceTree: true });
      if (child.exitCode === null && child.signalCode === null) {
        await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), delay(1000)]);
      }
    }
  }

  async dispose(): Promise<void> { this.lifetime.abort(); this.cancelOperations(); await this.queue; await this.stop(); }
}
