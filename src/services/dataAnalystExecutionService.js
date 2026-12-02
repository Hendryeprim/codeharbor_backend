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

const runPythonInline = async ({ pythonBin, cwd, script, args = [], timeoutMs = 15000 }) => {
  const startTime = Date.now();
  const resolvedPython = pythonBin || (await getSystemPythonCommand()) || 'python3';
  const safeCwd = cwd && fs.existsSync(cwd) ? cwd : os.tmpdir();
  const env = buildSafeEnv(safeCwd);

  const reportTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch_vr_'));
  const reportPath = path.join(reportTmpDir, 'report.json');

  return new Promise((resolve) => {
    const child = spawn(resolvedPython, ['-u', '-c', script, ...args, reportPath], {
      cwd: safeCwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let finished = false;
    let timedOut = false;

    const cleanupReportDir = () => {
      try {
        fs.rmSync(reportTmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    };

    const timer = setTimeout(() => {
      if (!finished) {
        timedOut = true;
        try {
          child.kill('SIGTERM');
          setTimeout(() => {
            if (!finished) {
              try {
                child.kill('SIGKILL');
              } catch {
                /* ignore */
              }
            }
          }, 800);
        } catch {
          /* ignore */
        }
      }
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      cleanupReportDir();
      resolve({
        exitCode: 1,
        stdout,
        stderr: stderr || err.message,
        timedOut: false,
        executionTimeMs: Date.now() - startTime,
        visualReport: null,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      let visualReport = null;
      try {
        if (fs.existsSync(reportPath)) {
          visualReport = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        }
      } catch {
        /* ignore malformed optional report */
      }
      cleanupReportDir();
      resolve({
        exitCode: typeof code === 'number' ? code : 1,
        stdout,
        stderr: timedOut ? `${stderr}\nExecution timed out after ${timeoutMs}ms`.trim() : stderr,
        timedOut,
        executionTimeMs: Date.now() - startTime,
        visualReport,
      });
    });
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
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
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
};

const EXCEL_CSV_PYTHON_SCRIPT = `
import csv, json, os, re, sys, zipfile
import xml.etree.ElementTree as ET

target = sys.argv[1]
report_path = sys.argv[2]
ext = os.path.splitext(target)[1].lower()
name = os.path.basename(target)

visual_report = {
    "kind": "csv" if ext == ".csv" else "excel",
    "filename": name,
    "sheets": [],
}

def format_cell(v):
    if v is None:
        return ''
    s = str(v).replace('\\r', ' ').replace('\\n', ' ')
    return s if len(s) <= 28 else s[:25] + '...'

def to_clean_str(v):
    if v is None:
        return ''
    return str(v).replace('\\r', ' ').replace('\\n', ' ')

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

def compute_stats(headers, rows):
    stats = []
    if not headers or not rows:
        return stats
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
            stats.append({
                "column": to_clean_str(h),
                "kind": "numeric",
                "nonNull": len(non_empty),
                "nulls": nulls,
                "min": round(min(nums), 4),
                "max": round(max(nums), 4),
                "avg": round(avg, 2),
                "sum": round(sum(nums), 2),
            })
        else:
            uniq = len(set(str(v) for v in non_empty))
            stats.append({
                "column": to_clean_str(h),
                "kind": "text",
                "nonNull": len(non_empty),
                "nulls": nulls,
                "unique": uniq,
            })
    return stats

def print_stats(stats):
    if not stats:
        return
    print('Column Summary:')
    for st in stats:
        if st["kind"] == "numeric":
            print(f'  - {st["column"]}: numeric | non-null={st["nonNull"]}, null={st["nulls"]}, min={st["min"]:g}, max={st["max"]:g}, avg={st["avg"]:.2f}')
        else:
            print(f'  - {st["column"]}: text/mixed | non-null={st["nonNull"]}, null={st["nulls"]}, unique={st["unique"]}')

def record_sheet(sheet_name, headers, data_rows, formulas=None):
    clean_headers = [to_clean_str(h) for h in headers]
    stats = compute_stats(clean_headers, data_rows)
    preview_rows = [[to_clean_str(r[i] if i < len(r) else '') for i in range(len(clean_headers))] for r in data_rows[:100]]
    visual_report["sheets"].append({
        "name": sheet_name,
        "headers": clean_headers,
        "rows": preview_rows,
        "totalRows": len(data_rows),
        "totalColumns": len(clean_headers),
        "formulas": formulas or [],
        "stats": stats,
    })
    return stats

def save_report():
    try:
        with open(report_path, 'w', encoding='utf-8') as rf:
            json.dump(visual_report, rf)
    except Exception:
        pass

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
    stats = record_sheet(name, headers, data_rows, [])
    print_stats(stats)
    save_report()
    sys.exit(0)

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
            for row in ws.iter_rows(values_only=True):
                if any(c is not None and str(c).strip() != '' for c in row):
                    rows.append(list(row))
                if len(rows) >= 5000:
                    break
            for r_idx, row in enumerate(ws_f.iter_rows(values_only=True)):
                if r_idx > 200:
                    break
                for c_idx, val in enumerate(row):
                    if isinstance(val, str) and val.startswith('=') and len(formulas) < 15:
                        formulas.append({"cell": f"R{r_idx+1}C{c_idx+1}", "formula": val})
            print(f'\\n--- Sheet: {sname} ({len(rows)} non-empty rows) ---')
            headers = rows[0] if rows else []
            data_rows = rows[1:] if len(rows) > 1 else []
            print_table(headers, data_rows, 15)
            if formulas:
                print('Formulas detected (sample):')
                for frm in formulas:
                    print(f'  {frm["cell"]}: {frm["formula"]}')
            print('')
            stats = record_sheet(sname, headers, data_rows, formulas)
            print_stats(stats)
        used_openpyxl = True
        save_report()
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
                    if f_el is not None and f_el.text and len(formulas) < 15:
                        formulas.append({"cell": c_ref or f'C{c_idx+1}', "formula": '=' + f_el.text})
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
                for frm in formulas:
                    print(f'  {frm["cell"]}: {frm["formula"]}')
            print('')
            stats = record_sheet(sname, headers, data_rows, formulas)
            print_stats(stats)
    save_report()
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
            headers = [str(c) for c in df.columns.tolist()]
            data_rows = df.fillna('').values.tolist()
            record_sheet(sname, headers, data_rows, [])
    except Exception as ex:
        print(f'=== Legacy Excel File: {name} ===')
        print(f'File size: {os.path.getsize(target)} bytes')
        print(f'Install pandas/xlrd/pyxlsb to inspect {ext} files: {ex}')
    save_report()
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
import base64, io, json, os, sys, traceback

nb_path = sys.argv[1]
report_path = sys.argv[2]

with open(nb_path, 'r', encoding='utf-8', errors='replace') as f:
    nb = json.load(f)

cells = nb.get('cells', [])
code_cells = [(i + 1, c) for i, c in enumerate(cells) if c.get('cell_type') == 'code']
md_count = sum(1 for c in cells if c.get('cell_type') == 'markdown')
print(f'=== Jupyter Notebook: {os.path.basename(nb_path)} ===')
print(f'Total cells: {len(cells)} (Code: {len(code_cells)}, Markdown: {md_count})')

charts = []
cell_results = []

try:
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    _orig_show = plt.show

    def _capture_show(*args, **kwargs):
        for fignum in plt.get_fignums():
            if len(charts) >= 8:
                break
            fig = plt.figure(fignum)
            buf = io.BytesIO()
            fig.savefig(buf, format='png', dpi=120, bbox_inches='tight')
            b64 = base64.b64encode(buf.getvalue()).decode('ascii')
            title = ''
            try:
                if fig._suptitle and fig._suptitle.get_text():
                    title = fig._suptitle.get_text()
                elif fig.axes and fig.axes[0].get_title():
                    title = fig.axes[0].get_title()
            except Exception:
                pass
            charts.append({
                "title": title or f"Chart {len(charts) + 1}",
                "dataUri": f"data:image/png;base64,{b64}",
            })
        plt.close('all')

    plt.show = _capture_show
except Exception:
    pass

ns = {'__name__': '__main__'}
had_error = False

class _TeeIO(io.StringIO):
    def __init__(self, real):
        super().__init__()
        self._real = real
    def write(self, s):
        self._real.write(s)
        return super().write(s)

for idx, cell in enumerate(cells, 1):
    ctype = cell.get('cell_type', '')
    src = ''.join(cell.get('source', [])) if isinstance(cell.get('source'), list) else str(cell.get('source', ''))
    if ctype == 'markdown':
        if src.strip():
            cell_results.append({"cellNum": idx, "type": "markdown", "source": src.strip(), "stdout": "", "stderr": ""})
        continue
    if ctype != 'code':
        continue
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
    print(f'\\n--- Cell [{idx}] ---')
    cap_out = _TeeIO(sys.stdout)
    cap_err = _TeeIO(sys.stderr)
    old_out, old_err = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = cap_out, cap_err
    try:
        code_obj = compile(cleaned, f'<cell_{idx}>', 'exec')
        exec(code_obj, ns)
    except Exception:
        had_error = True
        traceback.print_exc()
    finally:
        sys.stdout, sys.stderr = old_out, old_err
    cell_results.append({
        "cellNum": idx,
        "type": "code",
        "source": src,
        "stdout": cap_out.getvalue().strip(),
        "stderr": cap_err.getvalue().strip(),
    })
    if had_error:
        break

# Capture any unshown open matplotlib figures cleanly
try:
    import matplotlib.pyplot as plt
    if plt.get_fignums():
        plt.show()
except Exception:
    pass

try:
    with open(report_path, 'w', encoding='utf-8') as rf:
        json.dump({
            "kind": "ipynb",
            "filename": os.path.basename(nb_path),
            "cells": cell_results,
            "charts": charts,
        }, rf)
except Exception:
    pass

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

const DATA_PYTHON_RUNNER_SCRIPT = `
import base64, glob, io, json, os, runpy, sys, time, traceback

target = sys.argv[1]
report_path = sys.argv[2]
cwd = os.path.dirname(os.path.abspath(target)) or os.getcwd()
start_ts = time.time()

charts = []
try:
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt

    def _capture_show(*args, **kwargs):
        for fignum in plt.get_fignums():
            if len(charts) >= 8:
                break
            fig = plt.figure(fignum)
            buf = io.BytesIO()
            fig.savefig(buf, format='png', dpi=120, bbox_inches='tight')
            b64 = base64.b64encode(buf.getvalue()).decode('ascii')
            title = ''
            try:
                if fig._suptitle and fig._suptitle.get_text():
                    title = fig._suptitle.get_text()
                elif fig.axes and fig.axes[0].get_title():
                    title = fig.axes[0].get_title()
            except Exception:
                pass
            charts.append({
                "title": title or f"Plot {len(charts) + 1}",
                "dataUri": f"data:image/png;base64,{b64}",
            })
        plt.close('all')

    plt.show = _capture_show
except Exception:
    pass

existing_imgs = set(glob.glob(os.path.join(cwd, '*.png')))
sys.argv = [target]
sys.path.insert(0, cwd)

class _Tee(io.StringIO):
    def __init__(self, real):
        super().__init__()
        self._real = real
    def write(self, s):
        self._real.write(s)
        return super().write(s)

cap_out = _Tee(sys.stdout)
sys.stdout = cap_out
had_err = False
try:
    runpy.run_path(target, run_name='__main__')
except SystemExit as se:
    if se.code not in (None, 0):
        had_err = True
except Exception:
    had_err = True
    traceback.print_exc()
finally:
    sys.stdout = cap_out._real

try:
    import matplotlib.pyplot as plt
    if plt.get_fignums():
        plt.show()
except Exception:
    pass

# Also include newly written PNG charts saved directly by plt.savefig(...)
for p in sorted(glob.glob(os.path.join(cwd, '*.png'))):
    if len(charts) >= 8:
        break
    if p not in existing_imgs or os.path.getmtime(p) >= start_ts - 1:
        try:
            with open(p, 'rb') as pf:
                b64 = base64.b64encode(pf.read()).decode('ascii')
            charts.append({
                "title": os.path.basename(p),
                "dataUri": f"data:image/png;base64,{b64}",
            })
        except Exception:
            pass

try:
    with open(report_path, 'w', encoding='utf-8') as rf:
        json.dump({
            "kind": "python",
            "filename": os.path.basename(target),
            "stdout": cap_out.getvalue(),
            "charts": charts,
        }, rf)
except Exception:
    pass

sys.exit(1 if had_err else 0)
`;

export const executeDataAnalystPython = async ({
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
    fallbackExt: '.py',
  });
  try {
    return await runPythonInline({
      pythonBin,
      cwd: cwd || path.dirname(targetPath),
      script: DATA_PYTHON_RUNNER_SCRIPT,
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
report_path = sys.argv[2]
ext = os.path.splitext(target)[1].lower()
name = os.path.basename(target)

visual_report = {
    "kind": "dax" if ext in ('.dax', '.pq') else "powerbi",
    "filename": name,
    "fileSize": os.path.getsize(target) if os.path.exists(target) else 0,
    "pages": [],
    "tables": [],
    "relationships": [],
    "daxDefinitions": [],
    "entriesCount": 0,
}

def save_report():
    try:
        with open(report_path, 'w', encoding='utf-8') as rf:
            json.dump(visual_report, rf)
    except Exception:
        pass

if ext in ('.dax', '.pq'):
    with open(target, 'r', encoding='utf-8', errors='replace') as f:
        txt = f.read()
    print(f'=== Power BI Script Report: {name} ===')
    print(f'Type: {"DAX Measures / Query" if ext == ".dax" else "Power Query (M)"} | Lines: {len(txt.splitlines())}')
    measures = re.findall(r'^\\s*([A-Za-z0-9_ ]+)\\s*=\\s*(.+)$', txt, flags=re.MULTILINE)
    if measures:
        print(f'Detected Definitions ({len(measures)}):')
        for k, v in measures[:25]:
            visual_report["daxDefinitions"].append({"name": k.strip(), "expression": v.strip()})
            print(f'  - {k.strip()} = {v.strip()[:90]}')
    elif txt.strip():
        visual_report["daxDefinitions"].append({"name": name, "expression": txt.strip()[:800]})
        print('\\nPreview:')
        print('\\n'.join(txt.splitlines()[:35]))
    save_report()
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
        visual_report["entriesCount"] = len(entries)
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
                    visual_items = []
                    for v_idx, vc in enumerate(vcs, 1):
                        vtype = 'visual'
                        vtitle = f'Visual {v_idx}'
                        fields = []
                        try:
                            cfg = json.loads(vc.get('config', '{}'))
                            sv = cfg.get('singleVisual', {})
                            vtype = sv.get('visualType') or 'visual'
                            vtypes.append(vtype)
                            projs = sv.get('projections', {})
                            if isinstance(projs, dict):
                                for role_items in projs.values():
                                    for item in role_items:
                                        qref = item.get('queryRef')
                                        if qref:
                                            fields.append(qref)
                            vc_objs = sv.get('vcObjects', {})
                            title_arr = vc_objs.get('title', []) if isinstance(vc_objs, dict) else []
                            if title_arr:
                                tprop = title_arr[0].get('properties', {}).get('text', {}).get('expr', {}).get('Literal', {}).get('Value')
                                if tprop:
                                    vtitle = str(tprop).strip("'")
                        except Exception:
                            pass
                        visual_items.append({"title": vtitle, "visualType": vtype, "fields": fields[:6]})
                    visual_report["pages"].append({"name": pname, "visuals": visual_items})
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
                measures = [
                    {"name": m.get('name'), "expression": m.get('expression', '')}
                    for m in t.get('measures', []) if m.get('name')
                ]
                visual_report["tables"].append({
                    "name": tname,
                    "columns": cols,
                    "measures": measures,
                })
                print(f'  - {tname}: {len(cols)} columns, {len(measures)} measures')
                if measures:
                    print(f'      DAX Measures: {", ".join(m["name"] for m in measures[:10])}')
            rels = model_schema.get('relationships', [])
            if rels:
                print(f'\\nRelationships ({len(rels)}):')
                for r in rels[:15]:
                    rel_obj = {
                        "from": f'{r.get("fromTable")}.{r.get("fromColumn")}',
                        "to": f'{r.get("toTable")}.{r.get("toColumn")}',
                    }
                    visual_report["relationships"].append(rel_obj)
                    print(f'  - {rel_obj["from"]} -> {rel_obj["to"]}')
        elif 'DataModel' in entries:
            print('\\nDataModel: Compressed XVelocity binary model present (schema metadata embedded).')
except zipfile.BadZipFile:
    print('Note: Could not open archive as standard PBIX/PBIT ZIP package.')

save_report()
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
