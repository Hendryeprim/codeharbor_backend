import fs from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import { getSystemPythonCommand } from './pythonEnvService.js';

/**
 * Create an in-memory or file-backed SQLite DB adapter supporting Node 22+ (node:sqlite)
 * and Node 20 (via persistent Python 3 sqlite3 standard library worker).
 */
export const createInMemorySqlDb = async (forcePython = false, { dbPath = ':memory:', resetDb = false } = {}) => {
  if (resetDb && dbPath && dbPath !== ':memory:') {
    try {
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    } catch {}
  }

  if (!forcePython) {
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dbPath || ':memory:');
      return {
        all: async (sql) => db.prepare(sql).all(),
        run: async (sql) => {
          const info = db.prepare(sql).run();
          return { changes: info?.changes ?? 0 };
        },
        exec: async (sql) => {
          db.exec(sql);
        },
        close: async () => {
          db.close();
        },
      };
    } catch (_) {}
  }

  const pyCmd = (await getSystemPythonCommand()) || 'python3';
  const targetDbPath = dbPath || ':memory:';
  const pyScript = [
    'import json, sqlite3, sys',
    `conn = sqlite3.connect(${JSON.stringify(targetDbPath)})`,
    'conn.row_factory = sqlite3.Row',
    'for line in sys.stdin:',
    '    line = line.strip()',
    '    if not line: continue',
    '    try:',
    '        req = json.loads(line)',
    '        op = req.get("op")',
    '        sql = req.get("sql", "")',
    '        if op == "close": break',
    '        elif op == "all":',
    '            cur = conn.execute(sql)',
    '            rows = [dict(r) for r in cur.fetchall()]',
    '            sys.stdout.write(json.dumps({"ok": True, "rows": rows}) + "\\n")',
    '        elif op == "run":',
    '            cur = conn.execute(sql)',
    '            conn.commit()',
    '            sys.stdout.write(json.dumps({"ok": True, "changes": cur.rowcount if cur.rowcount != -1 else 0}) + "\\n")',
    '        else:',
    '            conn.executescript(sql)',
    '            sys.stdout.write(json.dumps({"ok": True}) + "\\n")',
    '    except Exception as e:',
    '        sys.stdout.write(json.dumps({"ok": False, "error": str(e)}) + "\\n")',
    '    sys.stdout.flush()',
    'conn.close()',
  ].join('\n');

  const child = spawn(pyCmd, ['-u', '-c', pyScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      PATH: process.env.PATH || '',
      SYSTEMROOT: process.env.SYSTEMROOT || '',
      TEMP: process.env.TEMP || os.tmpdir(),
      TMP: process.env.TMP || os.tmpdir(),
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    },
  });

  let stdoutBuf = '';
  const pending = [];
  let closed = false;

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString();
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const waiter = pending.shift();
      if (waiter) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.ok) waiter.resolve(parsed);
          else waiter.reject(new Error(parsed.error || 'SQLite error'));
        } catch (err) {
          waiter.reject(err);
        }
      }
    }
  });

  child.on('close', (code) => {
    closed = true;
    while (pending.length > 0) {
      pending.shift().reject(new Error(`SQLite worker exited unexpectedly (code ${code})`));
    }
  });

  const sendOp = (op, sql = '') =>
    new Promise((resolve, reject) => {
      if (closed) return reject(new Error('SQLite worker is closed.'));
      pending.push({ resolve, reject });
      child.stdin.write(JSON.stringify({ op, sql }) + '\n');
    });

  return {
    all: async (sql) => (await sendOp('all', sql)).rows || [],
    run: async (sql) => ({ changes: (await sendOp('run', sql)).changes ?? 0 }),
    exec: async (sql) => {
      await sendOp('exec', sql);
    },
    close: async () => {
      if (!closed) {
        try {
          child.stdin.write(JSON.stringify({ op: 'close' }) + '\n');
          child.stdin.end();
        } catch {}
        setTimeout(() => {
          try { child.kill(); } catch {}
        }, 200);
      }
    },
  };
};

/**
 * Sandboxed In-Memory PL/SQL & SQL Execution Engine
 * Supports Oracle-style PL/SQL blocks (DECLARE / BEGIN / EXCEPTION / END),
 * DBMS_OUTPUT.PUT_LINE, IF/ELSIF/ELSE, FOR/WHILE/LOOP, Cursors,
 * Stored Procedures & Functions, SELECT INTO, and standard SQL DDL/DML/SELECT
 * backed by an isolated in-memory SQLite database.
 */

const normalizeSqlForSqlite = (sql) => {
  let s = String(sql || '').trim();
  // Strip trailing slash used in SQL*Plus / Oracle SQL Developer
  s = s.replace(/;\s*\/\s*$/, ';');
  // Oracle DUAL compatibility (table DUAL is created in session, also handle NVL/SYSDATE)
  s = s.replace(/\bVARCHAR2\s*\(\s*\d+\s*\)/gi, 'TEXT');
  s = s.replace(/\bNVARCHAR2\s*\(\s*\d+\s*\)/gi, 'TEXT');
  s = s.replace(/\bNUMBER\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\)/gi, 'REAL');
  s = s.replace(/\bNUMBER\b/gi, 'REAL');
  s = s.replace(/\bCLOB\b/gi, 'TEXT');
  s = s.replace(/\bSYSDATE\b/gi, "datetime('now')");
  s = s.replace(/\bSYSTIMESTAMP\b/gi, "datetime('now')");
  s = s.replace(/\bNVL\s*\(/gi, 'IFNULL(');
  return s;
};

const stripComments = (code) => {
  // Preserve strings while stripping -- single-line and /* */ multi-line comments
  let out = '';
  let i = 0;
  let inStr = false;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (inStr) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inStr = false;
      i++;
      continue;
    }
    if (ch === "'") {
      inStr = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
};

/**
 * Split top-level units: SQL statements ending with ';' OR PL/SQL blocks (DECLARE/BEGIN/CREATE PROCEDURE/CREATE FUNCTION)
 */
const splitPlsqlUnits = (rawCode) => {
  const code = stripComments(rawCode);
  const units = [];
  let i = 0;
  const len = code.length;

  const skipWsAndSlash = () => {
    while (i < len && (/\s/.test(code[i]) || code[i] === '/')) {
      i++;
    }
  };

  while (i < len) {
    skipWsAndSlash();
    if (i >= len) break;

    const rest = code.slice(i);
    // Skip SET SERVEROUTPUT ON / OFF
    const setMatch = rest.match(/^SET\s+SERVEROUTPUT\s+(?:ON|OFF)\s*;?/i);
    if (setMatch) {
      i += setMatch[0].length;
      continue;
    }

    // Check if unit starts a PL/SQL block or stored routine
    const isRoutine = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:PROCEDURE|FUNCTION)\b/i.test(rest);
    const isAnonBlock = /^(?:DECLARE\b|BEGIN\b)/i.test(rest);
    const isPgDo = /^DO\s+\$\$/i.test(rest);

    if (isPgDo) {
      const endMatch = rest.slice(2).match(/\$\$\s*(?:LANGUAGE\s+\w+\s*)?;?/i);
      const endPos = endMatch ? 2 + endMatch.index + endMatch[0].length : rest.length;
      units.push({ type: 'plsql_do', text: rest.slice(0, endPos).trim() });
      i += endPos;
      continue;
    }

    if (isRoutine || isAnonBlock) {
      // Scan with BEGIN / IF / LOOP / CASE nesting depth to find matching END [name];
      let j = i;
      let depth = 0;
      let inStr = false;
      let started = false;
      let blockEnd = len;

      while (j < len) {
        const ch = code[j];
        if (inStr) {
          if (ch === "'" && code[j + 1] === "'") {
            j += 2;
            continue;
          }
          if (ch === "'") inStr = false;
          j++;
          continue;
        }
        if (ch === "'") {
          inStr = true;
          j++;
          continue;
        }

        if (/[A-Za-z_]/.test(ch) && (j === 0 || !/[A-Za-z0-9_$]/.test(code[j - 1]))) {
          const wordMatch = code.slice(j).match(/^[A-Za-z_][A-Za-z0-9_$]*/);
          if (wordMatch) {
            const word = wordMatch[0].toUpperCase();
            const afterWord = code.slice(j + word.length);
            if (word === 'BEGIN') {
              depth++;
              started = true;
            } else if (word === 'IF' && started) {
              // Ignore END IF
              const before = code.slice(Math.max(0, j - 10), j).toUpperCase();
              if (!/\bEND\s+$/.test(before)) depth++;
            } else if (word === 'LOOP' && started) {
              const before = code.slice(Math.max(0, j - 10), j).toUpperCase();
              if (!/\bEND\s+$/.test(before)) depth++;
            } else if (word === 'CASE' && started) {
              const before = code.slice(Math.max(0, j - 10), j).toUpperCase();
              if (!/\bEND\s+$/.test(before)) depth++;
            } else if (word === 'END' && started) {
              const nextWordMatch = afterWord.match(/^\s+(IF|LOOP|CASE)\b/i);
              if (nextWordMatch) {
                depth--;
                j += word.length + nextWordMatch[0].length;
                // advance to semicolon
                while (j < len && /\s/.test(code[j])) j++;
                if (code[j] === ';') j++;
                continue;
              } else {
                depth--;
                if (depth <= 0) {
                  j += word.length;
                  // optional identifier + ;
                  const tailMatch = code.slice(j).match(/^(?:\s+[A-Za-z_][A-Za-z0-9_$]*)?\s*;?/);
                  if (tailMatch) j += tailMatch[0].length;
                  // optional trailing /
                  while (j < len && /[ \t\r\n]/.test(code[j])) j++;
                  if (code[j] === '/') j++;
                  blockEnd = j;
                  break;
                }
              }
            }
            j += word.length;
            continue;
          }
        }
        j++;
      }

      const text = code.slice(i, blockEnd).trim();
      units.push({ type: isRoutine ? 'plsql_routine' : 'plsql_block', text });
      i = blockEnd;
      continue;
    }

    // Standard SQL or EXEC statement up to ';'
    let j = i;
    let inStr = false;
    while (j < len) {
      const ch = code[j];
      if (inStr) {
        if (ch === "'" && code[j + 1] === "'") {
          j += 2;
          continue;
        }
        if (ch === "'") inStr = false;
      } else {
        if (ch === "'") inStr = true;
        else if (ch === ';') {
          j++;
          break;
        }
      }
      j++;
    }
    const stmt = code.slice(i, j).replace(/;\s*$/, '').trim();
    if (stmt) {
      if (/^(?:EXEC|EXECUTE|CALL)\s+/i.test(stmt)) {
        units.push({ type: 'plsql_exec', text: stmt });
      } else {
        units.push({ type: 'sql', text: stmt });
      }
    }
    i = j;
  }

  return units;
};

/**
 * Split statements inside a PL/SQL body keeping nested IF/LOOP/BEGIN intact
 */
const splitBodyStatements = (body) => {
  const stmts = [];
  let i = 0;
  const len = body.length;

  const skipWs = () => {
    while (i < len && /\s/.test(body[i])) i++;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;

    const rest = body.slice(i);
    const upperStart = rest.match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0]?.toUpperCase() || '';

    if (upperStart === 'IF' || upperStart === 'FOR' || upperStart === 'WHILE' || upperStart === 'LOOP' || upperStart === 'BEGIN' || upperStart === 'CASE') {
      const targetEnd = upperStart === 'IF' ? 'IF' : (upperStart === 'FOR' || upperStart === 'WHILE' || upperStart === 'LOOP') ? 'LOOP' : upperStart === 'CASE' ? 'CASE' : null;
      let j = i;
      let depth = 0;
      let inStr = false;

      while (j < len) {
        const ch = body[j];
        if (inStr) {
          if (ch === "'" && body[j + 1] === "'") { j += 2; continue; }
          if (ch === "'") inStr = false;
          j++;
          continue;
        }
        if (ch === "'") { inStr = true; j++; continue; }

        if (/[A-Za-z_]/.test(ch) && (j === 0 || !/[A-Za-z0-9_$]/.test(body[j - 1]))) {
          const w = body.slice(j).match(/^[A-Za-z_][A-Za-z0-9_$]*/)[0];
          const wu = w.toUpperCase();
          const prevSlice = body.slice(Math.max(0, j - 8), j).toUpperCase();
          const after = body.slice(j + w.length);

          if ((wu === 'IF' || wu === 'LOOP' || wu === 'CASE') && !/\bEND\s+$/.test(prevSlice)) {
            depth++;
          } else if (wu === 'BEGIN') {
            depth++;
          } else if (wu === 'END') {
            const endSub = after.match(/^\s+(IF|LOOP|CASE)\b/i);
            if (endSub) {
              depth--;
              j += w.length + endSub[0].length;
              if (depth <= 0 && (!targetEnd || endSub[1].toUpperCase() === targetEnd)) {
                while (j < len && /\s/.test(body[j])) j++;
                if (body[j] === ';') j++;
                break;
              }
              continue;
            } else {
              depth--;
              j += w.length;
              if (depth <= 0 && !targetEnd) {
                while (j < len && /\s/.test(body[j])) j++;
                if (body[j] === ';') j++;
                break;
              }
              continue;
            }
          }
          j += w.length;
          continue;
        }
        j++;
      }

      stmts.push(body.slice(i, j).trim());
      i = j;
      continue;
    }

    // Simple statement ending in ';'
    let j = i;
    let inStr = false;
    while (j < len) {
      const ch = body[j];
      if (inStr) {
        if (ch === "'" && body[j + 1] === "'") { j += 2; continue; }
        if (ch === "'") inStr = false;
      } else {
        if (ch === "'") inStr = true;
        else if (ch === ';') { j++; break; }
      }
      j++;
    }
    const stmt = body.slice(i, j).replace(/;\s*$/, '').trim();
    if (stmt) stmts.push(stmt);
    i = j;
  }

  return stmts;
};

const splitTopLevelArgs = (str, sep = ',') => {
  const args = [];
  let cur = '';
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      cur += ch;
      if (ch === "'" && str[i + 1] === "'") {
        cur += str[i + 1];
        i++;
      } else if (ch === "'") {
        inStr = false;
      }
      continue;
    }
    if (ch === "'") { inStr = true; cur += ch; continue; }
    if (ch === '(') { depth++; cur += ch; continue; }
    if (ch === ')') { depth--; cur += ch; continue; }
    if (depth === 0 && str.slice(i, i + sep.length) === sep) {
      args.push(cur.trim());
      cur = '';
      i += sep.length - 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
};

const splitConcat = (expr) => splitTopLevelArgs(expr, '||');

/**
 * Evaluate a PL/SQL expression given current variable scope & routines
 */
const evalPlsqlExpr = async (exprRaw, ctx) => {
  const expr = String(exprRaw || '').trim();
  if (!expr) return null;

  const concatParts = splitConcat(expr);
  if (concatParts.length > 1) {
    const resolvedParts = [];
    for (const p of concatParts) {
      const v = await evalPlsqlExpr(p, ctx);
      resolvedParts.push(v === null || v === undefined ? '' : String(v));
    }
    return resolvedParts.join('');
  }

  // String literal
  if (/^'(?:[^']|'')*'$/.test(expr)) {
    return expr.slice(1, -1).replace(/''/g, "'");
  }
  if (/^NULL$/i.test(expr)) return null;
  if (/^TRUE$/i.test(expr)) return true;
  if (/^FALSE$/i.test(expr)) return false;
  if (/^-?\d+(?:\.\d+)?$/.test(expr)) return Number(expr);

  // Cursor attribute e.g. cur%NOTFOUND, cur%FOUND, cur%ROWCOUNT, SQL%ROWCOUNT
  const attrMatch = expr.match(/^([A-Za-z_][A-Za-z0-9_$]*)%(NOTFOUND|FOUND|ROWCOUNT|ISOPEN)$/i);
  if (attrMatch) {
    const cname = attrMatch[1].toLowerCase();
    const attr = attrMatch[2].toUpperCase();
    if (cname === 'sql') {
      if (attr === 'ROWCOUNT') return ctx.lastRowCount ?? 0;
      if (attr === 'FOUND') return (ctx.lastRowCount ?? 0) > 0;
      if (attr === 'NOTFOUND') return (ctx.lastRowCount ?? 0) === 0;
    }
    const cur = ctx.cursors[cname];
    if (!cur) return null;
    if (attr === 'NOTFOUND') return Boolean(cur.notFound);
    if (attr === 'FOUND') return !cur.notFound && cur.opened;
    if (attr === 'ROWCOUNT') return cur.rowCount || 0;
    if (attr === 'ISOPEN') return Boolean(cur.opened);
  }

  // Dotted field rec.col
  const dotMatch = expr.match(/^([A-Za-z_][A-Za-z0-9_$]*)\.([A-Za-z_][A-Za-z0-9_$]*)$/);
  if (dotMatch) {
    const obj = ctx.vars[dotMatch[1].toLowerCase()];
    if (obj && typeof obj === 'object') {
      const key = Object.keys(obj).find((k) => k.toLowerCase() === dotMatch[2].toLowerCase());
      return key !== undefined ? obj[key] : null;
    }
  }

  // Common PL/SQL built-in functions or user-defined FUNCTION calls
  const fnMatch = expr.match(/^([A-Za-z_][A-Za-z0-9_$.]*)\s*\(([\s\S]*)\)$/);
  if (fnMatch) {
    const fnName = fnMatch[1].toUpperCase();
    const rawArgs = fnMatch[2].trim() ? splitTopLevelArgs(fnMatch[2], ',') : [];
    const args = [];
    for (const a of rawArgs) {
      args.push(await evalPlsqlExpr(a, ctx));
    }

    if (fnName === 'UPPER') return String(args[0] ?? '').toUpperCase();
    if (fnName === 'LOWER') return String(args[0] ?? '').toLowerCase();
    if (fnName === 'LENGTH') return String(args[0] ?? '').length;
    if (fnName === 'TRIM') return String(args[0] ?? '').trim();
    if (fnName === 'TO_CHAR') return String(args[0] ?? '');
    if (fnName === 'TO_NUMBER') return Number(args[0]);
    if (fnName === 'NVL' || fnName === 'COALESCE') return args.find((a) => a !== null && a !== undefined) ?? null;
    if (fnName === 'ROUND') return args[1] !== undefined ? Number(Number(args[0]).toFixed(Number(args[1]))) : Math.round(Number(args[0]));
    if (fnName === 'MOD') return Number(args[0]) % Number(args[1]);
    if (fnName === 'ABS') return Math.abs(Number(args[0]));
    if (fnName === 'SQRT') return Math.sqrt(Number(args[0]));
    if (fnName === 'POWER') return Math.pow(Number(args[0]), Number(args[1]));
    if (fnName === 'SUBSTR') {
      const str = String(args[0] ?? '');
      const start = Math.max(1, Number(args[1] || 1)) - 1;
      const len = args[2] !== undefined ? Number(args[2]) : undefined;
      return len !== undefined ? str.slice(start, start + len) : str.slice(start);
    }
    if (fnName === 'SYSDATE') return new Date().toISOString().slice(0, 19).replace('T', ' ');

    // User-defined function
    const routine = ctx.routines[fnName.toLowerCase()];
    if (routine && routine.kind === 'FUNCTION') {
      return await invokeRoutine(routine, args, ctx);
    }
  }

  // Simple variable lookup
  if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(expr)) {
    const k = expr.toLowerCase();
    if (k === 'sqlcode') return ctx.lastError ? -1 : 0;
    if (k === 'sqlerrm') return ctx.lastError ? ctx.lastError.message : 'ORA-0000: normal, successful completion';
    if (k in ctx.vars) return ctx.vars[k];
  }

  // Arithmetic / comparison expression evaluation safely
  let jsExpr = '';
  let i = 0;
  let inStr = false;
  while (i < expr.length) {
    const ch = expr[i];
    if (inStr) {
      jsExpr += ch;
      if (ch === "'" && expr[i + 1] === "'") {
        jsExpr += "'";
        i += 2;
        continue;
      }
      if (ch === "'") inStr = false;
      i++;
      continue;
    }
    if (ch === "'") {
      inStr = true;
      jsExpr += "'";
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = expr.slice(i).match(/^[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)?(?:%(?:NOTFOUND|FOUND|ROWCOUNT|ISOPEN))?(?:\s*\([^()]*\))?/i);
      const token = m[0];
      const upper = token.toUpperCase();
      if (upper === 'AND') jsExpr += '&&';
      else if (upper === 'OR') jsExpr += '||';
      else if (upper === 'NOT') jsExpr += '!';
      else if (upper === 'IS NULL') jsExpr += '== null';
      else if (upper === 'IS NOT NULL') jsExpr += '!= null';
      else if (upper === 'MOD') jsExpr += '%';
      else {
        const val = await evalPlsqlExpr(token, ctx);
        jsExpr += JSON.stringify(val);
      }
      i += token.length;
      continue;
    }
    if (expr.slice(i, i + 2) === '<>' || expr.slice(i, i + 2) === '!=') {
      jsExpr += '!=';
      i += 2;
      continue;
    }
    if (expr.slice(i, i + 2) === '<=' || expr.slice(i, i + 2) === '>=' ) {
      jsExpr += expr.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '=' && expr[i - 1] !== '<' && expr[i - 1] !== '>' && expr[i - 1] !== '!' && expr[i + 1] !== '=') {
      jsExpr += '==';
      i++;
      continue;
    }
    jsExpr += ch;
    i++;
  }

  // Handle SQL IS NULL / IS NOT NULL if written as "== null" replacement wasn't matched as single token
  jsExpr = jsExpr.replace(/\bIS\s+NOT\s+NULL\b/gi, '!= null').replace(/\bIS\s+NULL\b/gi, '== null');

  try {
    const fn = new Function(`"use strict"; return (${jsExpr});`);
    const result = fn();
    if (typeof result === 'number' && !Number.isFinite(result)) {
      throw Object.assign(new Error('ORA-01476: divisor is equal to zero'), { plsqlType: 'ZERO_DIVIDE' });
    }
    return result;
  } catch (err) {
    if (err.plsqlType) throw err;
    return expr;
  }
};

/**
 * Substitute PL/SQL variables into a SQL statement safely
 */
const bindPlsqlVarsToSql = (sql, ctx) => {
  let out = '';
  let i = 0;
  let inStr = false;
  while (i < sql.length) {
    const ch = sql[i];
    if (inStr) {
      out += ch;
      if (ch === "'" && sql[i + 1] === "'") { out += "'"; i += 2; continue; }
      if (ch === "'") inStr = false;
      i++;
      continue;
    }
    if (ch === "'") { inStr = true; out += ch; i++; continue; }
    if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))) {
      const m = sql.slice(i).match(/^[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)?/);
      const tok = m[0];
      const lower = tok.toLowerCase();
      let resolved = undefined;
      if (tok.includes('.')) {
        const [rec, col] = lower.split('.');
        if (ctx.vars[rec] && typeof ctx.vars[rec] === 'object') {
          const k = Object.keys(ctx.vars[rec]).find((c) => c.toLowerCase() === col);
          if (k !== undefined) resolved = ctx.vars[rec][k];
        }
      } else if (lower in ctx.vars) {
        resolved = ctx.vars[lower];
      }

      if (resolved !== undefined) {
        if (resolved === null) out += 'NULL';
        else if (typeof resolved === 'number') out += String(resolved);
        else out += `'${String(resolved).replace(/'/g, "''")}'`;
        i += tok.length;
        continue;
      }
      out += tok;
      i += tok.length;
      continue;
    }
    out += ch;
    i++;
  }
  return normalizeSqlForSqlite(out);
};

const parseDeclarations = async (declText, ctx) => {
  const decls = splitBodyStatements(declText);
  for (const d of decls) {
    const curMatch = d.match(/^CURSOR\s+([A-Za-z_][A-Za-z0-9_$]*)\s+IS\s+([\s\S]+)$/i);
    if (curMatch) {
      ctx.cursors[curMatch[1].toLowerCase()] = {
        sql: curMatch[2].trim(),
        rows: [],
        index: 0,
        opened: false,
        notFound: false,
        rowCount: 0,
      };
      continue;
    }
    const varMatch = d.match(/^([A-Za-z_][A-Za-z0-9_$]*)\s+(?:CONSTANT\s+)?[\s\S]+?(?::=\s*([\s\S]+)|DEFAULT\s+([\s\S]+))?$/i);
    if (varMatch) {
      const name = varMatch[1].toLowerCase();
      const initExpr = (varMatch[2] || varMatch[3] || '').trim();
      ctx.vars[name] = initExpr ? await evalPlsqlExpr(initExpr, ctx) : null;
    }
  }
};

const splitBeginAndException = (beginBody) => {
  // Find top-level EXCEPTION keyword in beginBody
  let i = 0;
  let depth = 0;
  let inStr = false;
  while (i < beginBody.length) {
    const ch = beginBody[i];
    if (inStr) {
      if (ch === "'" && beginBody[i + 1] === "'") { i += 2; continue; }
      if (ch === "'") inStr = false;
      i++;
      continue;
    }
    if (ch === "'") { inStr = true; i++; continue; }
    if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(beginBody[i - 1]))) {
      const w = beginBody.slice(i).match(/^[A-Za-z_][A-Za-z0-9_$]*/)[0];
      const wu = w.toUpperCase();
      const prev = beginBody.slice(Math.max(0, i - 8), i).toUpperCase();
      if ((wu === 'BEGIN' || wu === 'IF' || wu === 'LOOP' || wu === 'CASE') && !/\bEND\s+$/.test(prev)) {
        depth++;
      } else if (wu === 'END') {
        depth--;
      } else if (wu === 'EXCEPTION' && depth === 0) {
        return {
          execPart: beginBody.slice(0, i).trim(),
          excPart: beginBody.slice(i + w.length).trim(),
        };
      }
      i += w.length;
      continue;
    }
    i++;
  }
  return { execPart: beginBody.trim(), excPart: '' };
};

const invokeRoutine = async (routine, argValues, parentCtx) => {
  const childCtx = {
    db: parentCtx.db,
    outputs: parentCtx.outputs,
    lineBuffer: '',
    routines: parentCtx.routines,
    vars: {},
    cursors: {},
    lastRowCount: 0,
    lastError: null,
    iterations: parentCtx.iterations,
  };

  routine.params.forEach((p, idx) => {
    childCtx.vars[p.toLowerCase()] = argValues[idx] !== undefined ? argValues[idx] : null;
  });

  if (routine.declSection) {
    await parseDeclarations(routine.declSection, childCtx);
  }

  try {
    await execBlockBody(routine.bodySection, childCtx);
  } catch (sig) {
    if (sig && sig.signal === 'RETURN') {
      return sig.value;
    }
    throw sig;
  }
  return null;
};

const execStatementList = async (stmts, ctx) => {
  for (const stmt of stmts) {
    if (++ctx.iterations.count > 50000) {
      throw new Error('Execution aborted: maximum loop iteration limit (50,000) exceeded.');
    }

    const trimmed = stmt.trim();
    if (!trimmed || /^NULL$/i.test(trimmed)) continue;

    // DBMS_OUTPUT.PUT_LINE(...) / DBMS_OUTPUT.PUT(...)
    const dbmsMatch = trimmed.match(/^DBMS_OUTPUT\.(PUT_LINE|PUT)\s*\(([\s\S]+)\)$/i);
    if (dbmsMatch) {
      const val = await evalPlsqlExpr(dbmsMatch[2], ctx);
      const text = val === null || val === undefined ? '' : String(val);
      if (dbmsMatch[1].toUpperCase() === 'PUT_LINE') {
        ctx.outputs.push(ctx.lineBuffer + text);
        ctx.lineBuffer = '';
      } else {
        ctx.lineBuffer += text;
      }
      continue;
    }

    // PostgreSQL RAISE NOTICE '...' [, arg...]
    const noticeMatch = trimmed.match(/^RAISE\s+(?:NOTICE|INFO)\s+'([^']*)'(?:\s*,\s*([\s\S]+))?$/i);
    if (noticeMatch) {
      let msg = noticeMatch[1];
      if (noticeMatch[2]) {
        const rawArgs = splitTopLevelArgs(noticeMatch[2], ',');
        const args = [];
        for (const a of rawArgs) args.push(await evalPlsqlExpr(a, ctx));
        let idx = 0;
        msg = msg.replace(/%/g, () => (args[idx] !== undefined ? String(args[idx++]) : '%'));
      }
      ctx.outputs.push(msg);
      continue;
    }

    // RAISE_APPLICATION_ERROR(-20001, 'message')
    const raeMatch = trimmed.match(/^RAISE_APPLICATION_ERROR\s*\(\s*([^,]+)\s*,\s*([\s\S]+)\)$/i);
    if (raeMatch) {
      const code = await evalPlsqlExpr(raeMatch[1], ctx);
      const msg = await evalPlsqlExpr(raeMatch[2], ctx);
      throw Object.assign(new Error(`ORA${code}: ${msg}`), { plsqlType: 'USER_DEFINED' });
    }

    // RETURN [expr]
    const retMatch = trimmed.match(/^RETURN(?:\s+([\s\S]+))?$/i);
    if (retMatch) {
      const val = retMatch[1] ? await evalPlsqlExpr(retMatch[1], ctx) : null;
      throw { signal: 'RETURN', value: val };
    }

    // EXIT [WHEN cond]
    const exitMatch = trimmed.match(/^EXIT(?:\s+WHEN\s+([\s\S]+))?$/i);
    if (exitMatch) {
      if (!exitMatch[1] || (await evalPlsqlExpr(exitMatch[1], ctx))) {
        throw { signal: 'EXIT' };
      }
      continue;
    }

    // OPEN cursor
    const openMatch = trimmed.match(/^OPEN\s+([A-Za-z_][A-Za-z0-9_$]*)$/i);
    if (openMatch) {
      const cur = ctx.cursors[openMatch[1].toLowerCase()];
      if (!cur) throw new Error(`Cursor '${openMatch[1]}' is not declared.`);
      const boundSql = bindPlsqlVarsToSql(cur.sql, ctx);
      cur.rows = await ctx.db.all(boundSql);
      cur.index = 0;
      cur.opened = true;
      cur.notFound = cur.rows.length === 0;
      cur.rowCount = 0;
      continue;
    }

    // FETCH cursor INTO v1, v2
    const fetchMatch = trimmed.match(/^FETCH\s+([A-Za-z_][A-Za-z0-9_$]*)\s+INTO\s+([\s\S]+)$/i);
    if (fetchMatch) {
      const cur = ctx.cursors[fetchMatch[1].toLowerCase()];
      if (!cur || !cur.opened) throw new Error(`Cursor '${fetchMatch[1]}' is not open.`);
      const targets = fetchMatch[2].split(',').map((t) => t.trim().toLowerCase());
      if (cur.index < cur.rows.length) {
        const row = cur.rows[cur.index++];
        const vals = Object.values(row);
        targets.forEach((t, idx) => {
          ctx.vars[t] = vals[idx] !== undefined ? vals[idx] : null;
        });
        cur.notFound = false;
        cur.rowCount++;
      } else {
        cur.notFound = true;
      }
      continue;
    }

    // CLOSE cursor
    const closeMatch = trimmed.match(/^CLOSE\s+([A-Za-z_][A-Za-z0-9_$]*)$/i);
    if (closeMatch) {
      const cur = ctx.cursors[closeMatch[1].toLowerCase()];
      if (cur) cur.opened = false;
      continue;
    }

    // IF ... THEN ... ELSIF ... ELSE ... END IF
    if (/^IF\b/i.test(trimmed)) {
      await execIfStatement(trimmed, ctx);
      continue;
    }

    // FOR var IN [REVERSE] start..end LOOP ... END LOOP
    const forRangeMatch = trimmed.match(/^FOR\s+([A-Za-z_][A-Za-z0-9_$]*)\s+IN\s+(REVERSE\s+)?([\s\S]+?)\.\.([\s\S]+?)\s+LOOP\b([\s\S]+)\bEND\s+LOOP\s*;?$/i);
    if (forRangeMatch) {
      const loopVar = forRangeMatch[1].toLowerCase();
      const reverse = Boolean(forRangeMatch[2]);
      const startVal = Number(await evalPlsqlExpr(forRangeMatch[3], ctx));
      const endVal = Number(await evalPlsqlExpr(forRangeMatch[4], ctx));
      const innerStmts = splitBodyStatements(forRangeMatch[5]);
      const prevVal = ctx.vars[loopVar];
      try {
        if (!reverse) {
          for (let v = startVal; v <= endVal; v++) {
            ctx.vars[loopVar] = v;
            await execStatementList(innerStmts, ctx);
          }
        } else {
          for (let v = endVal; v >= startVal; v--) {
            ctx.vars[loopVar] = v;
            await execStatementList(innerStmts, ctx);
          }
        }
      } catch (sig) {
        if (!sig || sig.signal !== 'EXIT') throw sig;
      } finally {
        if (prevVal !== undefined) ctx.vars[loopVar] = prevVal;
        else delete ctx.vars[loopVar];
      }
      continue;
    }

    // FOR rec IN (SELECT ...) / FOR rec IN cursor_name LOOP ... END LOOP
    const forQueryMatch = trimmed.match(/^FOR\s+([A-Za-z_][A-Za-z0-9_$]*)\s+IN\s+(\([\s\S]+?\)|[A-Za-z_][A-Za-z0-9_$]*)\s+LOOP\b([\s\S]+)\bEND\s+LOOP\s*;?$/i);
    if (forQueryMatch) {
      const recVar = forQueryMatch[1].toLowerCase();
      const source = forQueryMatch[2].trim();
      const innerStmts = splitBodyStatements(forQueryMatch[3]);
      let sql = source.startsWith('(') ? source.slice(1, -1).trim() : ctx.cursors[source.toLowerCase()]?.sql;
      if (!sql) throw new Error(`Invalid cursor or query in FOR loop: ${source}`);
      const rows = await ctx.db.all(bindPlsqlVarsToSql(sql, ctx));
      const prevVal = ctx.vars[recVar];
      try {
        for (const row of rows) {
          ctx.vars[recVar] = row;
          await execStatementList(innerStmts, ctx);
        }
      } catch (sig) {
        if (!sig || sig.signal !== 'EXIT') throw sig;
      } finally {
        if (prevVal !== undefined) ctx.vars[recVar] = prevVal;
        else delete ctx.vars[recVar];
      }
      continue;
    }

    // WHILE cond LOOP ... END LOOP
    const whileMatch = trimmed.match(/^WHILE\s+([\s\S]+?)\s+LOOP\b([\s\S]+)\bEND\s+LOOP\s*;?$/i);
    if (whileMatch) {
      const innerStmts = splitBodyStatements(whileMatch[2]);
      try {
        while (await evalPlsqlExpr(whileMatch[1], ctx)) {
          await execStatementList(innerStmts, ctx);
        }
      } catch (sig) {
        if (!sig || sig.signal !== 'EXIT') throw sig;
      }
      continue;
    }

    // Basic LOOP ... END LOOP
    const loopMatch = trimmed.match(/^LOOP\b([\s\S]+)\bEND\s+LOOP\s*;?$/i);
    if (loopMatch) {
      const innerStmts = splitBodyStatements(loopMatch[1]);
      try {
        while (true) {
          await execStatementList(innerStmts, ctx);
        }
      } catch (sig) {
        if (!sig || sig.signal !== 'EXIT') throw sig;
      }
      continue;
    }

    // Nested DECLARE/BEGIN block
    if (/^(?:DECLARE|BEGIN)\b/i.test(trimmed)) {
      await execAnonBlock(trimmed, ctx);
      continue;
    }

    // Assignment: v_x := expr
    const assignMatch = trimmed.match(/^([A-Za-z_][A-Za-z0-9_$]*)\s*:=\s*([\s\S]+)$/);
    if (assignMatch) {
      ctx.vars[assignMatch[1].toLowerCase()] = await evalPlsqlExpr(assignMatch[2], ctx);
      continue;
    }

    // SELECT ... INTO v1, v2 FROM ...
    const selectIntoMatch = trimmed.match(/^SELECT\s+([\s\S]+?)\s+INTO\s+([\s\S]+?)\s+(FROM\s+[\s\S]+)$/i);
    if (selectIntoMatch) {
      const selectCols = selectIntoMatch[1].trim();
      const targetVars = selectIntoMatch[2].split(',').map((v) => v.trim().toLowerCase());
      const fromClause = selectIntoMatch[3].trim();
      const querySql = bindPlsqlVarsToSql(`SELECT ${selectCols} ${fromClause}`, ctx);
      const rows = await ctx.db.all(querySql);
      if (rows.length === 0) {
        throw Object.assign(new Error('ORA-01403: no data found'), { plsqlType: 'NO_DATA_FOUND' });
      }
      if (rows.length > 1) {
        throw Object.assign(new Error('ORA-01422: exact fetch returns more than requested number of rows'), { plsqlType: 'TOO_MANY_ROWS' });
      }
      const vals = Object.values(rows[0]);
      targetVars.forEach((v, idx) => {
        ctx.vars[v] = vals[idx] !== undefined ? vals[idx] : null;
      });
      ctx.lastRowCount = rows.length;
      continue;
    }

    // Stored Procedure Call: proc_name(a, b) or proc_name
    const procCallMatch = trimmed.match(/^([A-Za-z_][A-Za-z0-9_$]*)(?:\s*\(([\s\S]*)\))?$/);
    if (procCallMatch && ctx.routines[procCallMatch[1].toLowerCase()]) {
      const routine = ctx.routines[procCallMatch[1].toLowerCase()];
      const rawArgs = procCallMatch[2]?.trim() ? splitTopLevelArgs(procCallMatch[2], ',') : [];
      const args = [];
      for (const a of rawArgs) args.push(await evalPlsqlExpr(a, ctx));
      await invokeRoutine(routine, args, ctx);
      continue;
    }

    // SQL DML inside PL/SQL block (INSERT, UPDATE, DELETE)
    if (/^(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b/i.test(trimmed)) {
      const sql = bindPlsqlVarsToSql(trimmed, ctx);
      const info = await ctx.db.run(sql);
      ctx.lastRowCount = info?.changes ?? 0;
      continue;
    }
  }
};

const execIfStatement = async (ifText, ctx) => {
  // Parse top-level IF cond THEN ... (ELSIF cond THEN ...)* (ELSE ...)? END IF
  const body = ifText.replace(/^IF\s+/i, '').replace(/\bEND\s+IF\s*;?$/i, '').trim();
  const branches = [];
  let i = 0;
  let depth = 0;
  let inStr = false;
  const markers = [];

  while (i < body.length) {
    const ch = body[i];
    if (inStr) {
      if (ch === "'" && body[i + 1] === "'") { i += 2; continue; }
      if (ch === "'") inStr = false;
      i++;
      continue;
    }
    if (ch === "'") { inStr = true; i++; continue; }
    if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(body[i - 1]))) {
      const w = body.slice(i).match(/^[A-Za-z_][A-Za-z0-9_$]*/)[0];
      const wu = w.toUpperCase();
      const prev = body.slice(Math.max(0, i - 8), i).toUpperCase();
      if ((wu === 'IF' || wu === 'LOOP' || wu === 'CASE' || wu === 'BEGIN') && !/\bEND\s+$/.test(prev)) {
        depth++;
      } else if (wu === 'END') {
        depth--;
      } else if (depth === 0 && (wu === 'THEN' || wu === 'ELSIF' || wu === 'ELSE')) {
        markers.push({ type: wu, index: i, end: i + w.length });
      }
      i += w.length;
      continue;
    }
    i++;
  }

  let curCondStart = 0;
  for (let mIdx = 0; mIdx < markers.length; mIdx++) {
    const m = markers[mIdx];
    if (m.type === 'THEN') {
      const cond = body.slice(curCondStart, m.index).trim();
      const nextMarker = markers[mIdx + 1];
      const blockEnd = nextMarker ? nextMarker.index : body.length;
      branches.push({ cond, code: body.slice(m.end, blockEnd).trim() });
    } else if (m.type === 'ELSIF') {
      curCondStart = m.end;
    } else if (m.type === 'ELSE') {
      branches.push({ cond: null, code: body.slice(m.end).trim() });
      break;
    }
  }

  for (const br of branches) {
    if (br.cond === null || (await evalPlsqlExpr(br.cond, ctx))) {
      await execStatementList(splitBodyStatements(br.code), ctx);
      return;
    }
  }
};

const execBlockBody = async (beginBody, ctx) => {
  const { execPart, excPart } = splitBeginAndException(beginBody);
  try {
    await execStatementList(splitBodyStatements(execPart), ctx);
  } catch (err) {
    if (err && (err.signal === 'RETURN' || err.signal === 'EXIT')) throw err;
    if (!excPart) throw err;

    ctx.lastError = err;
    // Match WHEN <type> THEN ... blocks
    const whenRegex = /WHEN\s+([A-Za-z0-9_$\sOR]+?)\s+THEN\s+([\s\S]+?)(?=(?:\bWHEN\b|$))/gi;
    let matched = false;
    let m;
    while ((m = whenRegex.exec(excPart)) !== null) {
      const types = m[1].toUpperCase().split(/\s+OR\s+/).map((t) => t.trim());
      if (types.includes('OTHERS') || (err.plsqlType && types.includes(err.plsqlType))) {
        await execStatementList(splitBodyStatements(m[2]), ctx);
        matched = true;
        break;
      }
    }
    if (!matched) throw err;
  }
};

const execAnonBlock = async (blockText, ctx) => {
  let text = blockText.replace(/\s*\/\s*$/, '').trim();
  const declMatch = text.match(/^DECLARE\b([\s\S]*?)\bBEGIN\b([\s\S]*)\bEND\s*(?:[A-Za-z_][A-Za-z0-9_$]*)?\s*;?$/i);
  if (declMatch) {
    await parseDeclarations(declMatch[1].trim(), ctx);
    await execBlockBody(declMatch[2].trim(), ctx);
    return;
  }
  const beginMatch = text.match(/^BEGIN\b([\s\S]*)\bEND\s*(?:[A-Za-z_][A-Za-z0-9_$]*)?\s*;?$/i);
  if (beginMatch) {
    await execBlockBody(beginMatch[1].trim(), ctx);
  }
};

const registerRoutine = (routineText, ctx) => {
  const clean = routineText.replace(/\s*\/\s*$/, '').trim();
  const m = clean.match(
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(PROCEDURE|FUNCTION)\s+([A-Za-z_][A-Za-z0-9_$]*)\s*(?:\(([\s\S]*?)\))?\s*(?:RETURN\s+[A-Za-z0-9_()% ]+\s*)?(?:IS|AS)\b([\s\S]*?)\bBEGIN\b([\s\S]*)\bEND\s*(?:[A-Za-z_][A-Za-z0-9_$]*)?\s*;?$/i
  );
  if (!m) {
    throw new Error('Syntax Error in CREATE PROCEDURE / FUNCTION definition.');
  }
  const kind = m[1].toUpperCase();
  const name = m[2];
  const rawParams = (m[3] || '').trim();
  const params = rawParams
    ? splitTopLevelArgs(rawParams, ',').map((p) => p.trim().split(/\s+/)[0])
    : [];
  ctx.routines[name.toLowerCase()] = {
    kind,
    name,
    params,
    declSection: m[4].trim(),
    bodySection: m[5].trim(),
  };
  return `${kind === 'PROCEDURE' ? 'Procedure' : 'Function'} ${name} compiled successfully.`;
};

/**
 * Execute PL/SQL + SQL script in an isolated in-memory database
 */
export const executePlsql = async (code = '', timeoutMs = 10000, { forcePython = false, dbPath = ':memory:', resetDb = false } = {}) => {
  const startTime = Date.now();
  let db = null;
  try {
    db = await createInMemorySqlDb(forcePython, { dbPath, resetDb });
    // Provide Oracle DUAL table automatically
    await db.exec("CREATE TABLE IF NOT EXISTS DUAL (DUMMY TEXT); INSERT INTO DUAL VALUES ('X');");

    const ctx = {
      db,
      outputs: [],
      lineBuffer: '',
      routines: {},
      vars: {},
      cursors: {},
      lastRowCount: 0,
      lastError: null,
      iterations: { count: 0 },
    };

    const units = splitPlsqlUnits(code);
    for (const unit of units) {
      if (Date.now() - startTime > timeoutMs) {
        throw new Error(`PL/SQL execution exceeded timeout (${timeoutMs}ms).`);
      }

      if (unit.type === 'plsql_routine') {
        const msg = registerRoutine(unit.text, ctx);
        ctx.outputs.push(msg);
      } else if (unit.type === 'plsql_block') {
        await execAnonBlock(unit.text, ctx);
        if (ctx.lineBuffer) {
          ctx.outputs.push(ctx.lineBuffer);
          ctx.lineBuffer = '';
        }
      } else if (unit.type === 'plsql_do') {
        const doMatch = unit.text.match(/\$\$([\s\S]*)\$\$/);
        if (doMatch) {
          await execAnonBlock(doMatch[1].trim(), ctx);
          if (ctx.lineBuffer) {
            ctx.outputs.push(ctx.lineBuffer);
            ctx.lineBuffer = '';
          }
        }
      } else if (unit.type === 'plsql_exec') {
        const callExpr = unit.text.replace(/^(?:EXEC|EXECUTE|CALL)\s+/i, '').trim();
        await execStatementList([callExpr], ctx);
        if (ctx.lineBuffer) {
          ctx.outputs.push(ctx.lineBuffer);
          ctx.lineBuffer = '';
        }
      } else if (unit.type === 'sql') {
        const stmt = normalizeSqlForSqlite(unit.text);
        if (/^\s*(?:CREATE\s+DATABASE|DROP\s+DATABASE|USE\s+|SET\s+)/i.test(stmt)) {
          ctx.outputs.push(`Statement acknowledged: ${unit.text.slice(0, 60)}`);
        } else if (/^\s*(SELECT|PRAGMA|EXPLAIN|WITH)\b/i.test(stmt)) {
          const results = await db.all(stmt);
          if (results && results.length > 0) {
            const headers = Object.keys(results[0]);
            const headerLine = headers.join(' | ');
            const sepLine = headers.map((h) => '-'.repeat(Math.max(h.length, 6))).join('-+-');
            const rowLines = results.map((row) =>
              headers.map((h) => String(row[h] !== null && row[h] !== undefined ? row[h] : 'NULL')).join(' | ')
            );
            ctx.outputs.push(
              `Query: ${unit.text}\n${headerLine}\n${sepLine}\n${rowLines.join('\n')}\n(${results.length} rows returned)\n`
            );
          } else {
            ctx.outputs.push(`Query: ${unit.text}\n(0 rows returned)\n`);
          }
        } else {
          await db.exec(stmt);
          ctx.outputs.push(`Statement executed successfully: ${unit.text.slice(0, 60)}${unit.text.length > 60 ? '...' : ''}`);
        }
      }
    }

    const elapsed = Date.now() - startTime;
    const finalStdout =
      ctx.outputs.length > 0
        ? ctx.outputs.join('\n') + `\n\nPL/SQL procedure successfully completed in ${elapsed}ms.`
        : `PL/SQL block executed cleanly in ${elapsed}ms.`;

    return {
      success: true,
      stdout: finalStdout,
      stderr: '',
      executionTimeMs: elapsed,
      exitCode: 0,
      detectedLanguage: 'PL/SQL',
    };
  } catch (err) {
    const elapsed = Date.now() - startTime;
    return {
      success: false,
      stdout: '',
      stderr: `PL/SQL Execution Error: ${err.message}`,
      executionTimeMs: elapsed,
      exitCode: 1,
      detectedLanguage: 'PL/SQL',
    };
  } finally {
    try {
      await db?.close();
    } catch (_) {}
  }
};
