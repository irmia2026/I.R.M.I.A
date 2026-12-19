import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { defaultConfig } from '../src/config/config.ts';
import { applyInstallProfile, computerPythonRequirements, type FirstRunRunner } from '../src/runtime/install-profile.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

test('computer packages follow the host platform and keep Windows-only dependencies off X11/macOS', () => {
  assert.deepEqual(computerPythonRequirements('win32').imports, ['PIL', 'win32api', 'uiautomation']);
  assert.deepEqual(computerPythonRequirements('linux').packages, ['Pillow', 'pynput>=1.8.2,<2']);
  assert.ok(computerPythonRequirements('darwin').imports.includes('Quartz'));
  assert.throws(() => computerPythonRequirements('freebsd'), /Unsupported/);
});

test('new official computer profile takes precedence over the legacy MCP preset and preserves unrelated servers', async () => {
  const root = tempDirSync('irmia-official-install-profile-');
  const dataDir = join(root, 'data');
  const pythonDir = join(dataDir, 'tools', 'python');
  mkdirSync(pythonDir, { recursive: true });
  const python = join(pythonDir, 'python.exe');
  writeFileSync(python, '');
  const configPath = join(root, 'config.json');
  const existing = [{ name: 'existing', command: 'keep' }];
  writeFileSync(configPath, JSON.stringify({ mcp: { servers: existing } }));
  writeFileSync(join(root, 'install-profile.json'), JSON.stringify({
    components: ['core', 'deskhand'],
    officialExtensions: { computer: { enabledByDefault: false } },
    mcpPresets: { deskhand: { enabledByDefault: true } },
  }));
  const calls: string[][] = [];
  const result = await applyInstallProfile({ dataDir, configPath, config: defaultConfig(dataDir),
    deps: { managedDir: () => pythonDir, install: async () => { throw new Error('Managed Python already exists'); } } as never,
    run: async (_exe, args) => { calls.push([...args]); return { code: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(result.deskhand, 'ready');
  assert.deepEqual(calls[0]!.slice(5), computerPythonRequirements().packages);
  const saved = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(saved.mcp.servers, existing);
  assert.equal(saved.tools.computer.enabled, false);
  assert.equal(saved.tools.computer.pythonPath, python);
});

test('install-profile 首启：office 安装包、计算机操作安装原生运行组件且默认关闭', async (t: TestContext) => {
  const root = tempDirSync('irmia-install-profile-');
  t.after(() => { /* temp-dirs 统一清理 */ });
  const dataDir = join(root, 'data');
  const pythonDir = join(dataDir, 'tools', 'python');
  mkdirSync(pythonDir, { recursive: true });
  const python = join(pythonDir, 'python.exe');
  writeFileSync(python, '', 'utf8');
  const configPath = join(root, 'config.json');
  const config = defaultConfig(dataDir);
  writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, mcp: { servers: [] } }), 'utf8');
  const profilePath = join(root, 'install-profile.json');
  writeFileSync(profilePath, JSON.stringify({
    schema: 1, product: 'irmia-agent', components: ['core', 'deps', 'office', 'deskhand'],
    office: { installOnFirstRun: true, pythonPackages: ['python-docx', 'openpyxl'] },
    mcpPresets: {
      deskhand: {
        installRequirement: 'deskhand-mcp[all] @ https://github.com/irmia2026/deskhand-mcp/archive/a7c24ae.zip',
        installArgs: ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input',
          'deskhand-mcp[all] @ https://github.com/irmia2026/deskhand-mcp/archive/a7c24ae.zip'],
        enabledByDefault: false,
      },
    },
  }), 'utf8');

  const calls: Array<{ exe: string; args: string[] }> = [];
  const runner: FirstRunRunner = async (exe, args) => {
    calls.push({ exe, args: [...args] });
    return { code: 0, stdout: '', stderr: '' };
  };
  const deps = {
    managedDir: () => pythonDir,
    install: async () => { throw new Error('不应安装已存在的托管 Python'); },
  };
  const result = await applyInstallProfile({ dataDir, configPath, config, deps: deps as never, run: runner });
  assert.equal(result.applied, true);
  assert.equal(result.office, 'ready');
  assert.equal(result.deskhand, 'ready');
  assert.equal(calls[0]!.exe, python);
  assert.deepEqual(calls[0]!.args.slice(0, 5), ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input']);
  assert.deepEqual(calls[1]!.args.slice(0, 2), ['-c', 'import docx, openpyxl, reportlab, PIL, lxml, pdfplumber, pikepdf, pypdfium2']);
  assert.deepEqual(calls[2]!.args.slice(5), ['Pillow', 'pywin32', 'uiautomation']);
  assert.deepEqual(calls[2]!.args.slice(0, 5), ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input']);
  assert.deepEqual(calls[3]!.args, ['-c', 'import PIL, win32api, uiautomation']);

  const saved = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(saved.mcp.servers, []);
  assert.equal(saved.tools.computer.enabled, false);
  assert.equal(saved.tools.computer.pythonPath, python);
  const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
  assert.notEqual(profile.appliedAt, null);
  assert.equal(profile.bootstrap.office, 'ready');
  assert.equal(profile.bootstrap.deskhand, 'ready');
  assert.equal(existsSync(python), true);
});
