import type { ToolRegistry } from '../tools/registry.ts';
import { BROWSER_TOOL_NAMES, type BrowserConfig } from './config.ts';
import { BrowserSession } from './session.ts';
import { createBrowserTools } from './tools.ts';
import type { MemoryAudience } from '../tools/fs/types.ts';

export class BrowserExtension {
  readonly session: BrowserSession;
  private registry: ToolRegistry | undefined;
  private config: BrowserConfig;
  private readonly memoryAudience: (() => MemoryAudience) | undefined;
  constructor(dataDir: string, config: BrowserConfig, protectedPaths: readonly string[] = [],
    memoryAudience?: () => MemoryAudience) {
    this.config = { ...config }; this.session = new BrowserSession(dataDir, config, protectedPaths);
    this.memoryAudience = memoryAudience;
  }

  bind(registry: ToolRegistry): void { this.registry = registry; this.updateTools(); }

  private updateTools(): void {
    if (!this.registry) return;
    for (const name of BROWSER_TOOL_NAMES) this.registry.unregister(name);
    if (this.config.enabled) {
      for (const tool of createBrowserTools(this.session,
        this.memoryAudience === undefined ? {} : { memoryAudience: this.memoryAudience })) this.registry.register(tool);
    }
  }

  async configure(config: BrowserConfig, disabled: () => readonly string[]): Promise<void> {
    await this.session.configure(config);
    this.config = { ...config };
    this.updateTools();
    this.registry?.setDisabled(disabled());
  }

  status(): Record<string, unknown> { return { id: 'browser', ...this.session.status(), tools: [...BROWSER_TOOL_NAMES],
    toolStates: BROWSER_TOOL_NAMES.map(name => ({ name, enabled: !!this.registry?.get(name) && !this.registry.isDisabled(name) })),
    enabledToolCount: BROWSER_TOOL_NAMES.filter(name => this.registry?.get(name) && !this.registry.isDisabled(name)).length }; }
  async close(): Promise<void> { this.session.cancelOperations(); await this.session.exclusive(() => this.session.stop()); }
  async dispose(): Promise<void> { await this.session.dispose(); }
}
