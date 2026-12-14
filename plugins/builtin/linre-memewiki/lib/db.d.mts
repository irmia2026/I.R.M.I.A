export interface MemeRow {
  title: string;
  slug: string;
  tags: string;
  usage: string;
  origin: string;
  other: string;
  summary: string;
  aliases: string;
}

export interface MemeTitleSlug {
  title: string;
  slug: string;
}

export interface MemeDbStats {
  total: number;
  builtAt: string;
  source: string;
  isUserCopy: boolean;
  userPath: string;
  bundledPath: string;
}

export interface CreateMemeDbOptions {
  pluginDataDir: string;
  packageRoot?: string | undefined;
  bundledPath?: string | undefined;
}

export interface UpsertMemeInput {
  title: string;
  oldTitle?: string | undefined;
  slug?: string | undefined;
  aliases?: string | undefined;
  tags?: string | undefined;
  usage?: string | undefined;
  origin?: string | undefined;
  summary?: string | undefined;
  other?: string | undefined;
}

export interface MemeDb {
  readonly bundledPath: string;
  readonly userPath: string;
  getStats(): MemeDbStats;
  getAllTitlesAndSlugs(): MemeTitleSlug[];
  getByTitle(title: string): MemeRow | null;
  matchMessage(text: string, opts?: { limit?: number | undefined }): MemeRow[];
  searchMemes(query: string, opts?: { limit?: number | undefined }): MemeRow[];
  listMemes(opts?: {
    q?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  }): { total: number; items: MemeRow[] };
  randomMemes(opts?: { tag?: string | undefined; count?: number | undefined }): MemeRow[];
  upsertMeme(entry: UpsertMemeInput): { row: MemeRow | undefined; total: number };
  deleteMeme(title: string): { deleted: number; total: number };
  ensureWritableDb(): unknown;
  reload(): unknown;
  close(): void;
}

export function createMemeDb(options: CreateMemeDbOptions): MemeDb;
