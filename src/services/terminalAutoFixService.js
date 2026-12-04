import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import {
  installMissingPythonModule,
  getEffectivePython,
  buildSafeEnv,
} from './pythonEnvService.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  '.ch_classes',
  '.pytest_cache',
  'dist',
  'build',
]);

/**
 * Extract missing Python module name from stderr traceback.
 */
export function extractMissingPythonModule(text = '') {
  const m = text.match(/ModuleNotFoundError:\s+No module named ['"]([^'"]+)['"]/i);
  if (!m) return null;
  const mod = m[1].trim().split('.')[0];
  return mod || null;
}

/**
 * Extract missing file path from Python FileNotFoundError.
 */
export function extractMissingFilePath(text = '') {
  const m = text.match(/FileNotFoundError:\s+\[Errno \d+\]\s+No such file or directory:\s+['"]([^'"]+)['"]/i);
  return m ? m[1].trim() : null;
}

/**
 * Extract missing Node.js package name from Cannot find module / ERR_MODULE_NOT_FOUND.
 */
export function extractMissingNodeModule(text = '') {
  const cjs = text.match(/Cannot find module ['"]([^'"]+)['"]/i);
  if (cjs) return cjs[1].trim();
  const esm = text.match(/Cannot find package ['"]([^'"]+)['"]/i);
  if (esm) return esm[1].trim();
  return null;
}

/**
 * Normalize a Node module specifier to its installable npm package name.
 */
function normalizeNpmPackageName(specifier = '') {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || /^[a-zA-Z]:/.test(specifier)) {
    return null;
  }
  if (specifier.startsWith('node:')) return null;
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return specifier.split('/')[0];
}

/**
 * Walk upward from startDir (bounded by workspaceDir) to find nearest package.json directory.
 */
function findNearestPackageJsonDir(startDir, workspaceDir) {
  let cur = path.resolve(startDir);
  const root = path.resolve(workspaceDir);
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(cur, 'package.json'))) {
      return cur;
    }
    if (cur === root) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Search workspaceDir recursively (bounded depth) for a directory from which missingRelPath resolves.
 */
export function findCwdForMissingFile(workspaceDir, missingPath, maxDepth = 4) {
  const normalizedTarget = missingPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const targetBase = path.basename(normalizedTarget);
  if (!targetBase) return null;

  const queue = [{ dir: path.resolve(workspaceDir), depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    const candidate = path.resolve(dir, normalizedTarget);
    if (fs.existsSync(candidate)) {
      return dir;
    }
    if (depth >= maxDepth) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isDirectory() && !SKIP_DIRS.has(ent.name)) {
        queue.push({ dir: path.join(dir, ent.name), depth: depth + 1 });
      } else if (ent.isFile() && ent.name === targetBase) {
        if (!normalizedTarget.includes('/')) {
          return dir;
        }
      }
    }
  }
  return null;
}

/**
 * Execute a short repair command (e.g. npm install) asynchronously with timeout.
 */
function runRepairCommand(cmd, cwd, env, timeoutMs = 90000) {
  return new Promise((resolve) => {
    exec(cmd, { cwd, env, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        success: !err,
        stdout: stdout || '',
        stderr: stderr || '',
        error: err ? err.message : null,
      });
    });
  });
}

/**
 * Attempt to automatically diagnose and fix a terminal execution error across Python, Node/JS, and Java.
 * Returns { fixed: boolean, key?: string, message?: string, rerunCmd?: string, rerunCwd?: string, nextVenv?: object }.
 */
export async function attemptAutoHeal({
  command,
  stderrText = '',
  stdoutText = '',
  workspaceDir,
  spawnCwd,
  venv,
  attemptedFixes = new Set(),
}) {
  const combined = `${stderrText}\n${stdoutText}`;

  // 1. Python: Missing module -> install into shared/project runtime
  const missingPyMod = extractMissingPythonModule(combined);
  if (missingPyMod) {
    const key = `pymod:${missingPyMod.toLowerCase()}`;
    if (!attemptedFixes.has(key)) {
      attemptedFixes.add(key);
      const inst = await installMissingPythonModule(missingModSafe(missingPyMod), workspaceDir, venv);
      if (inst.success) {
        const eff = await getEffectivePython(workspaceDir, venv);
        const rerunCmd = command.replace(/^"[^"]+"|\S+/, `"${eff.pythonPath}"`);
        return {
          fixed: true,
          key,
          message: `\n[Auto-Fix]: Installed missing Python package '${missingPyMod}' and re-running...\n`,
          rerunCmd,
          rerunCwd: spawnCwd,
          nextVenv: eff.venv,
          installLogs: { stdout: inst.stdout, stderr: inst.stderr },
        };
      }
      return {
        fixed: false,
        diagnostic: `\n[Auto-Fix failed]: Could not install '${missingPyMod}'. ${inst.stderr || ''}\n`,
      };
    }
  }

  // 1b. Python Pytest: Missing Playwright fixture ('page', 'browser', 'context', 'playwright')
  const missingFixture = combined.match(/fixture\s+['"](page|browser|context|browser_name|playwright)['"]\s+not found/i);
  if (missingFixture && !attemptedFixes.has('pymod:pytest-playwright')) {
    attemptedFixes.add('pymod:pytest-playwright');
    const inst = await installMissingPythonModule('pytest-playwright', workspaceDir, venv);
    if (inst.success) {
      const eff = await getEffectivePython(workspaceDir, venv);
      await runRepairCommand(`"${eff.pythonPath}" -m playwright install chromium`, spawnCwd, buildSafeEnv(workspaceDir, eff.venv), 120000);
      const rerunCmd = command.replace(/^"[^"]+"|\S+/, `"${eff.pythonPath}"`);
      return {
        fixed: true,
        key: 'pymod:pytest-playwright',
        message: `\n[Auto-Fix]: Installed 'pytest-playwright' for '${missingFixture[1]}' fixture and re-running...\n`,
        rerunCmd,
        rerunCwd: spawnCwd,
        nextVenv: eff.venv,
        installLogs: { stdout: inst.stdout, stderr: inst.stderr },
      };
    }
  }

  // 1c. Python Playwright: Missing browser binary
  if (
    /Executable doesn't exist at/i.test(combined) &&
    /\b(?:python|pytest)\b/i.test(command) &&
    !attemptedFixes.has('py-pw-browsers')
  ) {
    attemptedFixes.add('py-pw-browsers');
    const eff = await getEffectivePython(workspaceDir, venv);
    const res = await runRepairCommand(
      `"${eff.pythonPath}" -m playwright install chromium`,
      spawnCwd,
      buildSafeEnv(workspaceDir, eff.venv),
      120000
    );
    if (res.success) {
      return {
        fixed: true,
        key: 'py-pw-browsers',
        message: '\n[Auto-Fix]: Installed Python Playwright Chromium browser and re-running...\n',
        rerunCmd: command,
        rerunCwd: spawnCwd,
      };
    }
  }

  // 2. Python / pip: FileNotFoundError or missing requirements.txt -> locate nested directory and rerun from there
  const missingReqMatch = combined.match(/Could not open requirements file:\s+\[Errno \d+\]\s+No such file or directory:\s+['"]([^'"]+)['"]/i);
  const missingFile = (missingReqMatch && missingReqMatch[1].trim()) || extractMissingFilePath(combined);
  if (missingFile && !path.isAbsolute(missingFile)) {
    const key = `pyfile:${missingFile}`;
    if (!attemptedFixes.has(key)) {
      attemptedFixes.add(key);
      const matchedDir = findCwdForMissingFile(workspaceDir, missingFile);
      if (matchedDir && path.resolve(matchedDir) !== path.resolve(spawnCwd)) {
        return {
          fixed: true,
          key,
          message: `\n[Auto-Fix]: Located '${missingFile}' in '${path.relative(workspaceDir, matchedDir) || '.'}' and re-running...\n`,
          rerunCmd: command,
          rerunCwd: matchedDir,
        };
      }
    }
  }

  // 3. Node.js / Playwright / Jest: Missing module or missing node_modules
  const missingNodeSpec = extractMissingNodeModule(combined);
  if (missingNodeSpec) {
    const pkgDir = findNearestPackageJsonDir(spawnCwd, workspaceDir) || spawnCwd;
    const hasPkgJson = fs.existsSync(path.join(pkgDir, 'package.json'));
    const hasNodeModules = fs.existsSync(path.join(pkgDir, 'node_modules'));
    const env = buildSafeEnv(workspaceDir, venv);

    if (hasPkgJson && !hasNodeModules && !attemptedFixes.has(`npminstall:${pkgDir}`)) {
      const key = `npminstall:${pkgDir}`;
      attemptedFixes.add(key);
      const res = await runRepairCommand('npm install --no-audit --no-fund --silent', pkgDir, env);
      if (res.success) {
        return {
          fixed: true,
          key,
          message: `\n[Auto-Fix]: Installed Node.js dependencies in '${path.relative(workspaceDir, pkgDir) || '.'}' and re-running...\n`,
          rerunCmd: command,
          rerunCwd: spawnCwd,
        };
      }
    }

    const pkgName = normalizeNpmPackageName(missingNodeSpec);
    if (pkgName && !attemptedFixes.has(`npmpkg:${pkgName}`)) {
      const key = `npmpkg:${pkgName}`;
      attemptedFixes.add(key);
      const res = await runRepairCommand(
        `npm install "${pkgName}" --no-save --no-audit --no-fund --silent`,
        pkgDir,
        env
      );
      if (res.success) {
        return {
          fixed: true,
          key,
          message: `\n[Auto-Fix]: Installed missing Node package '${pkgName}' and re-running...\n`,
          rerunCmd: command,
          rerunCwd: spawnCwd,
        };
      }
    }
  }

  // 4. Node.js: ESM syntax in CommonJS context
  if (
    /SyntaxError:\s+Cannot use import statement outside a module/i.test(combined) &&
    /\bnode\b/i.test(command) &&
    !command.includes('--experimental-default-type=module')
  ) {
    const key = 'node-esm-flag';
    if (!attemptedFixes.has(key)) {
      attemptedFixes.add(key);
      const rerunCmd = command.replace(/\bnode\b/, 'node --experimental-default-type=module');
      return {
        fixed: true,
        key,
        message: '\n[Auto-Fix]: Enabled ES Module mode (--experimental-default-type=module) and re-running...\n',
        rerunCmd,
        rerunCwd: spawnCwd,
      };
    }
  }

  // 5. Playwright (JS): Missing firefox/webkit/chromium browser binary
  if (
    /Executable doesn't exist at|Please run the following command to download new browsers/i.test(combined) &&
    /\bplaywright\s+test\b/i.test(command)
  ) {
    if (/firefox|webkit/i.test(combined) && !command.includes('--project=chromium') && !attemptedFixes.has('pw-project-chromium')) {
      attemptedFixes.add('pw-project-chromium');
      return {
        fixed: true,
        key: 'pw-project-chromium',
        message: '\n[Auto-Fix]: Switching Playwright target to installed Chromium (--project=chromium) and re-running...\n',
        rerunCmd: `${command} --project=chromium`,
        rerunCwd: spawnCwd,
      };
    }
    if (!attemptedFixes.has('pw-browsers')) {
      const key = 'pw-browsers';
      attemptedFixes.add(key);
      const env = buildSafeEnv(workspaceDir, venv);
      const res = await runRepairCommand('npx playwright install chromium', spawnCwd, env, 120000);
      if (res.success) {
        return {
          fixed: true,
          key,
          message: '\n[Auto-Fix]: Installed Playwright Chromium browser and re-running...\n',
          rerunCmd: command,
          rerunCwd: spawnCwd,
        };
      }
    }
  }

  // 6. Java: Public class filename mismatch ("class Foo is public, should be declared in a file named Foo.java")
  const javaMismatch = combined.match(
    /([^:\s]+\.java):\d+:\s+error:\s+class\s+([A-Za-z_]\w*)\s+is public,\s+should be declared in a file named\s+\2\.java/i
  );
  if (javaMismatch) {
    const srcFile = javaMismatch[1].trim();
    const className = javaMismatch[2].trim();
    const key = `java-rename:${className}`;
    if (!attemptedFixes.has(key)) {
      attemptedFixes.add(key);
      const fullSrcPath = path.isAbsolute(srcFile) ? srcFile : path.resolve(spawnCwd, srcFile);
      if (fs.existsSync(fullSrcPath)) {
        const tempDir = path.join(spawnCwd, '.ch_classes', '_autofix_src');
        fs.mkdirSync(tempDir, { recursive: true });
        const fixedJavaFile = path.join(tempDir, `${className}.java`);
        fs.copyFileSync(fullSrcPath, fixedJavaFile);
        const rerunCmd = `javac -d .ch_classes "${fixedJavaFile}" && java -cp ".ch_classes" ${className}`;
        return {
          fixed: true,
          key,
          message: `\n[Auto-Fix]: Matched Java public class '${className}' to '${className}.java' and re-running...\n`,
          rerunCmd,
          rerunCwd: spawnCwd,
        };
      }
    }
  }

  return { fixed: false };
}

function missingModSafe(mod) {
  return String(mod || '').trim();
}
