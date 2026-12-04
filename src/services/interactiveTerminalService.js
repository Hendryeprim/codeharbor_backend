import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { detectLanguageFromFilename, executeCodeSnippet, buildJavaProjectRunPlan } from './codeExecutionService.js';
import {
  executeExcelOrCsv,
  executeJupyterNotebook,
  executeDataAnalystPython,
  inspectPowerBiFile,
} from './dataAnalystExecutionService.js';
import { activeExecutionsMap, getAvailablePort, waitForPort } from './isolatedExecutionWorker.js';
import {
  getTaskWorkspaceDir,
  syncWorkspaceFiles,
  resolveSafeCwd,
  detectVenv,
  buildSafeEnv,
  getSystemPythonCommand,
  isCommandAvailable,
  invalidatePackageCache,
  findWorkspaceRequirementsPaths,
  getEffectivePython,
  installMissingPythonModule,
} from './pythonEnvService.js';
import { attemptAutoHeal } from './terminalAutoFixService.js';
import { acquireExecutionSlot } from './executionQueueService.js';

const SESSIONS = new Map();
const WORKSPACE_CWDS = new Map(); // key: `${userId}_${taskId}` -> relative cwd string
const MAX_SESSION_MS = 180000; // 3 minutes max per interactive/pip run
const MAX_PREVIEW_SERVER_MS = 15 * 60 * 1000; // 15 minutes max for live workspace Streamlit app
const MAX_OUTPUT_CHARS = 350000;

const buildWorkspacePreviewKey = (userId, taskId) => {
  const cleanUser = String(userId || 'u').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  const cleanTask = String(taskId || 't').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  return `ws_${cleanUser}_${cleanTask}`;
};

const getCanonicalWorkspacePreviewUrl = (previewKey, requestHost = '') => {
  const subpath = `/api/preview/${previewKey}/`;
  if (process.env.BACKEND_PUBLIC_URL) {
    return `${process.env.BACKEND_PUBLIC_URL.replace(/\/$/, '')}${subpath}`;
  }
  const cleanHost = String(requestHost || '').trim();
  if (cleanHost && !cleanHost.includes('localhost') && !cleanHost.includes('127.0.0.1')) {
    return `https://${cleanHost}${subpath}`;
  }
  if (process.env.NODE_ENV === 'production') {
    return `https://api.coderharbor.com${subpath}`;
  }
  const port = process.env.PORT || 5050;
  return `http://${cleanHost || `localhost:${port}`}${subpath}`;
};

export const stopTaskPreviewServer = (userId, taskId) => {
  const previewKey = buildWorkspacePreviewKey(userId, taskId);
  const existing = activeExecutionsMap.get(previewKey);
  if (!existing) return false;
  if (existing.expiryTimer) clearTimeout(existing.expiryTimer);
  try {
    if (existing.child) {
      if (os.platform() === 'win32') {
        spawn(`taskkill /pid ${existing.child.pid} /T /F`, { shell: true });
      } else {
        existing.child.kill('SIGTERM');
      }
    }
  } catch {}
  activeExecutionsMap.delete(previewKey);
  return true;
};

const isStreamlitFileContent = (absPath, fallbackContent = '') => {
  try {
    const content = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : String(fallbackContent || '');
    return /\bimport\s+streamlit\b|\bfrom\s+streamlit\b|\bst\.(?:title|header|subheader|write|dataframe|info|markdown|chat_input|chat_message|sidebar|button|selectbox|text_input)\s*\(/i.test(
      content
    );
  } catch {
    return /\bimport\s+streamlit\b|\bfrom\s+streamlit\b|\bst\.(?:title|header|subheader|write|dataframe|info|markdown|chat_input|chat_message|sidebar|button|selectbox|text_input)\s*\(/i.test(
      String(fallbackContent || '')
    );
  }
};

const detectFastApiTarget = (workspaceDir, absCwd, relPath, fallbackContent = '') => {
  try {
    const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const candidateAbs = fs.existsSync(path.resolve(absCwd, cleanRel))
      ? path.resolve(absCwd, cleanRel)
      : path.resolve(workspaceDir, cleanRel);
    const content = fs.existsSync(candidateAbs)
      ? fs.readFileSync(candidateAbs, 'utf8')
      : String(fallbackContent || '');

    if (!/\bFastAPI\s*\(/.test(content) || /\buvicorn\.run\s*\(/.test(content)) {
      return null;
    }

    const appMatch = content.match(/\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*FastAPI\s*\(/);
    const appVar = appMatch ? appMatch[1] : 'app';

    let runCwd = workspaceDir;
    let moduleRel = cleanRel;
    if (cleanRel.startsWith('backend/') && /\bfrom\s+app\./.test(content)) {
      runCwd = path.join(workspaceDir, 'backend');
      moduleRel = cleanRel.slice('backend/'.length);
    }
    const modulePath = moduleRel.replace(/\.py$/i, '').replace(/\//g, '.');
    return {
      relPath: cleanRel,
      runCwd,
      moduleSpec: `${modulePath}:${appVar}`,
    };
  } catch {
    return null;
  }
};

const cleanupSession = (sessionId) => {
  const session = SESSIONS.get(sessionId);
  if (!session) return;
  if (session.timer) clearTimeout(session.timer);
  session.releaseSlot?.();
  session.releaseSlot = null;
  try {
    if (session.child && !session.closed) {
      if (os.platform() === 'win32') {
        spawn(`taskkill /pid ${session.child.pid} /T /F`, { shell: true });
      } else {
        session.child.kill('SIGKILL');
      }
    }
  } catch {}
  SESSIONS.delete(sessionId);
};

const emitEvent = (session, eventName, payload) => {
  const dataStr = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  if (session.res && !session.res.writableEnded) {
    session.res.write(dataStr);
  } else {
    session.buffer.push(dataStr);
  }
};

const isDataAnalystPythonContext = (skillSlug = '', files = [], pySource = '') => {
  if (/\binput\s*\(/.test(pySource)) return false;
  const s = String(skillSlug || '').toLowerCase();
  if (s.includes('data') || s.includes('analyst') || s.includes('powerbi') || s.includes('bi')) return true;
  if (/\b(matplotlib|seaborn|pyplot|plotly|model\.bim|pbip|pbix|openpyxl|pandas|report\.json)\b/i.test(pySource)) {
    return true;
  }
  if (
    Array.isArray(files) &&
    files.some((f) => /\.(pbip|pbix|pbit|bim|tmdl|dax|xlsx|xlsm|xls|csv|ipynb)$/i.test(f.filename || f.path || ''))
  ) {
    return true;
  }
  return false;
};

const findNearestPackageJsonDir = (startDir, rootDir) => {
  let cur = path.resolve(startDir);
  const root = path.resolve(rootDir);
  while (cur.startsWith(root)) {
    if (fs.existsSync(path.join(cur, 'package.json'))) return cur;
    if (cur === root) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
};

const buildJsExecutionCommand = (workspaceDir, safeEntry, entryContent = '') => {
  const entryAbs = path.join(workspaceDir, safeEntry);
  const entryDir = path.dirname(entryAbs);
  const pkgDir = findNearestPackageJsonDir(entryDir, workspaceDir);
  let pkgJson = null;
  if (pkgDir) {
    try {
      pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    } catch {}
  }

  const allDeps = { ...(pkgJson?.dependencies || {}), ...(pkgJson?.devDependencies || {}) };
  const lowerEntry = safeEntry.toLowerCase();
  const isCypress =
    lowerEntry.includes('cypress.config') ||
    /\.cy\.(?:js|ts|mjs|cjs|jsx|tsx)$/i.test(lowerEntry) ||
    Boolean(allDeps.cypress);
  const isPlaywright =
    !isCypress &&
    (lowerEntry.includes('playwright.config') ||
      /\.spec\.(?:js|ts|mjs|cjs)$/i.test(lowerEntry) ||
      Boolean(allDeps['@playwright/test']) ||
      /@playwright\/test/.test(entryContent));
  const isJestOrVitest =
    !isCypress &&
    !isPlaywright &&
    (/\.test\.(?:js|ts|mjs|cjs|jsx|tsx)$/i.test(lowerEntry) ||
      Boolean(allDeps.jest || allDeps.vitest || allDeps.mocha));

  if (isCypress || isPlaywright || isJestOrVitest) {
    const runDir = pkgDir || entryDir;
    const needInstall = pkgDir && !fs.existsSync(path.join(pkgDir, 'node_modules'));
    const cdPrefix = runDir !== workspaceDir ? `cd "${runDir}" && ` : '';
    const installPrefix = needInstall ? 'npm install --no-audit --no-fund --silent && ' : '';
    const relToRunDir = path.relative(runDir, entryAbs).replace(/\\/g, '/');

    if (isCypress) {
      const specArg = /\.cy\.(?:js|ts|mjs|cjs|jsx|tsx)$/i.test(lowerEntry) ? `--spec "${relToRunDir}" ` : '';
      const hasCypressBin = fs.existsSync(path.join(runDir, 'node_modules', '.bin', 'cypress'));
      const cypressInstall = !needInstall && !hasCypressBin ? 'npm install --no-save --no-audit --no-fund --silent cypress && ' : '';
      return `${cdPrefix}${installPrefix}${cypressInstall}npx cypress run ${specArg}`.trim();
    }
    if (isPlaywright) {
      const specArg = /\.spec\.(?:js|ts|mjs|cjs)$/i.test(lowerEntry) ? `"${relToRunDir}" ` : '';
      const hasPwTest =
        fs.existsSync(path.join(runDir, 'node_modules', '@playwright', 'test')) ||
        fs.existsSync(path.join(workspaceDir, 'node_modules', '@playwright', 'test'));
      const pwInstall = !needInstall && !hasPwTest ? 'npm install --no-save --no-audit --no-fund --silent @playwright/test && ' : '';
      let projectArg = '';
      try {
        const cfgFile = ['playwright.config.js', 'playwright.config.ts', 'playwright.config.mjs']
          .map((f) => path.join(runDir, f))
          .find((p) => fs.existsSync(p));
        if (cfgFile) {
          const cfgText = fs.readFileSync(cfgFile, 'utf8');
          if (/['"]chromium['"]/.test(cfgText) && /(?:firefox|webkit)/i.test(cfgText)) {
            projectArg = ' --project=chromium';
          }
        }
      } catch {}
      return `${cdPrefix}${installPrefix}${pwInstall}npx playwright test ${specArg}--reporter=list${projectArg}`.trim();
    }
    if (allDeps.vitest) {
      return `${cdPrefix}${installPrefix}npx vitest run`;
    }
    if (allDeps.mocha) {
      return `${cdPrefix}${installPrefix}npx mocha "${relToRunDir}"`;
    }
    if (pkgJson?.scripts?.test && !pkgJson.scripts.test.includes('no test specified')) {
      return `${cdPrefix}${installPrefix}npm test`;
    }
    return `${cdPrefix}${installPrefix}npx jest`;
  }

  if (/\.(?:ts|tsx)$/i.test(lowerEntry)) {
    return `npx --yes tsx "${safeEntry}"`;
  }
  return `node "${safeEntry}"`;
};

const extractMissingPythonModule = (text = '') => {
  const m = String(text || '').match(/No module named\s+['"]?([A-Za-z0-9_.-]+)['"]?/i);
  return m ? m[1] : null;
};

const extractTopImportsFromPython = (source = '') => {
  const mods = new Set();
  const lines = String(source || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    let m = trimmed.match(/^import\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (m) mods.add(m[1]);
    m = trimmed.match(/^from\s+([A-Za-z_][A-Za-z0-9_]*)\s+import\b/);
    if (m) mods.add(m[1]);
  }
  const commonThirdParty = new Set([
    'pandas', 'numpy', 'matplotlib', 'seaborn', 'scipy', 'sklearn', 'openpyxl', 'xlsxwriter',
    'plotly', 'streamlit', 'fastapi', 'uvicorn', 'pypdf', 'requests', 'bs4', 'cv2', 'pil',
    'yaml', 'dotenv', 'langchain', 'openai', 'sqlalchemy', 'pydantic',
  ]);
  return [...mods].filter((m) => commonThirdParty.has(m.toLowerCase()));
};

const collectWorkspacePythonImports = (workspaceDir) => {
  const skippedDirs = new Set(['.git', '.venv', 'venv', 'env', '__pycache__', 'node_modules']);
  const pendingDirs = [{ dir: workspaceDir, depth: 0 }];
  const sources = [];

  while (pendingDirs.length > 0 && sources.length < 250) {
    const current = pendingDirs.pop();
    if (current.depth > 8) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isDirectory() && !skippedDirs.has(entry.name) && !entry.name.startsWith('.')) {
        pendingDirs.push({ dir: fullPath, depth: current.depth + 1 });
      } else if (entry.isFile() && entry.name.endsWith('.py')) {
        try {
          sources.push(fs.readFileSync(fullPath, 'utf8'));
        } catch {}
      }
      if (sources.length >= 250) break;
    }
  }

  return extractTopImportsFromPython(sources.join('\n'));
};

const isLongRunningPythonServer = (source = '', filename = '') =>
  /(?:^|\/)server\.py$/i.test(String(filename || '')) ||
  /\b(?:serve_forever|HTTPServer|ThreadingHTTPServer|TCPServer|SimpleHTTPRequestHandler)\b|\b(?:app|server)\.run\s*\(|\b(?:uvicorn\.run|run_server)\s*\(/i.test(
    String(source || '')
  );

const runDataAnalystRunnerWithAutoInstall = async (runnerFn, runnerArgs, { workspaceDir, venv, maxAutoInstalls = 4 }) => {
  let eff = await getEffectivePython(workspaceDir, venv);
  let pyRes = await runnerFn({ ...runnerArgs, pythonBin: eff.pythonPath });

  const setupStdout = [];
  const setupStderr = [];
  const attempted = new Set();
  for (let i = 0; i < maxAutoInstalls && pyRes.exitCode !== 0; i++) {
    const missingMod = extractMissingPythonModule(pyRes.stderr);
    if (!missingMod || attempted.has(missingMod.toLowerCase())) break;
    attempted.add(missingMod.toLowerCase());

    const inst = await installMissingPythonModule(missingMod, workspaceDir, venv);
    setupStdout.push(`[Auto-Setup] Installing missing package '${inst.packageName}'...`);
    if (inst.stdout) setupStdout.push(inst.stdout.trimEnd());
    if (inst.stderr) setupStderr.push(inst.stderr.trimEnd());
    if (!inst.success) {
      setupStderr.push(`[Auto-Setup] Failed to install '${inst.packageName}'.`);
      break;
    }
    setupStdout.push(`[Auto-Setup] Installed missing package '${inst.packageName}'.`);

    eff = await getEffectivePython(workspaceDir, venv);
    pyRes = await runnerFn({ ...runnerArgs, pythonBin: eff.pythonPath });
  }

  if (setupStdout.length > 0) pyRes.stdout = `${setupStdout.join('\n')}\n${pyRes.stdout || ''}`;
  if (setupStderr.length > 0) pyRes.stderr = `${setupStderr.join('\n')}\n${pyRes.stderr || ''}`;
  return pyRes;
};

const runDataAnalystPythonWithAutoInstall = ({
  filePath,
  content,
  filename,
  cwd,
  workspaceDir,
  venv,
  maxAutoInstalls = 4,
}) =>
  runDataAnalystRunnerWithAutoInstall(
    executeDataAnalystPython,
    { filePath, content, filename, cwd },
    { workspaceDir, venv, maxAutoInstalls }
  );

const isBlockedCommand = (cmd) => {
  const lower = cmd.toLowerCase();
  const blockedPatterns = [
    /\b(printenv|export\s+-p)\b/,
    /\b(rm\s+-rf\s+\/|mkfs|shutdown|reboot|halt|poweroff|dd\s+if=)\b/,
    /\b(cat|type|more|less)\s+.*\.env\b/,
    /\.\.[\/\\]\.\.[\/\\]/,
  ];
  return blockedPatterns.some((re) => re.test(lower));
};

const createImmediateSession = ({ userId, workspaceDir, relCwd, venv, detectedLanguage, stdout = '', stderr = '', exitCode = 0, executionTimeMs = 0, refreshDeps = false, visualReport = null }) => {
  const sessionId = `term_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const reqPath = path.join(workspaceDir, 'requirements.txt');
  const requirementsContent = refreshDeps && fs.existsSync(reqPath) ? fs.readFileSync(reqPath, 'utf8') : undefined;

  const session = {
    id: sessionId,
    userId,
    workspaceDir,
    child: null,
    res: null,
    buffer: [],
    closed: true,
    detectedLanguage,
    startTime: Date.now(),
  };

  if (stdout) emitEvent(session, 'stdout', { text: stdout });
  if (stderr) emitEvent(session, 'stderr', { text: stderr });
  if (visualReport) emitEvent(session, 'report', { report: visualReport });
  emitEvent(session, 'exit', {
    exitCode,
    executionTimeMs,
    cwd: relCwd,
    venv: { exists: venv.exists, name: venv.name },
    refreshDeps,
    requirementsContent,
  });

  SESSIONS.set(sessionId, session);
  setTimeout(() => SESSIONS.delete(sessionId), 15000);
  return {
    sessionId,
    detectedLanguage,
    cwd: relCwd,
    venv: { exists: venv.exists, name: venv.name },
  };
};

export const startInteractiveSession = async ({
  userId,
  taskId = 'default',
  skillSlug = 'python',
  files = [],
  code = '',
  entryFile = 'main.py',
  rawCommand = '',
  requestHost = '',
}) => {
  const workspaceDir = getTaskWorkspaceDir(userId, taskId);
  syncWorkspaceFiles(workspaceDir, files);

  const cwdKey = `${userId}_${taskId}`;
  let relCwd = WORKSPACE_CWDS.get(cwdKey) || '';
  let absCwd = workspaceDir;
  try {
    const resolved = resolveSafeCwd(workspaceDir, relCwd, '');
    absCwd = resolved.absCwd;
    relCwd = resolved.relCwd;
  } catch {
    relCwd = '';
    absCwd = workspaceDir;
    WORKSPACE_CWDS.set(cwdKey, '');
  }

  let venv = detectVenv(workspaceDir);
  const trimmedCmd = String(rawCommand || '').trim();
  const workspaceDbPath = path.join(workspaceDir, '.workspace_db.sqlite');

  // 1. Handle built-in directory navigation & workspace-safe commands
  if (trimmedCmd) {
    if (isBlockedCommand(trimmedCmd)) {
      return createImmediateSession({
        userId,
        workspaceDir,
        relCwd,
        venv,
        detectedLanguage: 'Shell',
        stderr: 'Security Error: Command blocked to protect host environment and secrets.\n',
        exitCode: 1,
      });
    }

    if (/^pwd$/i.test(trimmedCmd)) {
      return createImmediateSession({
        userId,
        workspaceDir,
        relCwd,
        venv,
        detectedLanguage: 'Shell',
        stdout: `/workspace${relCwd ? '/' + relCwd : ''}\n`,
        exitCode: 0,
      });
    }

    const cdMatch = trimmedCmd.match(/^cd(?:\s+(.*))?$/i);
    if (cdMatch) {
      const target = (cdMatch[1] || '').trim().replace(/^["']|["']$/g, '');
      try {
        const next = target === '~' || target === '/' || !target
          ? { absCwd: workspaceDir, relCwd: '' }
          : resolveSafeCwd(workspaceDir, relCwd, target);
        WORKSPACE_CWDS.set(cwdKey, next.relCwd);
        return createImmediateSession({
          userId,
          workspaceDir,
          relCwd: next.relCwd,
          venv,
          detectedLanguage: 'Shell',
          stdout: '',
          exitCode: 0,
        });
      } catch (err) {
        return createImmediateSession({
          userId,
          workspaceDir,
          relCwd,
          venv,
          detectedLanguage: 'Shell',
          stderr: `${err.message}\n`,
          exitCode: 1,
        });
      }
    }
  }

  // Determine whether this is a shell command (pip, git, ls, python -m venv, etc.) or a file run
  let command = '';
  let detectedLanguage = 'Python';
  let isEnvMutation = false;
  let isLongRunningServer = false;
  let streamlitTarget = null;
  let fastapiTarget = null;
  let staticPreviewTarget = null;

  if (trimmedCmd) {
    const lower = trimmedCmd.toLowerCase();
    isEnvMutation = /\b(pip|pip3|venv|virtualenv|requirements\.txt)\b/.test(lower);

    const isInteractiveSql =
      /^(?:SELECT|WITH|PRAGMA|EXPLAIN|SHOW\s+TABLES|DESC(?:RIBE)?|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|DECLARE|BEGIN|\.tables)\b/i.test(
        trimmedCmd
      );

    if (isInteractiveSql) {
      let sqlToRun = trimmedCmd;
      const cleanTrimmed = trimmedCmd.replace(/;\s*$/, '').trim();
      if (/^(?:SHOW\s+TABLES|\.tables)$/i.test(cleanTrimmed)) {
        sqlToRun = "SELECT name AS table_name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY rowid;";
      } else if (/^DESC(?:RIBE)?\s+([A-Za-z_][A-Za-z0-9_]*)$/i.test(cleanTrimmed)) {
        const tbl = cleanTrimmed.replace(/^DESC(?:RIBE)?\s+/i, '').trim();
        sqlToRun = `PRAGMA table_info("${tbl}");`;
      }
      const isPlsqlCtx =
        String(skillSlug || '').toLowerCase().includes('pl') ||
        /^(?:DECLARE|BEGIN)\b/i.test(cleanTrimmed);
      const sqlRes = await executeCodeSnippet({
        language: isPlsqlCtx ? 'plsql' : 'sql',
        code: sqlToRun,
        dbPath: workspaceDbPath,
        resetDb: false,
        autoPreviewTables: false,
      });
      return createImmediateSession({
        userId,
        workspaceDir,
        relCwd,
        venv,
        detectedLanguage: sqlRes.detectedLanguage || (isPlsqlCtx ? 'PL/SQL' : 'SQL'),
        stdout: sqlRes.stdout,
        stderr: sqlRes.stderr,
        exitCode: sqlRes.exitCode ?? 0,
        executionTimeMs: sqlRes.executionTimeMs ?? 0,
      });
    }

    const stCmdMatch = trimmedCmd.match(/^(?:(?:python|python3|py)\s+-m\s+)?streamlit\s+run\s+([^\s]+)(?:\s+.*)?$/i);
    if (stCmdMatch) {
      detectedLanguage = 'Python (Gen AI)';
      streamlitTarget = stCmdMatch[1].replace(/^["']|["']$/g, '');
    } else if (lower.startsWith('pip ') || lower === 'pip' || lower.startsWith('pip3 ') || lower === 'pip3') {
      detectedLanguage = 'Python';
      let pipSub = trimmedCmd.replace(/^pip3?\s*/i, '');
      // Auto-resolve nested requirements.txt (e.g. backend/requirements.txt) if root requirements.txt is absent
      if (/\b-r\s+requirements\.txt\b/i.test(pipSub) && !fs.existsSync(path.join(absCwd, 'requirements.txt'))) {
        const nestedReqs = findWorkspaceRequirementsPaths(workspaceDir);
        if (nestedReqs.length > 0) {
          pipSub = pipSub.replace(/\b-r\s+requirements\.txt\b/i, nestedReqs.map((p) => `-r "${p}"`).join(' '));
        }
      }
      if (venv.exists && venv.pythonPath) {
        command = `"${venv.pythonPath}" -m pip ${pipSub}`;
      } else {
        const sysPy = await getSystemPythonCommand();
        if (!sysPy) {
          return createImmediateSession({
            userId,
            workspaceDir,
            relCwd,
            venv,
            detectedLanguage: 'Python',
            stderr: 'Error: Python interpreter not found on server. Cannot execute pip.\n',
            exitCode: 1,
          });
        }
        command = `${sysPy} -m pip ${pipSub}`;
      }
    } else if (/^(python|python3|py)\s+-m\s+venv\b/i.test(trimmedCmd)) {
      detectedLanguage = 'Python';
      isEnvMutation = true;
      const sysPy = await getSystemPythonCommand();
      if (!sysPy) {
        return createImmediateSession({
          userId,
          workspaceDir,
          relCwd,
          venv,
          detectedLanguage: 'Python',
          stderr: 'Error: Python interpreter not found on server.\n',
          exitCode: 1,
        });
      }
      command = trimmedCmd.replace(/^(python|python3|py)\b/i, sysPy);
    } else if (/^(python|python3|py)\s+/i.test(trimmedCmd)) {
      detectedLanguage = 'Python';
      const rest = trimmedCmd.replace(/^(python|python3|py)\s+/i, '').trim();
      const firstArg = rest.split(/\s+/)[0]?.replace(/^["']|["']$/g, '') || '';
      const candidateAbs = path.resolve(absCwd, firstArg);
      const candidateSource = fs.existsSync(candidateAbs)
        ? (() => { try { return fs.readFileSync(candidateAbs, 'utf8'); } catch { return code; } })()
        : code;
      isLongRunningServer = isLongRunningPythonServer(candidateSource);
      if (firstArg.endsWith('.py') && isStreamlitFileContent(candidateAbs, code)) {
        detectedLanguage = 'Python (Gen AI)';
        streamlitTarget = firstArg;
      } else if (firstArg.endsWith('.py') && (fastapiTarget = detectFastApiTarget(workspaceDir, absCwd, firstArg, code))) {
        detectedLanguage = 'Python (Gen AI)';
      } else if (
        firstArg.endsWith('.py') &&
        !isLongRunningServer &&
        !rest.includes(' -') &&
        fs.existsSync(candidateAbs) &&
        isDataAnalystPythonContext(skillSlug, files, candidateSource)
      ) {
        const pyRes = await runDataAnalystPythonWithAutoInstall({
          filePath: candidateAbs,
          filename: firstArg,
          cwd: absCwd,
          workspaceDir,
          venv,
        });
        return createImmediateSession({
          userId,
          workspaceDir,
          relCwd,
          venv,
          detectedLanguage: pyRes.visualReport?.kind === 'powerbi' ? 'Power BI (Python)' : 'Python (Data Analyst)',
          stdout: pyRes.stdout,
          stderr: pyRes.stderr,
          exitCode: pyRes.exitCode ?? 0,
          executionTimeMs: pyRes.executionTimeMs ?? 0,
          visualReport: pyRes.visualReport || null,
        });
      } else {
        const effPy = await getEffectivePython(workspaceDir, venv);
        command = `"${effPy.pythonPath}" -u ${rest}`;
      }
    } else if (/^(excel|csv|powerbi|pbi|jupyter|notebook|sql)\s+(.+)$/i.test(trimmedCmd)) {
      const m = trimmedCmd.match(/^(excel|csv|powerbi|pbi|jupyter|notebook|sql)\s+(.+)$/i);
      const verb = m[1].toLowerCase();
      const targetArg = m[2].trim().replace(/^["']|["']$/g, '');
      const targetAbs = path.resolve(absCwd, targetArg);
      const pyBin = venv.exists && venv.pythonPath ? venv.pythonPath : await getSystemPythonCommand();
      if (!fs.existsSync(targetAbs)) {
        return createImmediateSession({
          userId,
          workspaceDir,
          relCwd,
          venv,
          detectedLanguage: 'Data Analyst',
          stderr: `File not found in workspace: ${targetArg}\n`,
          exitCode: 1,
        });
      }
      if (verb === 'sql') {
        const sqlContent = fs.readFileSync(targetAbs, 'utf8');
        const isPlsqlCtx =
          targetArg.toLowerCase().endsWith('.pls') ||
          targetArg.toLowerCase().endsWith('.plsql') ||
          String(skillSlug || '').toLowerCase().includes('pl');
        const sqlRes = await executeCodeSnippet({
          language: isPlsqlCtx ? 'plsql' : 'sql',
          code: sqlContent,
          dbPath: workspaceDbPath,
          resetDb: true,
          autoPreviewTables: true,
        });
        return createImmediateSession({
          userId,
          workspaceDir,
          relCwd,
          venv,
          detectedLanguage: sqlRes.detectedLanguage || 'SQL',
          stdout: sqlRes.stdout,
          stderr: sqlRes.stderr,
          exitCode: sqlRes.exitCode ?? 0,
          executionTimeMs: sqlRes.executionTimeMs ?? 0,
        });
      }
      const runnerRes =
        verb === 'excel' || verb === 'csv'
          ? await executeExcelOrCsv({ filePath: targetAbs, filename: targetArg, cwd: absCwd, pythonBin: pyBin })
          : verb === 'jupyter' || verb === 'notebook'
          ? await runDataAnalystRunnerWithAutoInstall(
              executeJupyterNotebook,
              { filePath: targetAbs, filename: targetArg, cwd: absCwd },
              { workspaceDir, venv }
            )
          : await inspectPowerBiFile({ filePath: targetAbs, filename: targetArg, cwd: absCwd, pythonBin: pyBin });
      const langLabel =
        verb === 'csv' ? 'CSV' : verb === 'excel' ? 'Excel' : verb === 'jupyter' || verb === 'notebook' ? 'Jupyter Notebook' : 'Power BI';
      return createImmediateSession({
        userId,
        workspaceDir,
        relCwd,
        venv,
        detectedLanguage: langLabel,
        stdout: runnerRes.stdout,
        stderr: runnerRes.stderr,
        exitCode: runnerRes.exitCode ?? 0,
        executionTimeMs: runnerRes.executionTimeMs ?? 0,
        visualReport: runnerRes.visualReport || null,
      });
    } else if (os.platform() === 'win32' && /^ls(\s+.*)?$/i.test(trimmedCmd)) {
      detectedLanguage = 'Shell';
      command = trimmedCmd.replace(/^ls\b/i, 'dir');
    } else {
      detectedLanguage = 'Shell';
      command = trimmedCmd;
    }
  } else {
    // Direct file run (Run Code button or filename typed)
    const safeEntry = String(entryFile || 'main.py').replace(/\\/g, '/').replace(/^\/+/, '');
    if (safeEntry.includes('..')) {
      throw new Error('Invalid entry file path.');
    }

    if (!Array.isArray(files) || files.length === 0) {
      const fullPath = path.join(workspaceDir, safeEntry);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, code || '', 'utf8');
    }

    const detected = detectLanguageFromFilename(safeEntry, skillSlug);
    const isPlsql = detected === 'plsql' || String(skillSlug || '').toLowerCase().includes('plsql') || String(skillSlug || '').toLowerCase().includes('pl/sql');
    const isGenAi = String(skillSlug || '').toLowerCase().includes('gen');
    detectedLanguage =
      detected === 'excel'
        ? 'Excel'
        : detected === 'csv'
        ? 'CSV'
        : detected === 'ipynb'
        ? 'Jupyter Notebook'
        : detected === 'powerbi'
        ? 'Power BI'
        : detected === 'dax'
        ? 'Power BI (DAX)'
        : detected === 'javascript'
        ? 'JavaScript'
        : detected === 'java'
        ? 'Java'
        : isPlsql
        ? 'PL/SQL'
        : detected === 'sql'
        ? 'SQL'
        : isGenAi
        ? 'Python (Gen AI)'
        : 'Python';

    if (detected === 'excel' || detected === 'csv' || detected === 'ipynb' || detected === 'powerbi' || detected === 'dax') {
      const targetFile = Array.isArray(files)
        ? files.find((f) => (f.filename || f.path || '').replace(/\\/g, '/') === safeEntry)
        : null;
      const pyBin = venv.exists && venv.pythonPath ? venv.pythonPath : await getSystemPythonCommand();
      const entryAbs = path.join(workspaceDir, safeEntry);
      const runnerRes =
        detected === 'excel' || detected === 'csv'
          ? await executeExcelOrCsv({
              filePath: fs.existsSync(entryAbs) ? entryAbs : null,
              content: targetFile?.content ?? code,
              isBinary: targetFile?.isBinary,
              contentBase64: targetFile?.contentBase64,
              filename: safeEntry,
              cwd: workspaceDir,
              pythonBin: pyBin,
            })
          : detected === 'ipynb'
          ? await runDataAnalystRunnerWithAutoInstall(
              executeJupyterNotebook,
              {
                filePath: fs.existsSync(entryAbs) ? entryAbs : null,
                content: targetFile?.content ?? code,
                filename: safeEntry,
                cwd: workspaceDir,
              },
              { workspaceDir, venv }
            )
          : await inspectPowerBiFile({
              filePath: fs.existsSync(entryAbs) ? entryAbs : null,
              content: targetFile?.content ?? code,
              isBinary: targetFile?.isBinary,
              contentBase64: targetFile?.contentBase64,
              filename: safeEntry,
              cwd: workspaceDir,
              pythonBin: pyBin,
            });
      return createImmediateSession({
        userId,
        workspaceDir,
        relCwd,
        venv,
        detectedLanguage,
        stdout: runnerRes.stdout,
        stderr: runnerRes.stderr,
        exitCode: runnerRes.exitCode ?? 0,
        executionTimeMs: runnerRes.executionTimeMs ?? 0,
        visualReport: runnerRes.visualReport || null,
      });
    }

    if (detected === 'sql' || detected === 'plsql') {
      const targetFile = Array.isArray(files)
        ? files.find((f) => (f.filename || f.path || '').replace(/\\/g, '/') === safeEntry)
        : null;
      const sqlRes = await executeCodeSnippet({
        language: isPlsql ? 'plsql' : 'sql',
        code: targetFile?.content ?? code,
        dbPath: workspaceDbPath,
        resetDb: true,
        autoPreviewTables: true,
      });
      return createImmediateSession({
        userId,
        workspaceDir,
        relCwd,
        venv,
        detectedLanguage: sqlRes.detectedLanguage || (isPlsql ? 'PL/SQL' : 'SQL'),
        stdout: sqlRes.stdout,
        stderr: sqlRes.stderr,
        exitCode: sqlRes.exitCode ?? 0,
        executionTimeMs: sqlRes.executionTimeMs ?? 0,
      });
    }

    if (detected === 'javascript' || detected === 'typescript') {
      const targetFile = Array.isArray(files)
        ? files.find((f) => (f.filename || f.path || '').replace(/\\/g, '/') === safeEntry)
        : null;
      const entryAbs = path.join(workspaceDir, safeEntry);
      const jsContent =
        targetFile?.content ||
        (fs.existsSync(entryAbs) ? (() => { try { return fs.readFileSync(entryAbs, 'utf8'); } catch { return ''; } })() : '') ||
        code ||
        '';
      const isBrowserDomApp =
        /\b(?:document|window|localStorage|sessionStorage)\s*\./.test(jsContent) &&
        !/@playwright\/test|cypress|jest|vitest|mocha|express|http\.createServer/i.test(jsContent) &&
        !/\.(?:spec|test|cy)\./i.test(safeEntry);
      const entryDir = path.dirname(entryAbs);
      const htmlDir = fs.existsSync(path.join(entryDir, 'index.html'))
        ? entryDir
        : fs.existsSync(path.join(workspaceDir, 'index.html'))
        ? workspaceDir
        : null;
      if (isBrowserDomApp && htmlDir) {
        staticPreviewTarget = { dir: htmlDir, entry: safeEntry };
      } else {
        command = buildJsExecutionCommand(workspaceDir, safeEntry, jsContent);
      }
    } else if (detected === 'java') {
      const plan = buildJavaProjectRunPlan(workspaceDir, safeEntry, files);
      const hasJava = await isCommandAvailable('javac');
      if (!hasJava) {
        const javaRes = await executeCodeSnippet({ language: 'java', code: plan.mainContent || '' });
        return createImmediateSession({
          userId,
          workspaceDir,
          relCwd,
          venv,
          detectedLanguage: 'Java',
          stdout: javaRes.stdout,
          stderr: javaRes.stderr,
          exitCode: javaRes.exitCode ?? 0,
        });
      }
      if (plan.hasPom && (await isCommandAvailable('mvn'))) {
        command = plan.isTestTarget
          ? `mvn -q test -Dtest="${plan.simpleClass}"`
          : `mvn -q compile exec:java -Dexec.mainClass="${plan.fqcn}"`;
      } else {
        command = `${plan.compileCmd} && ${plan.runCmd}`;
      }
    } else {
      const entryAbs = path.join(workspaceDir, safeEntry);
      const targetFile = Array.isArray(files)
        ? files.find((f) => (f.filename || f.path || '').replace(/\\/g, '/') === safeEntry)
        : null;
      const pySource =
        targetFile?.content ||
        (fs.existsSync(entryAbs) ? (() => { try { return fs.readFileSync(entryAbs, 'utf8'); } catch { return ''; } })() : '') ||
        code ||
        '';
      isLongRunningServer = isLongRunningPythonServer(pySource, safeEntry);
      if (isStreamlitFileContent(entryAbs, pySource)) {
        detectedLanguage = 'Python (Gen AI)';
        streamlitTarget = safeEntry;
      } else if ((fastapiTarget = detectFastApiTarget(workspaceDir, absCwd, safeEntry, pySource))) {
        detectedLanguage = 'Python (Gen AI)';
      } else if (
        safeEntry.toLowerCase().endsWith('.py') &&
        !isLongRunningServer &&
        isDataAnalystPythonContext(skillSlug, files, pySource)
      ) {
        const pyRes = await runDataAnalystPythonWithAutoInstall({
          filePath: fs.existsSync(entryAbs) ? entryAbs : null,
          content: pySource,
          filename: safeEntry,
          cwd: workspaceDir,
          workspaceDir,
          venv,
        });
        return createImmediateSession({
          userId,
          workspaceDir,
          relCwd,
          venv,
          detectedLanguage: pyRes.visualReport?.kind === 'powerbi' ? 'Power BI (Python)' : 'Python (Data Analyst)',
          stdout: pyRes.stdout,
          stderr: pyRes.stderr,
          exitCode: pyRes.exitCode ?? 0,
          executionTimeMs: pyRes.executionTimeMs ?? 0,
          visualReport: pyRes.visualReport || null,
        });
      } else {
        const effPy = await getEffectivePython(workspaceDir, venv);
        const isPytestFile =
          /(?:^|\/)test_[^/]+\.py$|_test\.py$/i.test(safeEntry) ||
          /\b(?:import\s+pytest|from\s+pytest\b)/i.test(pySource) ||
          (/\bunittest\.TestCase\b/.test(pySource) && !/\bunittest\.main\s*\(/.test(pySource));
        command = isPytestFile
          ? `"${effPy.pythonPath}" -m pytest -v "${safeEntry}"`
          : `"${effPy.pythonPath}" -u "${safeEntry}"`;
      }
    }
  }

  // Launch Streamlit, FastAPI, or Static Browser Web App as a real proxied web server
  if (streamlitTarget || fastapiTarget || staticPreviewTarget) {
    stopTaskPreviewServer(userId, taskId);
    const previewKey = buildWorkspacePreviewKey(userId, taskId);
    const previewPort = await getAvailablePort(42000, 48999);
    const isFastApi = Boolean(fastapiTarget && !streamlitTarget);
    const isStaticWeb = Boolean(staticPreviewTarget && !streamlitTarget && !fastapiTarget);

    let serverCmd = '';
    let serverCwd = absCwd;
    let safeEnv = buildSafeEnv(workspaceDir, venv);
    const setupLogs = [];

    if (isStaticWeb) {
      serverCwd = staticPreviewTarget.dir;
      const staticServerScript = [
        "const http=require('http'),fs=require('fs'),path=require('path');",
        'const root=process.cwd();',
        "const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.csv':'text/csv','.md':'text/markdown','.svg':'image/svg+xml','.png':'image/png'};",
        "http.createServer((req,res)=>{const u=decodeURIComponent((req.url||'/').split('?')[0]);let fp=path.join(root,u==='/'?'index.html':u);if(!fp.startsWith(root)){res.writeHead(403);return res.end();}if(fs.existsSync(fp)&&fs.statSync(fp).isDirectory())fp=path.join(fp,'index.html');if(!fs.existsSync(fp)){res.writeHead(404);return res.end('Not found');}const ext=path.extname(fp).toLowerCase();res.writeHead(200,{'Content-Type':mime[ext]||'application/octet-stream'});fs.createReadStream(fp).pipe(res);}).listen(Number(process.env.CH_PORT),'127.0.0.1');",
      ].join('');
      safeEnv = { ...safeEnv, CH_PORT: String(previewPort) };
      serverCmd = `node -e "${staticServerScript}"`;
    } else {
      let effPy = await getEffectivePython(workspaceDir, venv);
      const entrySourceForImports = (() => {
        try {
          const t = isFastApi ? path.resolve(workspaceDir, fastapiTarget.relPath) : path.resolve(workspaceDir, streamlitTarget);
          return fs.existsSync(t) ? fs.readFileSync(t, 'utf8') : String(code || '');
        } catch {
          return String(code || '');
        }
      })();
      const baseServerPkgs = isFastApi ? ['fastapi', 'uvicorn'] : ['streamlit'];
      const importedPkgs = [...new Set([
        ...extractTopImportsFromPython(entrySourceForImports),
        ...collectWorkspacePythonImports(workspaceDir),
      ])];
      const requiredServerPkgs = [...new Set([...baseServerPkgs, ...importedPkgs])];
      for (const pkg of requiredServerPkgs) {
        const importMod = pkg.toLowerCase() === 'scikit-learn' ? 'sklearn' : pkg.toLowerCase() === 'pillow' ? 'PIL' : pkg.toLowerCase() === 'beautifulsoup4' ? 'bs4' : pkg;
        const hasPkg = await new Promise((resolve) => {
          const chk = spawn(effPy.pythonPath, ['-c', `import ${importMod}`], {
            cwd: workspaceDir,
            env: buildSafeEnv(workspaceDir, effPy.venv),
            shell: false,
            windowsHide: true,
          });
          chk.on('close', (c) => resolve(c === 0));
          chk.on('error', () => resolve(false));
        });
        if (!hasPkg) {
          setupLogs.push(`[Auto-Setup] Installing missing Python package '${pkg}'...\n`);
          const installRes = await installMissingPythonModule(pkg, workspaceDir, venv);
          if (installRes.stdout) setupLogs.push(installRes.stdout);
          if (installRes.stderr) setupLogs.push(installRes.stderr);
          if (!installRes.success) {
            setupLogs.push(`[Auto-Setup] Could not install '${pkg}'.\n`);
          }
          effPy = await getEffectivePython(workspaceDir, venv);
        }
      }

      const pyBin = `"${effPy.pythonPath}"`;
      safeEnv = buildSafeEnv(workspaceDir, effPy.venv);
      if (isFastApi) {
        serverCwd = fastapiTarget.runCwd || absCwd;
        serverCmd = `${pyBin} -m uvicorn ${fastapiTarget.moduleSpec} --host 127.0.0.1 --port ${previewPort} --root-path "/api/preview/${previewKey}"`;
      } else {
        const stTargetAbs = fs.existsSync(path.resolve(absCwd, streamlitTarget))
          ? path.resolve(absCwd, streamlitTarget)
          : path.resolve(workspaceDir, streamlitTarget);
        serverCmd = `${pyBin} -m streamlit run "${stTargetAbs}" --server.port ${previewPort} --server.address 127.0.0.1 --server.headless true --server.enableCORS false --server.enableXsrfProtection false --server.baseUrlPath "/api/preview/${previewKey}" --browser.gatherUsageStats false --logger.level error`;
      }
    }

    const sessionId = `term_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const child = spawn(serverCmd, [], {
      cwd: serverCwd,
      env: safeEnv,
      shell: true,
      windowsHide: true,
    });

    const session = {
      id: sessionId,
      userId,
      workspaceDir,
      relCwd,
      child,
      res: null,
      buffer: [],
      closed: false,
      detachedServer: false,
      outputLen: 0,
      detectedLanguage: isStaticWeb ? 'JavaScript' : 'Python (Gen AI)',
      isEnvMutation: false,
      startTime: Date.now(),
      timer: null,
    };

    if (setupLogs.length > 0) {
      emitEvent(session, 'stdout', { text: setupLogs.join('\n') });
    }
    emitEvent(session, 'stdout', {
      text: isStaticWeb
        ? `Starting live Web App preview server for ${staticPreviewTarget.entry}...\n`
        : isFastApi
        ? `Starting FastAPI Uvicorn server (${fastapiTarget.moduleSpec})...\n`
        : `Starting Streamlit Gen AI server for ${streamlitTarget}...\n`,
    });

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      session.outputLen += text.length;
      if (session.outputLen <= MAX_OUTPUT_CHARS && !session.closed) {
        emitEvent(session, 'stdout', { text });
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      session.outputLen += text.length;
      if (session.outputLen <= MAX_OUTPUT_CHARS && !session.closed) {
        emitEvent(session, 'stderr', { text });
      }
    });

    child.on('close', (code) => {
      activeExecutionsMap.delete(previewKey);
      if (session.closed) return;
      session.closed = true;
      emitEvent(session, 'exit', {
        exitCode: code ?? 1,
        executionTimeMs: Date.now() - session.startTime,
        cwd: relCwd,
        venv: { exists: venv.exists, name: venv.name },
      });
      if (session.res && !session.res.writableEnded) session.res.end();
      setTimeout(() => SESSIONS.delete(sessionId), 5000);
    });

    child.on('error', (err) => {
      activeExecutionsMap.delete(previewKey);
      if (session.closed) return;
      session.closed = true;
      emitEvent(session, 'stderr', {
        text: `\nFailed to launch ${isFastApi ? 'FastAPI' : 'Streamlit'} server: ${err.message}\n`,
      });
      emitEvent(session, 'exit', {
        exitCode: 1,
        executionTimeMs: Date.now() - session.startTime,
        cwd: relCwd,
        venv: { exists: venv.exists, name: venv.name },
      });
      if (session.res && !session.res.writableEnded) session.res.end();
      setTimeout(() => SESSIONS.delete(sessionId), 5000);
    });

    SESSIONS.set(sessionId, session);

    // Wait in background for HTTP server to accept connections, then emit preview URL & detach cleanly
    (async () => {
      const ready = await waitForPort(previewPort, 18000);
      if (session.closed) return;

      if (ready) {
        const basePreviewUrl = getCanonicalWorkspacePreviewUrl(previewKey, requestHost);
        const previewUrl = isFastApi ? `${basePreviewUrl}docs` : basePreviewUrl;
        const expiryTimer = setTimeout(() => {
          stopTaskPreviewServer(userId, taskId);
        }, MAX_PREVIEW_SERVER_MS);

        activeExecutionsMap.set(previewKey, {
          port: previewPort,
          child,
          userId,
          taskId,
          preservePrefix: !isFastApi && !isStaticWeb,
          startedAt: Date.now(),
          expiryTimer,
        });

        session.detachedServer = true;
        session.closed = true;
        emitEvent(session, 'stdout', {
          text: isStaticWeb
            ? `\n✓ Web App server online on port ${previewPort}\n✓ Live App Preview Ready: ${previewUrl}\n`
            : isFastApi
            ? `\n✓ FastAPI Uvicorn server online on port ${previewPort}\n✓ Live API Docs Ready: ${previewUrl}\n`
            : `\n✓ Streamlit server online on port ${previewPort}\n✓ Live Gen AI App Ready: ${previewUrl}\n`,
        });
        emitEvent(session, 'preview', { previewUrl, previewKey });
        emitEvent(session, 'exit', {
          exitCode: 0,
          executionTimeMs: Date.now() - session.startTime,
          cwd: relCwd,
          venv: { exists: venv.exists, name: venv.name },
          previewUrl,
          previewKey,
        });
        if (session.res && !session.res.writableEnded) session.res.end();
        setTimeout(() => SESSIONS.delete(sessionId), 5000);
      } else {
        emitEvent(session, 'stderr', {
          text: isFastApi
            ? `\n[Timeout]: FastAPI server did not become ready within 18s. Ensure 'fastapi' and 'uvicorn' are installed in your active venv.\n`
            : `\n[Timeout]: Streamlit server did not become ready within 18s. Ensure 'streamlit' is installed in your active venv.\n`,
        });
        session.closed = true;
        emitEvent(session, 'exit', {
          exitCode: 1,
          executionTimeMs: Date.now() - session.startTime,
          cwd: relCwd,
          venv: { exists: venv.exists, name: venv.name },
        });
        if (session.res && !session.res.writableEnded) session.res.end();
        cleanupSession(sessionId);
      }
    })();

    return {
      sessionId,
      detectedLanguage: 'Python (Gen AI)',
      cwd: relCwd,
      venv: { exists: venv.exists, name: venv.name },
    };
  }

  const safeEnv = buildSafeEnv(workspaceDir, venv);
  const sessionId = `term_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

  // Clean up any lingering unfinished non-server session for the same user+task before launching
  for (const [oldId, oldSess] of SESSIONS.entries()) {
    if (oldSess.userId === userId && oldSess.workspaceDir === workspaceDir && !oldSess.closed && !oldSess.detachedServer) {
      cleanupSession(oldId);
    }
  }

  const releaseSlot = await acquireExecutionSlot();
  let child;
  try {
    child = spawn(command, [], {
      cwd: absCwd,
      env: safeEnv,
      shell: true,
      windowsHide: true,
    });
  } catch (err) {
    releaseSlot();
    throw err;
  }

  const session = {
    id: sessionId,
    userId,
    workspaceDir,
    relCwd,
    child,
    releaseSlot,
    res: null,
    buffer: [],
    closed: false,
    outputLen: 0,
    detectedLanguage,
    isEnvMutation,
    startTime: Date.now(),
    timer: null,
  };

  session.timer = setTimeout(() => {
    if (!session.closed) {
      emitEvent(session, 'stderr', { text: '\n[Timeout Error]: Process exceeded 3 minutes limit. Terminated.\n' });
      emitEvent(session, 'exit', {
        exitCode: 124,
        executionTimeMs: Date.now() - session.startTime,
        cwd: relCwd,
        venv: { exists: venv.exists, name: venv.name },
        refreshDeps: isEnvMutation,
      });
      session.closed = true;
      if (session.res && !session.res.writableEnded) session.res.end();
      cleanupSession(sessionId);
    }
  }, isLongRunningServer ? MAX_PREVIEW_SERVER_MS : MAX_SESSION_MS);

const buildRelaxedPipCommand = (cmd, workspaceDir) => {
  const tmpFiles = [];
  if (!/\bpip3?\s+install\b/i.test(cmd)) return null;

  let relaxed = cmd;
  // Relax `-r "<file>"` requirements files by stripping strict `==version` pins
  const reqMatches = [...cmd.matchAll(/-r\s+(?:"([^"]+)"|'([^']+)'|([^\s]+))/gi)];
  if (reqMatches.length > 0) {
    for (const m of reqMatches) {
      const origPath = m[1] || m[2] || m[3];
      const absReq = path.isAbsolute(origPath) ? origPath : path.resolve(workspaceDir, origPath);
      if (fs.existsSync(absReq)) {
        const content = fs.readFileSync(absReq, 'utf8');
        const cleaned = content.replace(/([A-Za-z0-9._-]+(?:\[[^\]]+\])?)\s*===?\s*[^\s;#]+/g, '$1');
        if (cleaned !== content) {
          const tmpReq = path.join(os.tmpdir(), `ch_relaxed_req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.txt`);
          fs.writeFileSync(tmpReq, cleaned, 'utf8');
          tmpFiles.push(tmpReq);
          relaxed = relaxed.replace(m[0], `-r "${tmpReq}"`);
        }
      }
    }
  }

  // Also strip inline `pkg==version` pins
  const inlineRelaxed = relaxed.replace(/([A-Za-z0-9._-]+(?:\[[^\]]+\])?)\s*===?\s*[A-Za-z0-9.*_+-]+/g, '$1');
  if (inlineRelaxed === cmd && tmpFiles.length === 0) return null;

  return { relaxedCmd: inlineRelaxed, tmpFiles };
};

const attachStandardChildStreams = (
  child,
  session,
  { command, workspaceDir, relCwd, venv, isEnvMutation, allowPipFallback = true, autoInstallBudget = 3, attemptedModules = new Set() }
) => {
  let stderrTail = '';
  let stdoutTail = '';

  const finishSession = (exitCode) => {
    session.releaseSlot?.();
    session.releaseSlot = null;
    if (session.closed) return;
    session.closed = true;
    const latestVenv = detectVenv(workspaceDir);
    if (isEnvMutation) {
      invalidatePackageCache(latestVenv.exists ? latestVenv.venvDir : null);
      if (!allowPipFallback && (exitCode ?? 0) === 0) {
        emitEvent(session, 'stdout', {
          text: '\n✓ Auto-Fallback succeeded: installed latest compatible package version(s). Click Run to start your project.\n',
        });
      }
    }
    const reqPath = path.join(workspaceDir, 'requirements.txt');
    const requirementsContent = isEnvMutation && fs.existsSync(reqPath) ? fs.readFileSync(reqPath, 'utf8') : undefined;

    emitEvent(session, 'exit', {
      exitCode: exitCode ?? 0,
      executionTimeMs: Date.now() - session.startTime,
      cwd: relCwd,
      venv: { exists: latestVenv.exists, name: latestVenv.name },
      refreshDeps: isEnvMutation,
      requirementsContent,
    });
    if (session.res && !session.res.writableEnded) {
      session.res.end();
    }
    setTimeout(() => SESSIONS.delete(session.id), 5000);
  };

  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    stdoutTail = (stdoutTail + text).slice(-16000);
    session.outputLen += text.length;
    if (session.outputLen <= MAX_OUTPUT_CHARS) {
      emitEvent(session, 'stdout', { text });
    }
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderrTail = (stderrTail + text).slice(-16000);
    session.outputLen += text.length;
    if (session.outputLen <= MAX_OUTPUT_CHARS) {
      emitEvent(session, 'stderr', { text });
    }
  });

  child.on('close', async (code) => {
    const spawnCwd = relCwd ? path.join(workspaceDir, relCwd) : workspaceDir;
    if (
      allowPipFallback &&
      !session.closed &&
      code !== 0 &&
      isEnvMutation &&
      /No matching distribution found|Could not find a version that satisfies/i.test(stderrTail)
    ) {
      const relaxed = buildRelaxedPipCommand(command, workspaceDir);
      if (relaxed) {
        emitEvent(session, 'stdout', {
          text: '\n[Auto-Fallback]: Pinned package version not available for this Python — installing latest compatible version(s)...\n',
        });
        const retryChild = spawn(relaxed.relaxedCmd, [], {
          cwd: spawnCwd,
          env: buildSafeEnv(workspaceDir, venv),
          shell: true,
          windowsHide: true,
        });
        session.child = retryChild;
        retryChild.on('close', () => {
          for (const f of relaxed.tmpFiles) {
            try { fs.unlinkSync(f); } catch {}
          }
        });
        attachStandardChildStreams(retryChild, session, {
          command: relaxed.relaxedCmd,
          workspaceDir,
          relCwd,
          venv,
          isEnvMutation,
          allowPipFallback: false,
          autoInstallBudget: 0,
        });
        return;
      }
    }

    if (!session.closed && code !== 0 && (!isEnvMutation || /Could not open requirements file/i.test(stderrTail)) && autoInstallBudget > 0) {
      const heal = await attemptAutoHeal({
        command,
        stderrText: stderrTail,
        stdoutText: stdoutTail,
        workspaceDir,
        spawnCwd,
        venv,
        attemptedFixes: attemptedModules,
      });
      if (heal.installLogs?.stdout) emitEvent(session, 'stdout', { text: heal.installLogs.stdout });
      if (heal.installLogs?.stderr) emitEvent(session, 'stderr', { text: heal.installLogs.stderr });
      if (heal.fixed && !session.closed) {
        emitEvent(session, 'stdout', { text: heal.message });
        const nextVenv = heal.nextVenv || venv;
        const nextCwd = heal.rerunCwd || spawnCwd;
        const nextRelCwd = path.relative(workspaceDir, nextCwd) || '';
        const retryChild = spawn(heal.rerunCmd, [], {
          cwd: nextCwd,
          env: buildSafeEnv(workspaceDir, nextVenv),
          shell: true,
          windowsHide: true,
        });
        session.child = retryChild;
        attachStandardChildStreams(retryChild, session, {
          command: heal.rerunCmd,
          workspaceDir,
          relCwd: nextRelCwd,
          venv: nextVenv,
          isEnvMutation: false,
          allowPipFallback: false,
          autoInstallBudget: autoInstallBudget - 1,
          attemptedModules,
        });
        return;
      }
      if (heal.diagnostic) {
        emitEvent(session, 'stderr', { text: heal.diagnostic });
      }
    }
    finishSession(code);
  });

  child.on('error', (err) => {
    emitEvent(session, 'stderr', { text: `\nProcess error: ${err.message}\n` });
    finishSession(1);
  });
};

  attachStandardChildStreams(child, session, { command, workspaceDir, relCwd, venv, isEnvMutation });

  SESSIONS.set(sessionId, session);
  return {
    sessionId,
    detectedLanguage,
    cwd: relCwd,
    venv: { exists: venv.exists, name: venv.name },
  };
};

export const attachTerminalStream = (sessionId, userId, res) => {
  const session = SESSIONS.get(sessionId);
  if (!session || session.userId !== userId) {
    return false;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  session.res = res;

  // Keep SSE stream alive through Nginx/reverse proxies during long runs or stdin waits
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
      }
    } else {
      clearInterval(heartbeat);
    }
  }, 15000);
  heartbeat.unref?.();

  while (session.buffer.length > 0) {
    res.write(session.buffer.shift());
  }

  if (session.closed) {
    clearInterval(heartbeat);
    res.end();
    return true;
  }

  res.on('close', () => {
    clearInterval(heartbeat);
    if (!session.closed && !session.detachedServer) {
      cleanupSession(sessionId);
    }
  });

  return true;
};

export const sendTerminalInput = (sessionId, userId, input) => {
  const session = SESSIONS.get(sessionId);
  if (!session || session.userId !== userId || session.closed || !session.child?.stdin) {
    return false;
  }
  try {
    session.child.stdin.write(`${input ?? ''}\n`);
    return true;
  } catch {
    return false;
  }
};

export const stopInteractiveSession = (sessionId, userId) => {
  const session = SESSIONS.get(sessionId);
  if (!session || session.userId !== userId) {
    return false;
  }
  if (!session.closed) {
    emitEvent(session, 'stderr', { text: '\n^C (Process terminated by user)\n' });
    emitEvent(session, 'exit', {
      exitCode: 130,
      executionTimeMs: Date.now() - session.startTime,
      cwd: session.relCwd || '',
    });
    session.closed = true;
    if (session.res && !session.res.writableEnded) session.res.end();
  }
  cleanupSession(sessionId);
  return true;
};
