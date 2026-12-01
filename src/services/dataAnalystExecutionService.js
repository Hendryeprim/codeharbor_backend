import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { getSystemPythonCommand, buildSafeEnv } from './pythonEnvService.js';

const EXCEL_EXTENSIONS = new Set(['.xlsx', '.xlsm', '.xls', '.xlsb', '.csv']);
const POWERBI_EXTENSIONS = new Set(['.pbix', '.pbit', '.dax', '.pq']);

export const isExcelOrCsvFile = (filename = '') =>
  EXCEL_EXTENSIONS.has(path.extname(String(filename).toLowerCase()));

export const isNotebookFile = (filename = '') =>
  path.extname(String(filename).toLowerCase()) === '.ipynb';

export const isPowerBiFile = (filename = '') =>
  POWERBI_EXTENSIONS.has(path.extname(String(filename).toLowerCase()));

const runPythonInline = ({ pythonBin, cwd, script, args = [], timeoutMs = 15000 }) => {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const resolvedPython = pythonBin || getSystemPythonCommand();
    const safeCwd = cwd && fs.existsSync(cwd) ? cwd : os.tmpdir();
    const env = buildSafeEnv(safeCwd);

    const child = spawn(resolvedPython, ['-u', '-c', script, ...args], {
      cwd: safeCwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let finished = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      if (!finished) {
        timedOut = true;
        try {
          child.kill('SIGTERM');
          setTimeout(() => {
            if (!finished) {
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }
          }, 800);
        } catch { /* ignore */ }
      }
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      resolve({
        exitCode: 1,
        stdout,
        stderr: stderr || err.message,
        timedOut: false,
        executionTimeMs: Date.now() - startTime,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      resolve({
        exitCode: typeof code === 'number' ? code : 1,
        stdout,
        stderr: timedOut ? `${stderr}\nExecution timed out after ${timeoutMs}ms`.trim() : stderr,
        timedOut,
        executionTimeMs: Date.now() - startTime,
      });
    });
    try { child.stdin.end(); } catch { /* ignore */ }
  });
};

const materializeTempFileIfNeeded = ({ filePath, content, isBinary, contentBase64, filename, fallbackExt }) => {
  if (filePath && fs.existsSync(filePath)) {
    return { targetPath: filePath, cleanup: () => {} };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch_da_'));
  const safeName = path.basename(filename || `data${fallbackExt || '.txt'}`);
  const targetPath = path.join(tmpDir, safeName);
  if (isBinary && typeof contentBase64 === 'string') {
    fs.writeFileSync(targetPath, Buffer.from(contentBase64, 'base64'));
  } else {
    fs.writeFileSync(targetPath, typeof content === 'string' ? content : '', 'utf8');
  }
  return {
    targetPath,
    cleanup: () => {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
};

const EXCEL_CSV_PYTHON_SCRIPT = `
import csv, json, math, os, re, statistics, sys, zipfile
import xml.etree.ElementTree as ET

target = sys.argv[1]
ext = os.path.splitext(target)[1].lower()
name = os.path.basename(target)

def format_cell(v):
    if v is None:
        return ''
    s = str(v).replace('\\r', ' ').replace('\\n', ' ')
    return s if len(s) <= 28 else s[:25] + '...'

def print_table(headers, rows, max_rows=15):
    if not headers and not rows:
        print('  (empty sheet)')
        return
    cols = len(headers) if headers else (max((len(r) for r in rows), default=0))
    norm_headers = [format_cell(headers[i] if i < len(headers) else f'Col{i+1}') for i in range(cols)]
    preview = rows[:max_rows]
    widths = [max(len(norm_headers[i]), 3) for i in range(cols)]
    for r in preview:
        for i in range(cols):
            val = format_cell(r[i] if i < len(r) else '')
            if len(val) > widths[i]:
                widths[i] = len(val)
    sep = '+-' + '-+-'.join('-' * w for w in widths) + '-+'
    print(sep)
    print('| ' + ' | '.join(norm_headers[i].ljust(widths[i]) for i in range(cols)) + ' |')
    print(sep)
    for r in preview:
        print('| ' + ' | '.join(format_cell(r[i] if i < len(r) else '').ljust(widths[i]) for i in range(cols)) + ' |')
    print(sep)
    if len(rows) > max_rows:
        print(f'  ... ({len(rows) - max_rows} more rows)')

def summarize_columns(headers, rows):
    if not headers or not rows:
        return
    print('Column Summary:')
    for idx, h in enumerate(headers):
        vals = [r[idx] if idx < len(r) else '' for r in rows]
        non_empty = [v for v in vals if v is not None and str(v).strip() != '']
        nulls = len(vals) - len(non_empty)
        nums = []
        for v in non_empty:
            try:
                s = str(v).replace(',', '').strip()
                if s and not isinstance(v, bool):
                    nums.append(float(s))
            except Exception:
                pass
        if nums and len(nums) >= max(1, int(len(non_empty) * 0.6)):
            avg = sum(nums) / len(nums)
            print(f'  - {h}: numeric | non-null={len(non_empty)}, null={nulls}, min={min(nums):g}, max={max(nums):g}, avg={avg:.2f}')
        else:
            uniq = len(set(str(v) for v in non_empty))
            print(f'  - {h}: text/mixed | non-null={len(non_empty)}, null={nulls}, unique={uniq}')

if ext == '.csv':
    with open(target, 'r', encoding='utf-8-sig', errors='replace', newline='') as f:
        sample = f.read(4096)
        f.seek(0)
        try:
            dialect = csv.Sniffer().sniff(sample, delimiters=',;\\t|')
        except Exception:
            dialect = csv.excel
        reader = list(csv.reader(f, dialect))
    headers = reader[0] if reader else []
    data_rows = reader[1:] if len(reader) > 1 else []
    print(f'=== CSV Dataset Report: {name} ===')
    print(f'Rows: {len(data_rows)} | Columns: {len(headers)}')
    if headers:
        print('Headers: ' + ', '.join(str(h) for h in headers))
    print('')
    print_table(headers, data_rows, 15)
    print('')
    summarize_columns(headers, data_rows)
    sys.exit(0)

# Try openpyxl first for full support (.xlsx/.xlsm), fallback to built-in zipfile OOXML parser
used_openpyxl = False
if ext in ('.xlsx', '.xlsm'):
    try:
        import openpyxl
        wb_val = openpyxl.load_workbook(target, data_only=True, read_only=True)
        wb_frm = openpyxl.load_workbook(target, data_only=False, read_only=True)
        print(f'=== Excel Workbook Report: {name} ===')
        print(f'Sheets ({len(wb_val.sheetnames)}): {", ".join(wb_val.sheetnames)}')
        for sname in wb_val.sheetnames[:8]:
            ws = wb_val[sname]
            ws_f = wb_frm[sname]
            rows = []
            formulas = []
            for r_idx, row in enumerate(ws.iter_rows(values_only=True)):
                if any(c is not None and str(c).strip() != '' for c in row):
                    rows.append(list(row))
                if len(rows) >= 5000:
                    break
            for r_idx, row in enumerate(ws_f.iter_rows(values_only=True)):
                if r_idx > 200:
                    break
                for c_idx, val in enumerate(row):
                    if isinstance(val, str) and val.startswith('=') and len(formulas) < 10:
                        formulas.append((r_idx + 1, c_idx + 1, val))
            print(f'\\n--- Sheet: {sname} ({len(rows)} non-empty rows) ---')
            headers = rows[0] if rows else []
            data_rows = rows[1:] if len(rows) > 1 else []
            print_table(headers, data_rows, 15)
            if formulas:
                print('Formulas detected (sample):')
                for r_i, c_i, f_txt in formulas:
                    print(f'  R{r_i}C{c_i}: {f_txt}')
            print('')
            summarize_columns(headers, data_rows)
        used_openpyxl = True
    except ImportError:
        used_openpyxl = False

if not used_openpyxl and ext in ('.xlsx', '.xlsm'):
    def col_to_idx(ref):
        m = re.match(r'^([A-Za-z]+)', ref or '')
        if not m:
            return None
        idx = 0
        for ch in m.group(1).upper():
            idx = idx * 26 + (ord(ch) - 64)
        return idx - 1

    with zipfile.ZipFile(target, 'r') as zf:
        names = set(zf.namelist())
        shared = []
        if 'xl/sharedStrings.xml' in names:
            root = ET.fromstring(zf.read('xl/sharedStrings.xml'))
            for si in root.iter():
                if si.tag.endswith('}si') or si.tag == 'si':
                    txt = ''.join((t.text or '') for t in si.iter() if t.tag.endswith('}t') or t.tag == 't')
                    shared.append(txt)
        sheets_meta = []
        if 'xl/workbook.xml' in names:
            wb_root = ET.fromstring(zf.read('xl/workbook.xml'))
            rels = {}
            if 'xl/_rels/workbook.xml.rels' in names:
                rel_root = ET.fromstring(zf.read('xl/_rels/workbook.xml.rels'))
                for rel in rel_root:
                    rid = rel.attrib.get('Id')
                    tgt = rel.attrib.get('Target', '').lstrip('/')
                    if not tgt.startswith('xl/'):
                        tgt = 'xl/' + tgt
                    rels[rid] = tgt
            for sh in wb_root.iter():
                if sh.tag.endswith('}sheet') or sh.tag == 'sheet':
                    sname = sh.attrib.get('name', 'Sheet')
                    rid = None
                    for k, v in sh.attrib.items():
                        if k.endswith('}id') or k == 'r:id':
                            rid = v
                            break
                    spath = rels.get(rid)
                    if spath and spath in names:
                        sheets_meta.append((sname, spath))
        if not sheets_meta:
            for n in sorted(names):
                if n.startswith('xl/worksheets/sheet') and n.endswith('.xml'):
                    sheets_meta.append((os.path.basename(n), n))

        print(f'=== Excel Workbook Report (OOXML): {name} ===')
        print(f'Sheets ({len(sheets_meta)}): {", ".join(s[0] for s in sheets_meta)}')
        for sname, spath in sheets_meta[:8]:
            s_root = ET.fromstring(zf.read(spath))
            rows = []
            formulas = []
            for row_el in s_root.iter():
                if not (row_el.tag.endswith('}row') or row_el.tag == 'row'):
                    continue
                row_vals = {}
                for cell in row_el:
                    if not (cell.tag.endswith('}c') or cell.tag == 'c'):
                        continue
                    c_ref = cell.attrib.get('r', '')
                    c_type = cell.attrib.get('t', '')
                    c_idx = col_to_idx(c_ref)
                    if c_idx is None:
                        c_idx = len(row_vals)
                    val = ''
                    v_el = None
                    is_el = None
                    f_el = None
                    for child in cell:
                        if child.tag.endswith('}v') or child.tag == 'v':
                            v_el = child
                        elif child.tag.endswith('}is') or child.tag == 'is':
                            is_el = child
                        elif child.tag.endswith('}f') or child.tag == 'f':
                            f_el = child
                    if f_el is not None and f_el.text and len(formulas) < 10:
                        formulas.append((c_ref or f'C{c_idx+1}', '=' + f_el.text))
                    if c_type == 's' and v_el is not None and v_el.text is not None:
                        try:
                            val = shared[int(v_el.text)]
                        except Exception:
                            val = v_el.text
                    elif c_type == 'inlineStr' and is_el is not None:
                        val = ''.join((t.text or '') for t in is_el.iter() if t.tag.endswith('}t') or t.tag == 't')
                    elif c_type == 'b' and v_el is not None:
                        val = 'TRUE' if v_el.text == '1' else 'FALSE'
                    elif v_el is not None and v_el.text is not None:
                        val = v_el.text
                    row_vals[c_idx] = val
                if row_vals:
                    max_c = max(row_vals.keys())
                    dense = [row_vals.get(i, '') for i in range(max_c + 1)]
                    if any(str(x).strip() != '' for x in dense):
                        rows.append(dense)
                if len(rows) >= 5000:
                    break
            print(f'\\n--- Sheet: {sname} ({len(rows)} non-empty rows) ---')
            headers = rows[0] if rows else []
            data_rows = rows[1:] if len(rows) > 1 else []
            print_table(headers, data_rows, 15)
            if formulas:
                print('Formulas detected (sample):')
                for cref, f_txt in formulas:
                    print(f'  {cref}: {f_txt}')
            print('')
            summarize_columns(headers, data_rows)
    sys.exit(0)

if ext in ('.xls', '.xlsb') and not used_openpyxl:
    try:
        import pandas as pd
        xl = pd.ExcelFile(target)
        print(f'=== Excel Workbook Report (pandas): {name} ===')
        print(f'Sheets ({len(xl.sheet_names)}): {", ".join(xl.sheet_names)}')
        for sname in xl.sheet_names[:8]:
            df = xl.parse(sname)
            print(f'\\n--- Sheet: {sname} ({len(df)} rows x {len(df.columns)} cols) ---')
            print(df.head(15).to_string(index=False))
    except Exception as ex:
        print(f'=== Legacy Excel File: {name} ===')
        print(f'File size: {os.path.getsize(target)} bytes')
        print(f'Install pandas/xlrd/pyxlsb to inspect {ext} files: {ex}')
`;

export const executeExcelOrCsv = async ({
  filePath,
  content,
  isBinary,
  contentBase64,
  filename,
  cwd,
  pythonBin,
  timeoutMs = 15000,
}) => {
  const { targetPath, cleanup } = materializeTempFileIfNeeded({
    filePath,
    content,
    isBinary,
    contentBase64,
    filename,
    fallbackExt: '.xlsx',
  });
  try {
    return await runPythonInline({
      pythonBin,
      cwd: cwd || path.dirname(targetPath),
      script: EXCEL_CSV_PYTHON_SCRIPT,
      args: [targetPath],
      timeoutMs,
    });
  } finally {
    cleanup();
  }
};

const NOTEBOOK_RUNNER_SCRIPT = `
import json, os, re, sys, traceback

nb_path = sys.argv[1]
with open(nb_path, 'r', encoding='utf-8', errors='replace') as f:
    nb = json.load(f)

cells = nb.get('cells', [])
code_cells = [(i + 1, c) for i, c in enumerate(cells) if c.get('cell_type') == 'code']
md_count = sum(1 for c in cells if c.get('cell_type') == 'markdown')
print(f'=== Jupyter Notebook: {os.path.basename(nb_path)} ===')
print(f'Total cells: {len(cells)} (Code: {len(code_cells)}, Markdown: {md_count})')

ns = {'__name__': '__main__'}
# Configure matplotlib Agg if present & auto-save figures to cwd
try:
    import matplotlib
    matplotlib.use('Agg')
except Exception:
    pass

had_error = False
for cell_num, cell in code_cells:
    src = ''.join(cell.get('source', [])) if isinstance(cell.get('source'), list) else str(cell.get('source', ''))
    cleaned_lines = []
    for line in src.splitlines():
        stripped = line.strip()
        if stripped.startswith('%') or stripped.startswith('!'):
            cleaned_lines.append(f'# [notebook directive skipped] {line}')
        else:
            cleaned_lines.append(line)
    cleaned = '\\n'.join(cleaned_lines).strip()
    if not cleaned:
        continue
    print(f'\\n--- Cell [{cell_num}] ---')
    try:
        code_obj = compile(cleaned, f'<cell_{cell_num}>', 'exec')
        exec(code_obj, ns)
    except Exception:
        had_error = True
        traceback.print_exc()
        break

sys.exit(1 if had_error else 0)
`;

export const executeJupyterNotebook = async ({
  filePath,
  content,
  filename,
  cwd,
  pythonBin,
  timeoutMs = 20000,
}) => {
  const { targetPath, cleanup } = materializeTempFileIfNeeded({
    filePath,
    content,
    isBinary: false,
    filename,
    fallbackExt: '.ipynb',
  });
  try {
    return await runPythonInline({
      pythonBin,
      cwd: cwd || path.dirname(targetPath),
      script: NOTEBOOK_RUNNER_SCRIPT,
      args: [targetPath],
      timeoutMs,
    });
  } finally {
    cleanup();
  }
};

const POWERBI_INSPECT_SCRIPT = `
import json, os, re, sys, zipfile

target = sys.argv[1]
ext = os.path.splitext(target)[1].lower()
name = os.path.basename(target)

if ext in ('.dax', '.pq'):
    with open(target, 'r', encoding='utf-8', errors='replace') as f:
        txt = f.read()
    print(f'=== Power BI Script Report: {name} ===')
    print(f'Type: {"DAX Measures / Query" if ext == ".dax" else "Power Query (M)"} | Lines: {len(txt.splitlines())}')
    measures = re.findall(r'^\\s*([A-Za-z0-9_ ]+)\\s*=\\s*(.+)$', txt, flags=re.MULTILINE)
    if measures:
        print(f'Detected Definitions ({len(measures)}):')
        for k, v in measures[:25]:
            print(f'  - {k.strip()} = {v.strip()[:90]}')
    elif txt.strip():
        print('\\nPreview:')
        print('\\n'.join(txt.splitlines()[:35]))
    sys.exit(0)

def decode_json_entry(raw_bytes):
    for enc in ('utf-16-le', 'utf-8-sig', 'utf-8', 'latin-1'):
        try:
            text = raw_bytes.decode(enc).lstrip('\\ufeff\\x00')
            return json.loads(text)
        except Exception:
            continue
    return None

print(f'=== Power BI Report Package: {name} ===')
print(f'File size: {os.path.getsize(target)} bytes')

try:
    with zipfile.ZipFile(target, 'r') as zf:
        entries = zf.namelist()
        print(f'Package entries ({len(entries)}): ' + ', '.join(entries[:12]) + (' ...' if len(entries) > 12 else ''))

        if 'Report/Layout' in entries:
            layout = decode_json_entry(zf.read('Report/Layout'))
            if isinstance(layout, dict):
                sections = layout.get('sections', [])
                print(f'\\nReport Pages ({len(sections)}):')
                for idx, sec in enumerate(sections, 1):
                    pname = sec.get('displayName') or sec.get('name') or f'Page {idx}'
                    vcs = sec.get('visualContainers', [])
                    vtypes = []
                    for vc in vcs:
                        try:
                            cfg = json.loads(vc.get('config', '{}'))
                            sv = cfg.get('singleVisual', {})
                            vtype = sv.get('visualType')
                            if vtype:
                                vtypes.append(vtype)
                        except Exception:
                            pass
                    summary = ', '.join(sorted(set(vtypes))) if vtypes else 'none'
                    print(f'  {idx}. {pname} — {len(vcs)} visuals [{summary}]')

        model_schema = None
        for cand in ('DataModelSchema', 'DiagramLayout', 'Metadata'):
            if cand in entries:
                parsed = decode_json_entry(zf.read(cand))
                if isinstance(parsed, dict) and parsed.get('model'):
                    model_schema = parsed['model']
                    break
        if model_schema:
            tables = model_schema.get('tables', [])
            visible_tables = [t for t in tables if not str(t.get('name', '')).startswith('LocalDateTable_')]
            print(f'\\nSemantic Model Tables ({len(visible_tables)}):')
            for t in visible_tables[:20]:
                tname = t.get('name', 'Table')
                cols = [c.get('name') for c in t.get('columns', []) if c.get('name')]
                measures = [m.get('name') for m in t.get('measures', []) if m.get('name')]
                print(f'  - {tname}: {len(cols)} columns, {len(measures)} measures')
                if measures:
                    print(f'      DAX Measures: {", ".join(measures[:10])}')
            rels = model_schema.get('relationships', [])
            if rels:
                print(f'\\nRelationships ({len(rels)}):')
                for r in rels[:15]:
                    print(f'  - {r.get("fromTable")}.{r.get("fromColumn")} -> {r.get("toTable")}.{r.get("toColumn")}')
        elif 'DataModel' in entries:
            print('\\nDataModel: Compressed XVelocity binary model present (schema metadata embedded).')
except zipfile.BadZipFile:
    print('Note: Could not open archive as standard PBIX/PBIT ZIP package.')
`;

export const inspectPowerBiFile = async ({
  filePath,
  content,
  isBinary,
  contentBase64,
  filename,
  cwd,
  pythonBin,
  timeoutMs = 15000,
}) => {
  const { targetPath, cleanup } = materializeTempFileIfNeeded({
    filePath,
    content,
    isBinary,
    contentBase64,
    filename,
    fallbackExt: '.pbix',
  });
  try {
    return await runPythonInline({
      pythonBin,
      cwd: cwd || path.dirname(targetPath),
      script: POWERBI_INSPECT_SCRIPT,
      args: [targetPath],
      timeoutMs,
    });
  } finally {
    cleanup();
  }
};
