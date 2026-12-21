export interface ComputerConfig {
  enabled: boolean;
  pythonPath: string;
  idleTimeoutMin: number;
  maxImageSize: number;
  settleMs: number;
}

export const DEFAULT_COMPUTER_CONFIG: ComputerConfig = {
  enabled: false, pythonPath: '', idleTimeoutMin: 3, maxImageSize: 1600, settleMs: 150,
};
export const COMPUTER_TOOL_NAMES = ['computer_read', 'computer_act'] as const;
export const COMPUTER_GROUP_ID = 'official:computer';
