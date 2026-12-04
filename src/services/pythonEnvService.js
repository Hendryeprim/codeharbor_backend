import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const WORKSPACES_ROOT = path.resolve(__dirname, '../../storage/task_workspaces');
if (!fs.existsSync(WORKSPACES_ROOT)) {
  fs.mkdirSync(WORKSPACES_ROOT, { recursive: true });
}

export const SHARED_PY_ENV_DIR = path.resolve(__dirname, '../../storage/shared_py_env');
const PYPI_MODULE_ALIASES = {
  sklearn: 'scikit-learn',
  cv2: 'opencv-python',
  pil: 'Pillow',
  bs4: 'beautifulsoup4',
  yaml: 'PyYAML',
  dotenv: 'python-dotenv',
  fitz: 'PyMuPDF',
  docx: 'python-docx',
  pptx: 'python-pptx',
  jose: 'python-jose',
  jwt: 'PyJWT',
  mysql: 'mysql-connector-python',
  psycopg2: 'psycopg2-binary',
  dateutil: 'python-dateutil',
};
let SHARED_ENV_CREATE_INFLIGHT = null;
const MODULE_INSTALL_INFLIGHT = new Map();

const VENV_CANDIDATES = ['venv', '.venv', 'env'];
const PRESERVED_DIRS = new Set(['venv', '.venv', 'env', '.git', '__pycache__', 'node_modules']);

// Fast in-memory caches to keep multi-employee concurrent runs snappy
const WORKSPACE_FILE_HASH_CACHE = new Map(); // absPath -> sha1 signature
const CMD_AVAIL_CACHE = new Map(); // cmd -> { ok, expiresAt }
const CMD_AVAIL_INFLIGHT = new Map(); // cmd -> Promise<boolean>
let SYSTEM_PYTHON_CACHE = { cmd: undefined, expiresAt: 0, inflight: null };
const PIP_LIST_CACHE = new Map(); // cacheKey -> { data, expiresAt }
const PIP_LIST_INFLIGHT = new Map(); // cacheKey -> Promise<object>

const computeFileSignature = (bufOrStr) =>
  `${bufOrStr.length}:${crypto.createHash('sha1').update(bufOrStr).digest('hex')}`;

/**
 * Sanitize IDs to safe directory names
 */
const safeId = (val) => String(val || '').replace(/[^a-zA-Z0-9_-]/g, '_');

/**
 * Get persistent workspace root directory for (userId, taskId)
 */
export const getTaskWorkspaceDir = (userId, taskId) => {
  const dir = path.join(WORKSPACES_ROOT, `${safeId(userId)}_${safeId(taskId)}`);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
};

/**
 * Sync project files from frontend into the persistent workspace without overwriting venv/.git.
 * Uses SHA-1 content hash cache to skip unchanged files cleanly (avoids blocking disk I/O under concurrent load).
 */
export const syncWorkspaceFiles = (workspaceDir, files = []) => {
  if (!Array.isArray(files) || files.length === 0) return;

  const rootResolved = path.resolve(workspaceDir);
  for (const f of files) {
    const rel = String(f.filename || f.path || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!rel || rel.includes('..')) continue;
    const firstSeg = rel.split('/')[0];
    if (PRESERVED_DIRS.has(firstSeg)) continue;

    const resolved = path.resolve(path.join(rootResolved, rel));
    if (!resolved.startsWith(rootResolved)) continue;

    let data;
    if (f.isBinary && typeof f.contentBase64 === 'string') {
      data = Buffer.from(f.contentBase64, 'base64');
    } else if (typeof f.content === 'string') {
      data = Buffer.from(f.content, 'utf8');
    } else {
      continue;
    }

    const sig = computeFileSignature(data);
    if (WORKSPACE_FILE_HASH_CACHE.get(resolved) === sig && fs.existsSync(resolved)) {
      continue;
    }

    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, data);
    WORKSPACE_FILE_HASH_CACHE.set(resolved, sig);
    if (WORKSPACE_FILE_HASH_CACHE.size > 10000) {
      WORKSPACE_FILE_HASH_CACHE.clear();
    }
  }
};

/**
 * Resolve a relative cwd inside workspaceRoot safely (prevents directory escape)
 */
export const resolveSafeCwd = (workspaceDir, currentRelCwd = '', target = '') => {
  const rootResolved = path.resolve(workspaceDir);
  const baseDir = currentRelCwd ? path.resolve(rootResolved, currentRelCwd) : rootResolved;
  const nextDir = target ? path.resolve(baseDir, target) : baseDir;

  if (nextDir !== rootResolved && !nextDir.startsWith(rootResolved + path.sep)) {
    throw new Error('Access denied: Cannot navigate outside the project workspace.');
  }
  if (!fs.existsSync(nextDir) || !fs.statSync(nextDir).isDirectory()) {
    throw new Error(`Directory not found: ${target}`);
  }

  const rel = path.relative(rootResolved, nextDir).replace(/\\/g, '/');
  return { absCwd: nextDir, relCwd: rel };
};

/**
 * Check if a command is available on host (cached + inflight deduplicated)
 */
export const isCommandAvailable = (cmd) => {
  const cached = CMD_AVAIL_CACHE.get(cmd);
  if (cached && cached.expiresAt > Date.now()) {
    return Promise.resolve(cached.ok);
  }
  if (CMD_AVAIL_INFLIGHT.has(cmd)) {
    return CMD_AVAIL_INFLIGHT.get(cmd);
  }

  const probe = new Promise((resolve) => {
    const check = spawn(os.platform() === 'win32' ? `where ${cmd}` : `which ${cmd}`, { shell: true });
    check.on('close', (code) => {
      const ok = code === 0;
      CMD_AVAIL_CACHE.set(cmd, { ok, expiresAt: Date.now() + 5 * 60 * 1000 });
      CMD_AVAIL_INFLIGHT.delete(cmd);
      resolve(ok);
    });
    check.on('error', () => {
      CMD_AVAIL_CACHE.set(cmd, { ok: false, expiresAt: Date.now() + 60 * 1000 });
      CMD_AVAIL_INFLIGHT.delete(cmd);
      resolve(false);
    });
  });

  CMD_AVAIL_INFLIGHT.set(cmd, probe);
  return probe;
};

/**
 * Find system Python command (cached + inflight deduplicated)
 */
export const getSystemPythonCommand = async () => {
  if (SYSTEM_PYTHON_CACHE.expiresAt > Date.now() && SYSTEM_PYTHON_CACHE.cmd !== undefined) {
    return SYSTEM_PYTHON_CACHE.cmd;
  }
  if (SYSTEM_PYTHON_CACHE.inflight) {
    return SYSTEM_PYTHON_CACHE.inflight;
  }

  SYSTEM_PYTHON_CACHE.inflight = (async () => {
    let resolved = null;
    if (os.platform() !== 'win32') {
      if (await isCommandAvailable('python3')) resolved = 'python3';
      else if (await isCommandAvailable('python')) resolved = 'python';
    } else {
      if (await isCommandAvailable('python')) resolved = 'python';
      else if (await isCommandAvailable('python3')) resolved = 'python3';
      else if (await isCommandAvailable('py')) resolved = 'py';
    }
    SYSTEM_PYTHON_CACHE = {
      cmd: resolved,
      expiresAt: Date.now() + (resolved ? 5 * 60 * 1000 : 30 * 1000),
      inflight: null,
    };
    return resolved;
  })();

  return SYSTEM_PYTHON_CACHE.inflight;
};

/**
 * Detect existing Python virtual environment in workspace (venv/, .venv/, env/)
 */
const resolveVenvAtDir = (venvDir, name = 'venv') => {
  const isWin = os.platform() === 'win32';
  if (!fs.existsSync(venvDir) || !fs.statSync(venvDir).isDirectory()) return null;

  const binDir = path.join(venvDir, isWin ? 'Scripts' : 'bin');
  const pythonExe = path.join(binDir, isWin ? 'python.exe' : 'python');
  const python3Exe = path.join(binDir, isWin ? 'python.exe' : 'python3');
  const pipExe = path.join(binDir, isWin ? 'pip.exe' : 'pip');

  const activePython = fs.existsSync(pythonExe)
    ? pythonExe
    : fs.existsSync(python3Exe)
    ? python3Exe
    : null;

  if (!activePython) return null;
  return {
    exists: true,
    name,
    venvDir,
    binDir,
    pythonPath: activePython,
    pipPath: fs.existsSync(pipExe) ? pipExe : null,
  };
};

export const detectSharedVenv = () =>
  resolveVenvAtDir(SHARED_PY_ENV_DIR, 'shared_py_env') || {
    exists: false,
    name: null,
    venvDir: null,
    binDir: null,
    pythonPath: null,
    pipPath: null,
  };

export const ensureSharedVenv = async () => {
  const existing = detectSharedVenv();
  if (existing.exists) return existing;
  if (SHARED_ENV_CREATE_INFLIGHT) return SHARED_ENV_CREATE_INFLIGHT;

  SHARED_ENV_CREATE_INFLIGHT = (async () => {
    const sysPy = await getSystemPythonCommand();
    if (!sysPy) {
      throw new Error('Python interpreter not found on server.');
    }
    fs.mkdirSync(path.dirname(SHARED_PY_ENV_DIR), { recursive: true });
    const env = buildSafeEnv(path.dirname(SHARED_PY_ENV_DIR), null);
    const res = await execInternal(sysPy, ['-m', 'venv', SHARED_PY_ENV_DIR], path.dirname(SHARED_PY_ENV_DIR), env, 90000);
    if (!res.success) {
      throw new Error(`Failed to create shared Python runtime: ${res.stderr || res.stdout}`);
    }
    const created = detectSharedVenv();
    if (!created.exists) {
      throw new Error('Shared Python runtime created, but binary not found.');
    }
    return created;
  })().finally(() => {
    SHARED_ENV_CREATE_INFLIGHT = null;
  });

  return SHARED_ENV_CREATE_INFLIGHT;
};

export const getEffectivePython = async (workspaceDir, venvInfo = null) => {
  const wsVenv = venvInfo || detectVenv(workspaceDir);
  if (wsVenv.exists && wsVenv.pythonPath) {
    return { pythonPath: wsVenv.pythonPath, venv: wsVenv, isShared: false };
  }
  const shared = detectSharedVenv();
  if (shared.exists && shared.pythonPath) {
    return { pythonPath: shared.pythonPath, venv: shared, isShared: true };
  }
  const sysPy = (await getSystemPythonCommand()) || 'python3';
  return { pythonPath: sysPy, venv: { exists: false, name: null, venvDir: null, binDir: null, pythonPath: null }, isShared: false };
};

export const mapModuleToPypi = (moduleName = '') => {
  const root = String(moduleName || '').split('.')[0].trim();
  const alias = PYPI_MODULE_ALIASES[root.toLowerCase()];
  return alias || root;
};

export const installMissingPythonModule = async (moduleName, workspaceDir, venvInfo = null) => {
  const pypiPkg = mapModuleToPypi(moduleName);
  if (!pypiPkg || !/^[A-Za-z0-9._-]+$/.test(pypiPkg)) {
    return { success: false, packageName: pypiPkg, stderr: 'Invalid package name.' };
  }

  let targetVenv = venvInfo && venvInfo.exists ? venvInfo : detectVenv(workspaceDir);
  if (!targetVenv.exists) {
    targetVenv = await ensureSharedVenv();
  }

  const key = `${targetVenv.venvDir}:${pypiPkg.toLowerCase()}`;
  if (MODULE_INSTALL_INFLIGHT.has(key)) {
    return MODULE_INSTALL_INFLIGHT.get(key);
  }

  const job = (async () => {
    const env = buildSafeEnv(workspaceDir, targetVenv);
    const res = await execInternal(
      targetVenv.pythonPath,
      ['-m', 'pip', 'install', pypiPkg],
      workspaceDir,
      env,
      120000
    );
    invalidatePackageCache(targetVenv.venvDir);
    return { ...res, packageName: pypiPkg, venv: targetVenv };
  })().finally(() => {
    MODULE_INSTALL_INFLIGHT.delete(key);
  });

  MODULE_INSTALL_INFLIGHT.set(key, job);
  return job;
};

export const detectVenv = (workspaceDir) => {
  for (const name of VENV_CANDIDATES) {
    const found = resolveVenvAtDir(path.join(workspaceDir, name), name);
    if (found) return found;
  }

  return {
    exists: false,
    name: null,
    venvDir: null,
    binDir: null,
    pythonPath: null,
    pipPath: null,
  };
};

const getSharedSitePackagesPaths = () => {
  const shared = detectSharedVenv();
  if (!shared.exists || !shared.venvDir) return [];
  if (os.platform() === 'win32') {
    const p = path.join(shared.venvDir, 'Lib', 'site-packages');
    return fs.existsSync(p) ? [p] : [];
  }
  const libDir = path.join(shared.venvDir, 'lib');
  if (!fs.existsSync(libDir)) return [];
  const dirs = [];
  try {
    for (const ent of fs.readdirSync(libDir, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith('python')) {
        const sp = path.join(libDir, ent.name, 'site-packages');
        if (fs.existsSync(sp)) dirs.push(sp);
      }
    }
  } catch {}
  return dirs;
};

/**
 * Build isolated environment variables with active venv prepended to PATH and shared runtime fallback in PYTHONPATH
 */
export const buildSafeEnv = (workspaceDir, venvInfo = null) => {
  const pathSep = os.platform() === 'win32' ? ';' : ':';
  const basePath = process.env.PATH || '';
  const finalPath = venvInfo?.exists && venvInfo.binDir ? `${venvInfo.binDir}${pathSep}${basePath}` : basePath;
  const pythonPaths = [
    workspaceDir,
    path.join(workspaceDir, 'backend'),
    path.join(workspaceDir, 'src'),
  ];
  try {
    for (const ent of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
      if (ent.isDirectory() && !PRESERVED_DIRS.has(ent.name) && !ent.name.startsWith('.')) {
        pythonPaths.push(path.join(workspaceDir, ent.name));
      }
    }
  } catch {}
  // Inherit shared pre-warmed packages even inside custom workspace venvs
  for (const sp of getSharedSitePackagesPaths()) {
    pythonPaths.push(sp);
  }
  const uniquePythonPaths = [...new Set(pythonPaths)].filter((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  const env = {
    PATH: finalPath,
    PYTHONPATH: uniquePythonPaths.join(pathSep),
    SYSTEMROOT: process.env.SYSTEMROOT || '',
    TEMP: process.env.TEMP || os.tmpdir(),
    TMP: process.env.TMP || os.tmpdir(),
    HOME: workspaceDir,
    USERPROFILE: workspaceDir,
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    MPLBACKEND: 'Agg',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    PIP_NO_INPUT: '1',
    STREAMLIT_SERVER_HEADLESS: 'true',
    STREAMLIT_BROWSER_GATHER_USAGE_STATS: 'false',
    STREAMLIT_LOGGER_LEVEL: 'error',
  };

  if (venvInfo?.exists && venvInfo.venvDir) {
    env.VIRTUAL_ENV = venvInfo.venvDir;
  }

  // Safely load workspace-local .env (if employee created one for API keys like GEMINI_API_KEY / OPENAI_API_KEY)
  try {
    const wsEnvPath = path.join(workspaceDir, '.env');
    if (fs.existsSync(wsEnvPath)) {
      const lines = fs.readFileSync(wsEnvPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const k = trimmed.slice(0, eqIdx).trim();
        let v = trimmed.slice(eqIdx + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !(k in env)) {
          env[k] = v;
        }
      }
    }
  } catch (_) {}

  return env;
};

/**
 * Run a short internal command safely (used for pip list, venv creation)
 */
const execInternal = (file, args, cwd, env, timeoutMs = 45000) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(file, args, { cwd, env, shell: false, windowsHide: true });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve({ success: false, stdout, stderr: `${stderr}\nCommand timed out.`, exitCode: 124 });
    }, timeoutMs);

    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ success: code === 0, stdout, stderr, exitCode: code ?? 0 });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ success: false, stdout, stderr: err.message, exitCode: 1 });
    });
  });

/**
 * Create a Python virtual environment inside the workspace
 */
export const createVenv = async (workspaceDir, venvName = 'venv') => {
  const safeName = VENV_CANDIDATES.includes(venvName) ? venvName : 'venv';
  const existing = detectVenv(workspaceDir);
  if (existing.exists) {
    return { created: false, venv: existing, message: `Virtual environment '${existing.name}' is already active.` };
  }

  const sysPy = await getSystemPythonCommand();
  if (!sysPy) {
    throw new Error('Python interpreter not found on server. Please install Python 3 to create a virtual environment.');
  }

  const env = buildSafeEnv(workspaceDir, null);
  const res = await execInternal(sysPy, ['-m', 'venv', safeName], workspaceDir, env, 60000);
  if (!res.success) {
    throw new Error(`Failed to create virtual environment: ${res.stderr || res.stdout || 'Unknown error'}`);
  }

  const createdVenv = detectVenv(workspaceDir);
  if (!createdVenv.exists) {
    throw new Error('Virtual environment directory was created, but Python binary was not found inside it.');
  }

  return {
    created: true,
    venv: createdVenv,
    message: `Virtual environment '${createdVenv.name}' created and activated.`,
  };
};

/**
 * Parse requirements.txt lines into structured dependency objects
 */
export const parseRequirementsTxt = (content = '') => {
  const lines = String(content).split(/\r?\n/);
  const deps = [];
  const invalidLines = [];

  for (let i = 0; i < lines.length; i++) {
    let raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;

    // Strip inline comments
    const hashIdx = raw.indexOf(' #');
    if (hashIdx !== -1) raw = raw.slice(0, hashIdx).trim();
    if (!raw) continue;

    // Skip pip option flags (-r, --extra-index-url, etc.)
    if (raw.startsWith('-')) continue;

    // Strip environment markers (; python_version < ...)
    const semiIdx = raw.indexOf(';');
    if (semiIdx !== -1) raw = raw.slice(0, semiIdx).trim();

    // Match package name (with optional [extras]) and optional valid version specifiers
    const match = raw.match(/^([A-Za-z0-9._-]+)(\[[^\]]+\])?(?:\s*((?:===|==|!=|>=|<=|~=|>|<)\s*[A-Za-z0-9.*_+-]+(?:\s*,\s*(?:===|==|!=|>=|<=|~=|>|<)\s*[A-Za-z0-9.*_+-]+)*))?$/);
    if (!match) {
      invalidLines.push({ line: i + 1, raw });
      continue;
    }

    const name = match[1];
    const extras = match[2] || '';
    const constraint = (match[3] || '').trim();

    deps.push({
      name,
      normalizedName: name.toLowerCase().replace(/[-_.]+/g, '-'),
      extras,
      constraint: constraint || 'latest',
      raw,
    });
  }

  return { deps, invalidLines };
};

/**
 * Compare semantic-ish versions numerically for common operators (==, >=, <=, >, <, ~=)
 */
const compareVersions = (a, b) => {
  const pa = String(a).split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = String(b).split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
};

export const satisfiesConstraint = (installedVersion, constraint) => {
  if (!constraint || constraint === 'latest') return true;
  const specs = constraint.split(',').map((s) => s.trim()).filter(Boolean);
  for (const spec of specs) {
    const m = spec.match(/^(==|!=|>=|<=|~=|>|<)\s*(.+)$/);
    if (!m) continue;
    const op = m[1];
    const target = m[2].trim();
    const cmp = compareVersions(installedVersion, target);
    if (op === '==' && cmp !== 0) return false;
    if (op === '!=' && cmp === 0) return false;
    if (op === '>=' && cmp < 0) return false;
    if (op === '<=' && cmp > 0) return false;
    if (op === '>' && cmp <= 0) return false;
    if (op === '<' && cmp >= 0) return false;
    if (op === '~=' && cmp < 0) return false;
  }
  return true;
};

export const invalidatePackageCache = (venvDir = null) => {
  if (venvDir) {
    PIP_LIST_CACHE.delete(`venv:${venvDir}`);
  } else {
    PIP_LIST_CACHE.clear();
  }
};

/**
 * Query installed packages inside the active venv (or system python if no venv).
 * Cached & inflight-deduplicated so multiple concurrent workspace opens don't spawn redundant pip processes.
 */
export const getInstalledPackages = async (workspaceDir, venvInfo) => {
  const cacheKey = venvInfo?.exists && venvInfo.venvDir ? `venv:${venvInfo.venvDir}` : 'global';
  const ttlMs = venvInfo?.exists ? 30 * 1000 : 60 * 1000;

  const cached = PIP_LIST_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  if (PIP_LIST_INFLIGHT.has(cacheKey)) {
    return PIP_LIST_INFLIGHT.get(cacheKey);
  }

  const probe = (async () => {
    const env = buildSafeEnv(workspaceDir, venvInfo);
    const pyCmd = venvInfo?.exists ? venvInfo.pythonPath : await getSystemPythonCommand();
    if (!pyCmd) {
      return { available: false, error: 'Python interpreter not found.', packages: [] };
    }

    const res = await execInternal(pyCmd, ['-m', 'pip', 'list', '--format=json'], workspaceDir, env, 20000);
    if (!res.success) {
      return {
        available: false,
        error: res.stderr || 'Pip is not installed or unavailable in this environment.',
        packages: [],
      };
    }

    try {
      const parsed = JSON.parse(res.stdout || '[]');
      const result = {
        available: true,
        error: null,
        packages: Array.isArray(parsed)
          ? parsed.map((p) => ({
              name: p.name,
              normalizedName: String(p.name).toLowerCase().replace(/[-_.]+/g, '-'),
              version: p.version,
            }))
          : [],
      };
      PIP_LIST_CACHE.set(cacheKey, { data: result, expiresAt: Date.now() + ttlMs });
      return result;
    } catch {
      return { available: false, error: 'Failed to parse pip list output.', packages: [] };
    }
  })().finally(() => {
    PIP_LIST_INFLIGHT.delete(cacheKey);
  });

  PIP_LIST_INFLIGHT.set(cacheKey, probe);
  return probe;
};

export const findWorkspaceRequirementsPaths = (workspaceDir) => {
  const candidates = [
    path.join(workspaceDir, 'requirements.txt'),
    path.join(workspaceDir, 'requirements.txt.txt'),
    path.join(workspaceDir, 'backend', 'requirements.txt'),
    path.join(workspaceDir, 'app', 'requirements.txt'),
    path.join(workspaceDir, 'api', 'requirements.txt'),
    path.join(workspaceDir, 'frontend', 'requirements.txt'),
    path.join(workspaceDir, 'server', 'requirements.txt'),
  ];
  try {
    for (const ent of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
      if (ent.isDirectory() && !PRESERVED_DIRS.has(ent.name) && !ent.name.startsWith('.')) {
        candidates.push(path.join(workspaceDir, ent.name, 'requirements.txt'));
      }
    }
  } catch {}
  return [...new Set(candidates)].filter((p) => fs.existsSync(p));
};

/**
 * Inspect workspace: venv status, requirements.txt (root or nested), installed packages, conflicts, and summary
 */
export const getWorkspaceDependencyStatus = async (workspaceDir) => {
  const venv = detectVenv(workspaceDir);
  const reqPaths = findWorkspaceRequirementsPaths(workspaceDir);
  const hasRequirements = reqPaths.length > 0;
  const rawRequirements = hasRequirements
    ? reqPaths.map((p) => fs.readFileSync(p, 'utf8')).join('\n')
    : '';
  const { deps, invalidLines } = hasRequirements
    ? parseRequirementsTxt(rawRequirements)
    : { deps: [], invalidLines: [] };

  const installedInfo = await getInstalledPackages(workspaceDir, venv);
  const installedMap = new Map(installedInfo.packages.map((p) => [p.normalizedName, p]));

  const dependencies = deps.map((dep) => {
    const found = installedMap.get(dep.normalizedName);
    if (!found) {
      return {
        name: dep.name,
        constraint: dep.constraint,
        installedVersion: null,
        status: 'MISSING',
      };
    }
    const ok = satisfiesConstraint(found.version, dep.constraint);
    return {
      name: dep.name,
      constraint: dep.constraint,
      installedVersion: found.version,
      status: ok ? 'INSTALLED' : 'CONFLICT',
    };
  });

  const summary = {
    totalRequired: dependencies.length,
    installed: dependencies.filter((d) => d.status === 'INSTALLED').length,
    missing: dependencies.filter((d) => d.status === 'MISSING').length,
    conflicts: dependencies.filter((d) => d.status === 'CONFLICT').length,
  };

  const statusPayload = {
    venv: {
      exists: venv.exists,
      name: venv.name,
    },
    pipAvailable: installedInfo.available,
    pipError: installedInfo.error,
    hasRequirements,
    rawRequirements,
    invalidLines,
    dependencies,
    installedPackages: installedInfo.packages,
    summary,
    updatedAt: new Date().toISOString(),
  };

  // Persist snapshot for future reference
  try {
    fs.writeFileSync(path.join(workspaceDir, '.coderharbor_deps.json'), JSON.stringify(statusPayload, null, 2), 'utf8');
  } catch {}

  return statusPayload;
};
