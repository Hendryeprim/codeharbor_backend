import { ensureSharedVenv, buildSafeEnv, invalidatePackageCache } from '../services/pythonEnvService.js';
import { spawn } from 'child_process';
import path from 'path';

const SHARED_PACKAGES = [
  'pandas',
  'numpy',
  'matplotlib',
  'seaborn',
  'scipy',
  'scikit-learn',
  'openpyxl',
  'xlsxwriter',
  'plotly',
  'streamlit',
  'fastapi',
  'uvicorn',
  'pypdf',
  'python-dotenv',
  'requests',
  'beautifulsoup4',
  'PyYAML',
  'sqlalchemy',
  'pydantic',
  'pytest',
  'pytest-playwright',
  'selenium',
];

async function main() {
  console.log('[Setup] Ensuring shared Python runtime...');
  const venv = await ensureSharedVenv();
  console.log(`[Setup] Shared venv ready at: ${venv.venvDir}`);
  console.log(`[Setup] Installing ${SHARED_PACKAGES.length} Data Analyst & Gen AI packages...`);

  const env = buildSafeEnv(path.dirname(venv.venvDir), venv);
  await new Promise((resolve, reject) => {
    const child = spawn(venv.pythonPath, ['-m', 'pip', 'install', '--upgrade', ...SHARED_PACKAGES], {
      cwd: path.dirname(venv.venvDir),
      env,
      stdio: 'inherit',
      shell: false,
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`pip install exited with code ${code}`));
    });
    child.on('error', reject);
  });

  invalidatePackageCache(venv.venvDir);
  console.log('✓ All shared Data Analyst & Gen AI Python packages installed cleanly!');
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Setup failed:', err.message);
    process.exit(1);
  });
