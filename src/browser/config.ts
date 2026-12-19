export interface BrowserConfig {
  enabled: boolean;
  executablePath: string;
  headless: boolean;
  idleTimeoutMin: number;
}

export const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
  enabled: false, executablePath: '', headless: false, idleTimeoutMin: 5,
};

export const BROWSER_TOOL_NAMES = ['browser_open', 'browser_read', 'browser_act'] as const;
export const BROWSER_GROUP_ID = 'official:browser';
