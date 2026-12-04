import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { getSystemPythonCommand, buildSafeEnv } from './pythonEnvService.js';
import { runWithExecutionSlot } from './executionQueueService.js';

const EXCEL_EXTENSIONS = new Set(['.xlsx', '.xlsm', '.xls', '.xlsb', '.csv']);
const POWERBI_EXTENSIONS = new Set(['.pbix', '.pbit', '.dax', '.pq', '.pbip', '.bim', '.tmdl', '.pbir']);

export const isExcelOrCsvFile = (filename = '') =>
  EXCEL_EXTENSIONS.has(path.extname(String(filename).toLowerCase()));

export const isNotebookFile = (filename = '') =>
  path.extname(String(filename).toLowerCase()) === '.ipynb';

export const isPowerBiFile = (filename = '') => {
  const clean = String(filename || '').replace(/\\/g, '/').toLowerCase().trim();
  const ext = path.extname(clean);
  if (POWERBI_EXTENSIONS.has(ext)) return true;
  const base = path.basename(clean);
  if (base === 'model.bim' || base === 'definition.pbir') return true;
  if (base === 'report.json' || base === 'visual.json' || base === 'page.json') {
    return clean.includes('.report/') || clean.includes('/definition/') || base === 'report.json';
  }
  return false;
};

const runPythonInline = ({ pythonBin, cwd, script, args = [], timeoutMs = 15000 }) =>
  runWithExecutionSlot(async () => {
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
  });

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
    if not zipfile.is_zipfile(target):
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
        print(f'=== Tabular Dataset Report (Text Fallback): {name} ===')
        print(f'Rows: {len(data_rows)} | Columns: {len(headers)}')
        print('')
        print_table(headers, data_rows, 15)
        print('')
        stats = record_sheet(name, headers, data_rows, [])
        print_stats(stats)
        save_report()
        sys.exit(0)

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
import base64, io, json, os, re, sys, traceback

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
        if (
            stripped.startswith('%')
            or stripped.startswith('!')
            or re.match(r'^(?:pip3?|conda)\s+(?:install|uninstall|upgrade)\b', stripped, re.I)
        ):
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

const POWERBI_PARSER_PY = `
import json, os, re, zipfile

def _pbi_decode_json_bytes(raw_bytes):
    for enc in ('utf-8-sig', 'utf-16-le', 'utf-8', 'latin-1'):
        try:
            text = raw_bytes.decode(enc).lstrip('\\ufeff\\x00')
            return json.loads(text)
        except Exception:
            continue
    return None

def _pbi_read_json_file(fpath):
    try:
        with open(fpath, 'rb') as f:
            return _pbi_decode_json_bytes(f.read())
    except Exception:
        return None

def _pbi_expr_to_str(expr):
    if isinstance(expr, list):
        return '\\n'.join(str(x) for x in expr).strip()
    return str(expr or '').strip()

def _pbi_parse_layout_dict(layout, visual_report):
    if not isinstance(layout, dict):
        return
    sections = layout.get('sections', [])
    for idx, sec in enumerate(sections, 1):
        pname = sec.get('displayName') or sec.get('name') or f'Page {idx}'
        vcs = sec.get('visualContainers', [])
        visual_items = []
        for v_idx, vc in enumerate(vcs, 1):
            vtype = 'visual'
            vtitle = f'Visual {v_idx}'
            fields = []
            try:
                cfg_raw = vc.get('config', '{}')
                cfg = json.loads(cfg_raw) if isinstance(cfg_raw, str) else (cfg_raw or {})
                sv = cfg.get('singleVisual', {})
                vtype = sv.get('visualType') or 'visual'
                projs = sv.get('projections', {})
                if isinstance(projs, dict):
                    for role_items in projs.values():
                        if isinstance(role_items, list):
                            for item in role_items:
                                qref = item.get('queryRef') if isinstance(item, dict) else None
                                if qref:
                                    fields.append(qref)
                vc_objs = sv.get('vcObjects', {})
                title_arr = vc_objs.get('title', []) if isinstance(vc_objs, dict) else []
                if title_arr and isinstance(title_arr, list):
                    tprop = title_arr[0].get('properties', {}).get('text', {}).get('expr', {}).get('Literal', {}).get('Value')
                    if tprop:
                        vtitle = str(tprop).strip("'")
            except Exception:
                pass
            visual_items.append({"title": vtitle, "visualType": vtype, "fields": fields[:6]})
        if not any(p.get('name') == pname for p in visual_report["pages"]):
            visual_report["pages"].append({"name": pname, "visuals": visual_items})

def _pbi_parse_model_dict(parsed, visual_report):
    if not isinstance(parsed, dict):
        return
    model_schema = parsed.get('model') if isinstance(parsed.get('model'), dict) else (parsed if 'tables' in parsed else None)
    if not model_schema:
        return
    tables = model_schema.get('tables', [])
    existing_tables = {t.get('name') for t in visual_report["tables"]}
    for t in tables:
        tname = t.get('name', 'Table')
        if str(tname).startswith('LocalDateTable_') or tname in existing_tables:
            continue
        existing_tables.add(tname)
        cols = [c.get('name') for c in t.get('columns', []) if isinstance(c, dict) and c.get('name')]
        measures = [
            {"name": m.get('name'), "expression": _pbi_expr_to_str(m.get('expression', ''))}
            for m in t.get('measures', []) if isinstance(m, dict) and m.get('name')
        ]
        visual_report["tables"].append({
            "name": tname,
            "columns": cols,
            "measures": measures,
        })
    for r in model_schema.get('relationships', []):
        if isinstance(r, dict) and r.get('fromTable') and r.get('toTable'):
            rel_obj = {
                "from": f'{r.get("fromTable")}.{r.get("fromColumn", "")}',
                "to": f'{r.get("toTable")}.{r.get("toColumn", "")}',
            }
            if rel_obj not in visual_report["relationships"]:
                visual_report["relationships"].append(rel_obj)

def _pbi_parse_tmdl_text(txt, visual_report):
    table_m = re.search(r'^\\s*table\\s+\\x27?([^\\r\\n\\x27]+)\\x27?', txt, flags=re.MULTILINE)
    if not table_m:
        return
    tname = table_m.group(1).strip()
    if tname.startswith('LocalDateTable_'):
        return
    cols = [m.strip().strip("'") for m in re.findall(r'^\\s+column\\s+([^\\r\\n:=]+)', txt, flags=re.MULTILINE)]
    measures = []
    for m in re.finditer(r'^\\s+measure\\s+\\x27?([^\\x27=\\r\\n]+?)\\x27?\\s*=\\s*(.+)$', txt, flags=re.MULTILINE):
        measures.append({"name": m.group(1).strip(), "expression": m.group(2).strip()})
    if not any(t.get('name') == tname for t in visual_report["tables"]):
        visual_report["tables"].append({"name": tname, "columns": cols, "measures": measures})

def _pbi_parse_pbix_archive(zf_path, visual_report):
    with zipfile.ZipFile(zf_path, 'r') as zf:
        entries = zf.namelist()
        visual_report["entriesCount"] = len(entries)
        if 'Report/Layout' in entries:
            _pbi_parse_layout_dict(_pbi_decode_json_bytes(zf.read('Report/Layout')), visual_report)
        for cand in ('DataModelSchema', 'DiagramLayout', 'Metadata'):
            if cand in entries:
                parsed = _pbi_decode_json_bytes(zf.read(cand))
                if isinstance(parsed, dict) and parsed.get('model'):
                    _pbi_parse_model_dict(parsed, visual_report)
                    break

def scan_powerbi_workspace(root_dir, visual_report):
    if not root_dir or not os.path.isdir(root_dir):
        return False
    found_any = False
    pbir_pages = {}
    for cur, dirs, files in os.walk(root_dir):
        dirs[:] = [d for d in dirs if d not in ('node_modules', '.git', '__pycache__', 'venv', '.venv')]
        for fn in sorted(files):
            full = os.path.join(cur, fn)
            low = fn.lower()
            if low == 'model.bim' or low.endswith('.bim'):
                parsed = _pbi_read_json_file(full)
                if parsed:
                    _pbi_parse_model_dict(parsed, visual_report)
                    found_any = True
            elif low == 'report.json':
                parsed = _pbi_read_json_file(full)
                if isinstance(parsed, dict) and 'sections' in parsed:
                    _pbi_parse_layout_dict(parsed, visual_report)
                    found_any = True
            elif low == 'page.json':
                parsed = _pbi_read_json_file(full)
                if isinstance(parsed, dict):
                    pdir = os.path.basename(cur)
                    pname = parsed.get('displayName') or parsed.get('name') or pdir
                    pbir_pages.setdefault(pdir, {"name": pname, "visuals": []})
                    pbir_pages[pdir]["name"] = pname
                    found_any = True
            elif low == 'visual.json':
                parsed = _pbi_read_json_file(full)
                if isinstance(parsed, dict):
                    vis = parsed.get('visual', {})
                    vtype = vis.get('visualType') or parsed.get('visualType') or 'visual'
                    # extract page folder name (.../pages/<pageId>/visuals/<visId>/visual.json)
                    parts = cur.replace('\\\\', '/').split('/')
                    p_key = parts[-3] if len(parts) >= 3 and parts[-2].lower() == 'visuals' else 'Page 1'
                    pbir_pages.setdefault(p_key, {"name": p_key, "visuals": []})
                    vtitle = parsed.get('name') or vtype
                    pbir_pages[p_key]["visuals"].append({"title": vtitle, "visualType": vtype, "fields": []})
                    found_any = True
            elif low.endswith('.tmdl'):
                try:
                    with open(full, 'r', encoding='utf-8', errors='replace') as tf:
                        _pbi_parse_tmdl_text(tf.read(), visual_report)
                    found_any = True
                except Exception:
                    pass
            elif low.endswith('.pbix') or low.endswith('.pbit'):
                try:
                    _pbi_parse_pbix_archive(full, visual_report)
                    found_any = True
                except Exception:
                    pass
            elif low.endswith('.pbip'):
                found_any = True
    for pg in pbir_pages.values():
        if not any(p.get('name') == pg['name'] for p in visual_report["pages"]):
            visual_report["pages"].append(pg)
    return bool(found_any and (visual_report["pages"] or visual_report["tables"] or visual_report["daxDefinitions"] or visual_report["relationships"]))
`;

const DATA_PYTHON_RUNNER_SCRIPT = `
import base64, glob, io, json, os, re, runpy, sys, time, traceback, zipfile
` + POWERBI_PARSER_PY + `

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
    with open(target, 'r', encoding='utf-8', errors='replace') as tf:
        _src_preview = tf.read()
except Exception:
    _src_preview = ''

pbi_probe = {"pages": [], "tables": [], "relationships": [], "daxDefinitions": [], "entriesCount": 0, "charts": []}
if re.search(r'\\b(serve_forever|TCPServer|HTTPServer)\\b', _src_preview) and scan_powerbi_workspace(cwd, pbi_probe):
    print('=== Power BI Workspace Detected (Skipping blocking local HTTP server) ===')
    print(f'Pages: {len(pbi_probe["pages"])} | Tables: {len(pbi_probe["tables"])} | DAX Measures: {sum(len(t.get("measures", [])) for t in pbi_probe["tables"])}')
else:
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

pbi_report = {
    "kind": "powerbi",
    "filename": os.path.basename(target),
    "pages": [],
    "tables": [],
    "relationships": [],
    "daxDefinitions": [],
    "entriesCount": 0,
    "charts": charts,
    "stdout": cap_out.getvalue(),
}
has_pbi = scan_powerbi_workspace(cwd, pbi_report)

try:
    if has_pbi:
        with open(report_path, 'w', encoding='utf-8') as rf:
            json.dump(pbi_report, rf)
    elif not had_err or len(charts) > 0:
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
` + POWERBI_PARSER_PY + `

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

if ext in ('.pbip', '.bim', '.json', '.tmdl', '.pbir'):
    # Power BI Project (.pbip / model.bim / report.json / .tmdl)
    print(f'=== Power BI Project Report: {name} ===')
    target_dir = os.path.dirname(os.path.abspath(target))
    parent_dir = os.path.dirname(target_dir)
    scan_dir = parent_dir if os.path.basename(target_dir).lower().endswith(('.report', '.semanticmodel')) else target_dir
    if ext == '.bim' or name.lower() == 'model.bim':
        parsed = _pbi_read_json_file(target)
        _pbi_parse_model_dict(parsed, visual_report)
    elif name.lower() == 'report.json':
        parsed = _pbi_read_json_file(target)
        _pbi_parse_layout_dict(parsed, visual_report)
    elif ext == '.tmdl':
        with open(target, 'r', encoding='utf-8', errors='replace') as tf:
            _pbi_parse_tmdl_text(tf.read(), visual_report)
    scan_powerbi_workspace(scan_dir, visual_report)
else:
    print(f'=== Power BI Report Package: {name} ===')
    print(f'File size: {os.path.getsize(target)} bytes')
    try:
        _pbi_parse_pbix_archive(target, visual_report)
    except zipfile.BadZipFile:
        print('Note: Could not open archive as standard PBIX/PBIT ZIP package.')

if visual_report["pages"]:
    print(f'\\nReport Pages ({len(visual_report["pages"])}):')
    for idx, pg in enumerate(visual_report["pages"], 1):
        vtypes = sorted(set(v.get("visualType", "visual") for v in pg.get("visuals", [])))
        print(f'  {idx}. {pg["name"]} — {len(pg.get("visuals", []))} visuals [{", ".join(vtypes) or "none"}]')

if visual_report["tables"]:
    print(f'\\nSemantic Model Tables ({len(visual_report["tables"])}):')
    for t in visual_report["tables"][:20]:
        print(f'  - {t["name"]}: {len(t.get("columns", []))} columns, {len(t.get("measures", []))} measures')
        if t.get("measures"):
            print(f'      DAX Measures: {", ".join(m["name"] for m in t["measures"][:10])}')

if visual_report["relationships"]:
    print(f'\\nRelationships ({len(visual_report["relationships"])}):')
    for r in visual_report["relationships"][:15]:
        print(f'  - {r["from"]} -> {r["to"]}')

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
