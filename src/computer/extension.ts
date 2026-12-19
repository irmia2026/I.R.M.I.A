import type { ToolRegistry } from '../tools/registry.ts';
import { COMPUTER_TOOL_NAMES, type ComputerConfig } from './config.ts';
import { ComputerSession, type ComputerSessionOptions } from './session.ts';
import { createComputerTools, type ComputerImageAttacher } from './tools.ts';

export class ComputerExtension {
  readonly session: ComputerSession;
  private registry: ToolRegistry | undefined;
  private readonly attachImage: ComputerImageAttacher | undefined;
  constructor(dataDir: string, config: ComputerConfig, options: ComputerSessionOptions & { attachImage?: ComputerImageAttacher } = {}) {
    this.session = new ComputerSession(dataDir, config, options); this.attachImage = options.attachImage;
  }
  bind(registry: ToolRegistry): void { this.registry = registry; this.updateTools(); }
  private updateTools(): void {
    if (!this.registry) return;
    for (const name of COMPUTER_TOOL_NAMES) this.registry.unregister(name);
    if (this.session.enabled) for (const tool of createComputerTools(this.session, this.attachImage)) this.registry.register(tool);
  }
  async configure(config: ComputerConfig, disabled: () => readonly string[]): Promise<void> {
    await this.session.configure(config); this.updateTools(); this.registry?.setDisabled(disabled());
  }
  status(): Record<string, unknown> { return { id: 'computer', ...this.session.status(), tools: [...COMPUTER_TOOL_NAMES],
    toolStates: COMPUTER_TOOL_NAMES.map(name => ({ name, enabled: !!this.registry?.get(name) && !this.registry.isDisabled(name) })),
    enabledToolCount: COMPUTER_TOOL_NAMES.filter(name => this.registry?.get(name) && !this.registry.isDisabled(name)).length }; }
  async close(): Promise<void> { await this.session.close(); }
  async pause(): Promise<void> { await this.session.pause(); }
  async resume(): Promise<void> { await this.session.resume(); }
  async dispose(): Promise<void> { await this.session.dispose(); }
}
