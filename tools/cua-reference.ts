/** Compile the supplied CUA component unchanged, with minimal host utility shims. */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import ts from 'typescript';

export async function prepareReference(sourceRoot: string, output: string) {
  const root = join(sourceRoot, 'packages/cortico-world-desktop-pet/src/cua');
  mkdirSync(output, { recursive: true });
  const shim = join(output, 'host-shim.mjs');
  writeFileSync(shim, `import {readFileSync} from 'node:fs';
export const childExecArgv=()=>[];
export const readTextFile=p=>readFileSync(p,'utf8');
export const renderTemplate=(s,v)=>s.replace(/\\{\\{([^}]+)\\}\\}/g,(m,k)=>v[k]??'');
export const pick=(language,table)=>table[language]??table.zh;
export const RESERVED_FRAME_NAMES=new Set(['fixture_frame']);
`);
  const hashes: Record<string, string> = {};
  function compile(dir: string, dest: string) {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const from = join(dir, entry.name), to = join(dest, entry.name);
      if (entry.isDirectory()) { compile(from, to); continue; }
      if (entry.name.endsWith('.ts')) {
        const source = readFileSync(from, 'utf8');
        hashes[from.slice(root.length + 1).replaceAll('\\', '/')] = createHash('sha256').update(source).digest('hex');
        const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
          .replace(/(['"])(\.[^'"\n]+)\.ts\1/gu, '$1$2.mjs$1')
          .replace(/(['"])cortico\/[^'"\n]+\1/gu, JSON.stringify(pathToFileURL(shim).href));
        writeFileSync(to.slice(0, -3) + '.mjs', compiled);
      } else if (entry.name.endsWith('.md')) copyFileSync(from, to);
    }
  }
  compile(root, output);
  const contextSource = readFileSync(join(sourceRoot, 'packages/cortico-provider-coo/src/context.ts'), 'utf8');
  writeFileSync(join(output, 'context.mjs'), ts.transpileModule(contextSource.replace(/^import[^\n]+\n/gmu, `import { RESERVED_FRAME_NAMES } from ${JSON.stringify(pathToFileURL(shim).href)};\n`), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText);
  const { Cua } = await import(pathToFileURL(join(output, 'cua.mjs')).href);
  const { sinceLastDelivery } = await import(pathToFileURL(join(output, 'context.mjs')).href);
  const native = await import(pathToFileURL(join(output, 'engine/win32.mjs')).href);
  return { Cua, sinceLastDelivery, native, hashes };
}
