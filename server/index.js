import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { Client, types } from 'pg';
import fs from 'fs/promises';
import fsSync from 'fs';
import https from 'https';
import path from 'path';
import crypto from 'crypto';
import {
  buildLabelBuffer,
  queryTscNetworkStatus,
  sendToNetworkTsc,
  NetworkPrinterSession,
  PrinterNotReadyError,
  listWindowsPrinters,
  sendToWindowsRawPrinter
} from './tscPrinter.js';


// Override default pg type parsers to prevent timezone conversion on dates and timestamps
types.setTypeParser(1082, (val) => val); // date
types.setTypeParser(1114, (val) => val); // timestamp without time zone
types.setTypeParser(1184, (val) => val); // timestamp with time zone

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const validateDateField = (field) => ['production_date', 'dtime_ins'].includes(field);
const escapeIdentifier = (name) => `"${String(name).replace(/"/g, '""')}"`;

async function getTableColumns(client, tableName) {
  if (!['codes', 'printable_codes'].includes(tableName)) {
    throw new Error(`Unsupported table: ${tableName}`);
  }
  const result = await client.query(`
    SELECT a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS data_type
    FROM pg_attribute a
    WHERE a.attrelid = $1::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
    ORDER BY a.attnum;
  `, [tableName]);
  return result.rows.map(r => ({
    name: r.column_name,
    dataType: r.data_type
  }));
}

async function getCodesTableColumns(client) {
  return getTableColumns(client, 'codes');
}

const AGGREGATION_HIERARCHY = ['sscc1', 'sscc', 'grcode'];

async function getAggregationSchema(client) {
  const cols = await getCodesTableColumns(client);
  const colSet = new Set(cols.map(c => c.name));
  const levels = AGGREGATION_HIERARCHY.filter(lvl => colSet.has(lvl));
  return { levels, colSet };
}

function buildCodesWhere({ selectedGtin, startDate, endDate, dateField, status }) {
  const params = [];
  let where = '';

  if (startDate && dateField) {
    if (endDate) {
      params.push(startDate);
      where += `${dateField}::date >= $${params.length}`;
      params.push(endDate);
      where += ` AND ${dateField}::date <= $${params.length}`;
    } else {
      params.push(startDate);
      where += `${dateField}::date = $${params.length}`;
    }
  } else {
    where = '1=1';
  }

  if (selectedGtin && selectedGtin !== 'all') {
    params.push(`%${selectedGtin}%`);
    where = `code LIKE $${params.length} AND ` + where;
  }

  if (status && status !== 'all') {
    params.push(status);
    where = `status = $${params.length} AND ` + where;
  }

  return { where, params };
}

function nonEmptyExpr(col) {
  const id = escapeIdentifier(col);
  return `NULLIF(TRIM(COALESCE(${id}::text, '')), '')`;
}

function stripControlChars(str) {
  return String(str || '').replace(/^\]d2|^\]C1/i, '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

function strippedExpr(col) {
  return `REGEXP_REPLACE(${nonEmptyExpr(col)}, E'[\\\\x00-\\\\x1F\\\\x7F]', '', 'g')`;
}

async function fetchAggregationStats(client, where, params, levels) {
  if (!levels || levels.length === 0) {
    return { levels: [], stats: [], unaggregatedCount: 0 };
  }

  const selectParts = levels.map(lvl => {
    const expr = nonEmptyExpr(lvl);
    return `COUNT(DISTINCT ${expr})::int AS ${escapeIdentifier(lvl + '_distinct')}, COUNT(*) FILTER (WHERE ${expr} IS NOT NULL)::int AS ${escapeIdentifier(lvl + '_items')}`;
  });
  const unaggCondition = levels.map(lvl => `${nonEmptyExpr(lvl)} IS NULL`).join(' AND ');
  selectParts.push(`COUNT(*) FILTER (WHERE ${unaggCondition})::int AS unaggregated_count`);

  const sql = `SELECT ${selectParts.join(', ')} FROM codes WHERE ${where};`;
  const res = await client.query(sql, params);
  const row = res.rows[0] || {};

  const stats = levels.map(lvl => ({
    level: lvl,
    distinctCount: Number(row[`${lvl}_distinct`] || 0),
    itemsCount: Number(row[`${lvl}_items`] || 0)
  }));

  return {
    levels,
    stats,
    unaggregatedCount: Number(row.unaggregated_count || 0)
  };
}

// Helper to connect to Postgres with IPv6 -> IPv4 fallback on certain errors
async function connectWithFallback(connection) {
  const makeClient = (conn) => new Client(conn);
  try {
    const client = makeClient(connection);
    await client.connect();
    return client;
  } catch (err) {
    logToFile('DB connect failed: ' + (err && err.code ? err.code : '') + ' ' + (err && err.message ? err.message : err));
    // Try IPv4 fallback on common network/access errors
    if (err && (err.code === 'EACCES' || err.code === 'ECONNREFUSED' || err.code === 'ENETUNREACH')) {
      try {
        if (typeof connection === 'string') {
          const fallback = connection.replace('host=::1', 'host=127.0.0.1').replace('host=localhost', 'host=127.0.0.1');
          const client2 = makeClient(fallback);
          await client2.connect();
          logToFile('DB connect fallback success to 127.0.0.1 (string)');
          return client2;
        } else if (typeof connection === 'object') {
          const conn2 = { ...connection, host: '127.0.0.1' };
          const client2 = makeClient(conn2);
          await client2.connect();
          logToFile('DB connect fallback success to 127.0.0.1 (object)');
          return client2;
        }
      } catch (err2) {
        logToFile('DB connect fallback failed: ' + (err2 && err2.code ? err2.code : '') + ' ' + (err2 && err2.message ? err2.message : err2));
        // rethrow original error to keep behavior deterministic
        throw err;
      }
    }
    throw err;
  }
}

// Determine settings file path and dist path in a portable way
import os from 'os';
import { exec } from 'child_process';
const isPkg = typeof process.pkg !== 'undefined';
const exeDir = isPkg ? path.dirname(process.execPath) : process.cwd();
const embeddedSettings = path.join(exeDir, 'settings.json');
const appDataDir = process.env.APPDATA || path.join(os.homedir(), '.config');
const appSettingsDir = path.join(appDataDir, 'markview');
const defaultSettingsFile = path.join(appSettingsDir, 'settings.json');
const SETTINGS_FILE = process.env.SETTINGS_FILE || (fsSync.existsSync(embeddedSettings) ? embeddedSettings : defaultSettingsFile);
// When in pkg, __dirname points to the snapshot root (where dist is bundled).
// In development, we use process.cwd()/dist or ../dist depending on how it's run.
const DIST_PATH = isPkg ? path.join(__dirname, '..', 'dist') : path.resolve(process.cwd(), 'dist');
const SETTINGS_TARGETS = [...new Set([embeddedSettings, defaultSettingsFile].filter(Boolean))];

const DEFAULT_SETTINGS = Object.freeze({ connections: [], products: [], fieldLabels: {}, labelTemplates: [], printers: [] });
let settingsCache = { connections: [], products: [], fieldLabels: {}, labelTemplates: [], printers: [] };
let settingsCacheLoaded = false;

function normalizeSettings(data) {
  if (!data || typeof data !== 'object') {
    return { connections: [], products: [], fieldLabels: {}, labelTemplates: [], printers: [] };
  }

  const normalized = {
    connections: Array.isArray(data.connections) ? data.connections : [],
    products: Array.isArray(data.products)
      ? data.products.map(p => ({
          id: p.id || crypto.randomUUID(),
          name: p.name || '',
          gtin: p.gtin || ''
        }))
      : [],
    fieldLabels: (data.fieldLabels && typeof data.fieldLabels === 'object') ? data.fieldLabels : {},
    labelTemplates: Array.isArray(data.labelTemplates) ? data.labelTemplates : [],
    printers: Array.isArray(data.printers) ? data.printers : []
  };

  return normalized;
}

async function removeIfExists(filePath) {
  try {
    await fs.rm(filePath, { force: true });
  } catch (err) {
    logToFile(`Failed removing ${filePath}: ${err?.code || err?.message || err}`);
  }
}

async function safeWriteJson(target, json) {
  const dir = path.dirname(target);
  const tmpPath = `${target}.tmp`;
  const bakPath = `${target}.bak`;

  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(tmpPath, json, 'utf-8');

  try {
    if (fsSync.existsSync(bakPath)) {
      await fs.rm(bakPath, { force: true });
    }
  } catch (err) {
    logToFile(`Failed to clear backup before write ${bakPath}: ${err?.code || err?.message || err}`);
  }

  try {
    if (fsSync.existsSync(target)) {
      await fs.rename(target, bakPath);
    }
  } catch (err) {
    await removeIfExists(tmpPath);
    throw err;
  }

  try {
    await fs.rename(tmpPath, target);
  } catch (err) {
    // Attempt to restore from backup on failure and rethrow
    try {
      if (fsSync.existsSync(bakPath)) {
        await fs.rename(bakPath, target);
      }
    } catch (restoreErr) {
      logToFile(`Failed to restore backup for ${target}: ${restoreErr?.code || restoreErr?.message || restoreErr}`);
    }
    await removeIfExists(tmpPath);
    throw err;
  }

  await removeIfExists(bakPath);
}

async function repairSettingsArtifacts(target) {
  const tmpPath = `${target}.tmp`;
  const bakPath = `${target}.bak`;

  try {
    if (fsSync.existsSync(tmpPath)) {
      if (!fsSync.existsSync(target)) {
        await fs.rename(tmpPath, target);
      } else {
        await fs.rm(tmpPath, { force: true });
      }
    }
  } catch (err) {
    logToFile(`Failed to process tmp artifact for ${target}: ${err?.code || err?.message || err}`);
  }

  try {
    if (fsSync.existsSync(bakPath)) {
      if (!fsSync.existsSync(target)) {
        await fs.rename(bakPath, target);
      } else {
        await fs.rm(bakPath, { force: true });
      }
    }
  } catch (err) {
    logToFile(`Failed to process backup artifact for ${target}: ${err?.code || err?.message || err}`);
  }
}

async function writeSettingsToTargets(payload) {
  const json = JSON.stringify(payload, null, 2);
  let primaryPath = null;
  const attempts = [];
  const failedTargets = [];

  for (const target of SETTINGS_TARGETS) {
    try {
      await safeWriteJson(target, json);
      logToFile(`Settings persisted to ${target} (conns=${payload?.connections?.length ?? 0}, prods=${payload?.products?.length ?? 0}, labels=${Object.keys(payload?.fieldLabels ?? {}).length})`);
      if (!primaryPath) primaryPath = target;
      attempts.push({ path: target, ok: true });
    } catch (err) {
      attempts.push({ path: target, ok: false, error: err?.code || err?.message || String(err) });
      logToFile(`Settings write failure for ${target}: ${err?.code || err?.message || err}`);
      failedTargets.push(target);
    }
  }

  if (!primaryPath) {
    const error = new Error('Failed to persist settings');
    error.attempts = attempts;
    throw error;
  }

  if (failedTargets.length > 0) {
    logToFile('Settings write warnings: ' + JSON.stringify(attempts.filter(entry => !entry.ok)));
    try {
      const data = await fs.readFile(primaryPath, 'utf-8');
      for (const target of failedTargets) {
        if (target === primaryPath) continue;
        try {
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, data, 'utf-8');
          logToFile(`Fallback write succeeded for ${target}`);
        } catch (err) {
          logToFile(`Fallback write failed for ${target}: ${err?.code || err?.message || err}`);
        }
      }
    } catch (err) {
      logToFile('Fallback replication failed: ' + (err?.code || err?.message || err));
    }
  }

  return { path: primaryPath, attempts };
}

async function syncEmbeddedSettings(data, sourcePath) {
  if (!embeddedSettings || sourcePath === embeddedSettings) return;
  try {
    await fs.mkdir(path.dirname(embeddedSettings), { recursive: true });
    await fs.writeFile(embeddedSettings, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    logToFile(`Embedded settings sync failed from ${sourcePath}: ${err?.code || err?.message || err}`);
  }
}

async function loadSettingsFromTargets() {
  for (const target of SETTINGS_TARGETS) {
    await repairSettingsArtifacts(target);
  }

  const existing = SETTINGS_TARGETS.filter((target) => {
    try { return fsSync.existsSync(target); } catch { return false; }
  });
  if (existing.length === 0) return null;

  let selectedPath = null;
  let selectedMtime = -Infinity;

  for (const target of existing) {
    try {
      const stat = fsSync.statSync(target);
      if (stat.mtimeMs >= selectedMtime) {
        selectedMtime = stat.mtimeMs;
        selectedPath = target;
      }
    } catch (err) {
      logToFile(`Failed to stat settings file ${target}: ${err?.code || err?.message || err}`);
    }
  }

  if (!selectedPath) return null;

  const raw = await fs.readFile(selectedPath, 'utf-8');
  const data = JSON.parse(raw);

  await syncEmbeddedSettings(data, selectedPath);

  logToFile(`Settings loaded from ${selectedPath} (conns=${data?.connections?.length}, prods=${data?.products?.length}, labels=${Object.keys(data?.fieldLabels ?? {}).length})`);

  return { data: normalizeSettings(data), path: selectedPath };
}

async function refreshSettingsCache() {
  try {
    const loaded = await loadSettingsFromTargets();
    if (loaded) {
      settingsCache = loaded.data;
      settingsCacheLoaded = true;
      return loaded;
    }
  } catch (err) {
    logToFile('refreshSettingsCache error: ' + (err?.stack || err));
  }
  settingsCache = { ...DEFAULT_SETTINGS };
  settingsCacheLoaded = true;
  return null;
}

function getCachedSettings() {
  if (!settingsCacheLoaded) {
    return { ...DEFAULT_SETTINGS };
  }
  return {
    connections: Array.isArray(settingsCache.connections) ? [...settingsCache.connections] : [],
    products: Array.isArray(settingsCache.products) ? [...settingsCache.products] : [],
    fieldLabels: (settingsCache.fieldLabels && typeof settingsCache.fieldLabels === 'object') ? { ...settingsCache.fieldLabels } : {},
    labelTemplates: Array.isArray(settingsCache.labelTemplates) ? [...settingsCache.labelTemplates] : [],
    printers: Array.isArray(settingsCache.printers) ? [...settingsCache.printers] : []
  };
}

// Logging helper: write startup and error info to a log next to the exe (helps debugging packaged exe)
const LOG_PATH = path.join(exeDir, 'markview.log');
function logToFile(msg) {
  try { fsSync.appendFileSync(LOG_PATH, `${new Date().toISOString()} - ${msg}\n`); } catch (e) { /* best-effort only */ }
}

function killExistingExeInstances() {
  if (!isPkg || process.platform !== 'win32') return;
  try {
    const cp = require('child_process');
    const exeNames = ['markview.exe', 'postgres-tool.exe'];
    for (const name of exeNames) {
      const result = cp.spawnSync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf-8'
      });
      if (result.error) continue;
      const output = (result.stdout || '').trim();
      if (!output) continue;
      const lines = output.split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        const parts = line.split('","').map(segment => segment.replace(/^"|"$/g, '').trim());
        if (parts.length < 2) continue;
        const pid = Number(parts[1]);
        if (!Number.isFinite(pid) || pid === process.pid) continue;
        try {
          cp.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
          logToFile(`Terminated existing ${name} pid=${pid}`);
        } catch (killErr) {
          logToFile(`Failed to terminate ${name} pid=${pid}: ${killErr?.message || killErr}`);
        }
      }
    }
  } catch (err) {
    logToFile('killExistingExeInstances error: ' + (err?.message || err));
  }
}
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception', err);
  logToFile('Uncaught exception: ' + (err && err.stack ? err.stack : err));
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection', reason);
  logToFile('Unhandled rejection: ' + (reason && reason.stack ? reason.stack : reason));
});

// Simple cross-platform browser opener without external deps
function openBrowser(url) {
  const plat = process.platform;
  try {
    if (plat === 'win32') exec(`start "" "${url.replace(/"/g, '\\"')}"`);
    else if (plat === 'darwin') exec(`open "${url.replace(/"/g, '\\"')}"`);
    else exec(`xdg-open "${url.replace(/"/g, '\\"')}"`);
  } catch (e) {
    console.warn('openBrowser failed:', e?.message || e);
    logToFile('openBrowser failed: ' + (e && e.stack ? e.stack : e));
  }
}

// --- Daemonize behavior: when the EXE is double-clicked on Windows we spawn
// a detached background child (with --child) and exit the parent so the user
// doesn't see a long-running console window. The child writes a PID file so
// users can stop it later.
try {
  killExistingExeInstances();
  if (process.platform === 'win32' && !process.argv.includes('--child')) {
    const cp = require('child_process');
    const spawnArgs = process.argv.slice(1).concat(['--child']);
    try {
      const child = cp.spawn(process.execPath, spawnArgs, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();
      try { fsSync.writeFileSync(path.join(exeDir, 'markview.pid'), String(child.pid)); } catch (e) { logToFile('Cannot write pid file: ' + e); }
      logToFile('Spawned background child pid=' + child.pid);
      // Parent exits immediately (no server started here)
      process.exit(0);
    } catch (spawnErr) {
      logToFile('Daemon spawn failed: ' + (spawnErr && spawnErr.stack ? spawnErr.stack : spawnErr));
      // fall through and continue in the current process (useful for debugging)
    }
  }
} catch (e) {
  logToFile('Daemon wrapper top-level error: ' + e);
}

// If this is the child, write the pidfile and ensure it's removed on exit
if (process.argv.includes('--child')) {
  try { fsSync.writeFileSync(path.join(exeDir, 'markview.pid'), String(process.pid)); } catch (e) { logToFile('Cannot write pid file: ' + e); }
  process.on('exit', () => {
    try { fsSync.rmSync(path.join(exeDir, 'markview.pid')); } catch (e) { /* ignore */ }
  });
}

// Serve static front-end if built into a dist folder
try {
  if (fsSync.existsSync(DIST_PATH)) {
    app.use(express.static(DIST_PATH));
    app.get('*', (req, res, next) => {
      if (req.path && req.path.toLowerCase().startsWith('/api/')) {
        return next();
      }
      res.sendFile(path.join(DIST_PATH, 'index.html'));
    });
  }
} catch (err) {
  console.warn('Static assets not found or could not be served:', err?.message || err);
}

app.post('/api/summary', async (req, res) => {
  const { connection, selectedGtin, startDate, endDate, dateField, status } = req.body;
  if (!connection || !startDate || !dateField) return res.status(400).send('Missing parameters');
  if (!validateDateField(dateField)) return res.status(400).send('Invalid dateField');

  const params = [];
  let where = '';

  // Build date filters: if endDate provided, use range inclusive; otherwise match single date exactly
  if (endDate) {
    params.push(startDate);
    where += `${dateField}::date >= $${params.length}`;

    params.push(endDate);
    where += ` AND ${dateField}::date <= $${params.length}`;
  } else {
    params.push(startDate);
    where += `${dateField}::date = $${params.length}`;
  }

  // Optional code filter when selecting a specific GTIN
  if (selectedGtin && selectedGtin !== 'all') {
    params.push(`%${selectedGtin}%`);
    where = `code LIKE $${params.length} AND ` + where;
  }

  // Filter by status if provided and not 'all'
  if (status && status !== 'all') {
    params.push(status);
    where = `status = $${params.length} AND ` + where;
  }

  try {
    const client = await connectWithFallback(connection);

    // 1) counts grouped by extracted GTIN but only for rows where code starts with '01046' (as requested)
    const paramsGtin = params.slice();
    // we will add a constant pattern param for the prefix
    paramsGtin.push(`01046%`);
    const sqlGtin = `SELECT SUBSTRING(code FROM '01([0-9]{14})') AS gtin, COUNT(*)::int AS count FROM codes WHERE ${where} AND code LIKE $${paramsGtin.length} AND SUBSTRING(code FROM '01([0-9]{14})') IS NOT NULL GROUP BY SUBSTRING(code FROM '01([0-9]{14})') ORDER BY count DESC;`;
    const gtinResult = await client.query(sqlGtin, paramsGtin);

    // 2) total rows in the range (all codes, regardless of prefix)
    const sqlTotal = `SELECT COUNT(*)::int AS total FROM codes WHERE ${where};`;
    const totalResult = await client.query(sqlTotal, params);
    const totalCount = totalResult.rows[0] ? Number(totalResult.rows[0].total) : 0;

    // 3) count of codes that start with '01046' (exact prefix match at start of code)
    const paramsPrefix = params.slice();
    paramsPrefix.push(`01046%`);
    const sqlPrefix = `SELECT COUNT(*)::int AS prefixCount FROM codes WHERE ${where} AND code LIKE $${paramsPrefix.length};`;
    const prefixResult = await client.query(sqlPrefix, paramsPrefix);
    const prefixCount = prefixResult.rows[0] ? Number(prefixResult.rows[0].prefixcount) : 0;

    // non-prefix (suspect) count = total - prefix
    const nonPrefixCount = Math.max(0, totalCount - prefixCount);

    // 4) aggregation summary (best-effort; does not fail summary if columns differ)
    let aggregation = null;
    try {
      const { levels } = await getAggregationSchema(client);
      if (levels.length > 0) {
        aggregation = await fetchAggregationStats(client, where, params, levels);
      }
    } catch (aggErr) {
      console.warn('[/api/summary] Aggregation stats skipped:', aggErr?.message || aggErr);
    }

    await client.end();

    res.json({ rows: gtinResult.rows, totalCount, prefixCount, nonPrefixCount, aggregation });
  } catch (err) {
    console.error('Query error', err);
    res.status(500).send(err?.message || 'Query error');
  }
});

app.post('/api/print-summary', async (req, res) => {
  const { connection, selectedGtin, expirationDays } = req.body;
  if (!connection) return res.status(400).send('Missing parameters');

  const params = [];
  let where = 'status = 0';

  if (selectedGtin && selectedGtin !== 'all') {
    params.push(`%${selectedGtin}%`);
    where += ` AND code LIKE $${params.length}`;
  }

  // Filter out codes older than expirationDays
  if (expirationDays && !isNaN(expirationDays) && Number(expirationDays) > 0) {
    params.push(Number(expirationDays));
    where += ` AND dtime_ins >= NOW() - ($${params.length} * INTERVAL '1 day')`;
  }

  try {
    const client = await connectWithFallback(connection);

    // Filter printable_codes with status = 0
    // Group by extracted GTIN from code where it starts with '01' followed by 14 digits
    const paramsGtin = params.slice();
    paramsGtin.push(`01046%`);
    const sqlGtin = `SELECT SUBSTRING(code FROM '01([0-9]{14})') AS gtin, COUNT(*)::int AS count FROM printable_codes WHERE ${where} AND code LIKE $${paramsGtin.length} AND SUBSTRING(code FROM '01([0-9]{14})') IS NOT NULL GROUP BY SUBSTRING(code FROM '01([0-9]{14})') ORDER BY count DESC;`;
    const gtinResult = await client.query(sqlGtin, paramsGtin);

    // Total unprinted codes in the table matching the filters
    const sqlTotal = `SELECT COUNT(*)::int AS total FROM printable_codes WHERE ${where};`;
    const totalResult = await client.query(sqlTotal, params);
    const totalCount = totalResult.rows[0] ? Number(totalResult.rows[0].total) : 0;

    await client.end();

    res.json({ rows: gtinResult.rows, totalCount });
  } catch (err) {
    console.error('Print summary query error', err);
    res.status(500).send(err?.message || 'Print summary query error');
  }
});

app.post('/api/print-search', async (req, res) => {
  const { connection, query, selectedGtin } = req.body;
  const trimmed = typeof query === 'string' ? query.trim() : '';
  if (!connection || !trimmed) return res.status(400).send('Missing connection or query');

  const cleanTrimmed = stripControlChars(trimmed);
  let client;

  const queryTable = async (tableName, limit) => {
    const cols = await getTableColumns(client, tableName);
    const colSet = new Set(cols.map(c => c.name));
    const desiredCols = ['id', 'code', 'status', 'dtime_ins', 'dtime_status', 'dtime_print', 'production_date'];
    const selectCols = desiredCols.filter(c => colSet.has(c)).map(escapeIdentifier);
    if (selectCols.length === 0) return [];

    const orderBy = colSet.has('id') ? 'ORDER BY id DESC' : (colSet.has('dtime_ins') ? 'ORDER BY dtime_ins DESC' : '');
    const gtinFilter = selectedGtin && selectedGtin !== 'all' ? ` AND code LIKE $${2}` : '';
    const baseParams = gtinFilter ? [trimmed, `%${selectedGtin}%`] : [trimmed];

    // 1) Exact match
    let sql = `SELECT ${selectCols.join(', ')} FROM ${tableName} WHERE code = $1${gtinFilter} ${orderBy} LIMIT ${limit};`;
    let r = await client.query(sql, baseParams);
    if (r.rows.length > 0) return r.rows;

    // 2) Exact match ignoring control characters (GS)
    if (cleanTrimmed) {
      const cleanParams = gtinFilter ? [cleanTrimmed, `%${selectedGtin}%`] : [cleanTrimmed];
      sql = `SELECT ${selectCols.join(', ')} FROM ${tableName} WHERE ${strippedExpr('code')} = $1${gtinFilter} ${orderBy} LIMIT ${limit};`;
      r = await client.query(sql, cleanParams);
      if (r.rows.length > 0) return r.rows;

      // 3) Partial match
      const likeParams = gtinFilter ? [`%${cleanTrimmed}%`, `%${selectedGtin}%`] : [`%${cleanTrimmed}%`];
      sql = `SELECT ${selectCols.join(', ')} FROM ${tableName} WHERE (code LIKE $1 OR ${strippedExpr('code')} ILIKE $1)${gtinFilter} ${orderBy} LIMIT ${limit};`;
      r = await client.query(sql, likeParams);
      return r.rows;
    }

    return [];
  };

  try {
    client = await connectWithFallback(connection);

    let records = await queryTable('printable_codes', 100);
    let source = 'printable_codes';

    if (records.length === 0) {
      try {
        const codesRecords = await queryTable('codes', 50);
        if (codesRecords.length > 0) {
          records = codesRecords;
          source = 'codes';
        }
      } catch {
        // ignore if codes table does not exist
      }
    }

    await client.end();
    res.json({ records, source });
  } catch (err) {
    if (client) {
      try { await client.end(); } catch {}
    }
    console.error('[/api/print-search] Error:', err);
    res.status(500).send(err?.message || 'Print search error');
  }
});

// --- TSC Label Printing & Print Jobs ---
const printJobs = new Map();

async function dispatchToPrinter(printer, tsplBuffer, checkNetworkStatus = false) {
  if (!printer || !printer.type) {
    throw new Error('Не выбран принтер');
  }
  if (printer.type === 'network') {
    if (!printer.host) throw new Error('Не указан IP-адрес сетевого принтера');
    const port = Number(printer.port) || 9100;
    if (checkNetworkStatus) {
      const st = await queryTscNetworkStatus(printer.host, port, 1500, printer.language || 'tspl');
      if (!st.ok) {
        throw new Error(`Принтер не готов: ${st.message}`);
      }
    }
    await sendToNetworkTsc(printer.host, port, tsplBuffer);
  } else if (printer.type === 'windows') {
    if (!printer.windowsPrinterName) throw new Error('Не выбран принтер Windows');
    await sendToWindowsRawPrinter(printer.windowsPrinterName, tsplBuffer);
  } else {
    throw new Error(`Неизвестный тип принтера: ${printer.type}`);
  }
}

app.get('/api/printers/windows', async (_, res) => {
  try {
    const printers = await listWindowsPrinters();
    res.json({ printers });
  } catch (err) {
    console.error('[/api/printers/windows] Error:', err);
    res.status(500).send(err?.message || 'Failed to list Windows printers');
  }
});

app.post('/api/printers/test', async (req, res) => {
  const { printer } = req.body;
  if (!printer) return res.status(400).send('Missing printer');
  try {
    if (printer.type === 'network') {
      if (!printer.host) return res.status(400).send('Укажите IP-адрес принтера');
      const status = await queryTscNetworkStatus(printer.host, Number(printer.port) || 9100, 2500, printer.language || 'tspl');
      return res.json(status);
    }
    if (printer.type === 'windows') {
      const list = await listWindowsPrinters();
      const found = list.includes(printer.windowsPrinterName);
      return res.json({
        ok: found,
        message: found ? `Принтер "${printer.windowsPrinterName}" найден в Windows` : `Принтер "${printer.windowsPrinterName}" не найден`
      });
    }
    return res.status(400).send('Неизвестный тип принтера');
  } catch (err) {
    res.status(500).send(err?.message || 'Printer check failed');
  }
});

app.post('/api/print-jobs/test-label', async (req, res) => {
  const { printer, template, bitmaps, sampleCode } = req.body;
  if (!printer || !template) return res.status(400).send('Missing printer or template');
  try {
    const code = sampleCode || '0104607000001122215TestCode\u001D91EE11\u001D92dGVzdA==';
    const labelBuf = buildLabelBuffer({ printer, template, code, bitmaps: Array.isArray(bitmaps) ? bitmaps : [] });
    await dispatchToPrinter(printer, labelBuf, true);
    res.json({ ok: true });
  } catch (err) {
    console.error('[/api/print-jobs/test-label] Error:', err);
    res.status(500).send(err?.message || 'Test label print failed');
  }
});

app.post('/api/print-jobs/reprint', async (req, res) => {
  const { printer, template, bitmaps, code, connection, recordId, source } = req.body;
  if (!printer || !template || !code) {
    return res.status(400).send('Missing printer, template, or code');
  }
  let client;
  try {
    const labelBuf = buildLabelBuffer({
      printer,
      template,
      code,
      bitmaps: Array.isArray(bitmaps) ? bitmaps : []
    });
    await dispatchToPrinter(printer, labelBuf, true);

    if (connection && recordId && source === 'printable_codes') {
      client = await connectWithFallback(connection);
      const cols = await getTableColumns(client, 'printable_codes');
      const colSet = new Set(cols.map(c => c.name));
      if (colSet.has('dtime_status')) {
        await client.query(
          'UPDATE printable_codes SET status = 1, dtime_status = NOW() WHERE id = $1;',
          [recordId]
        );
      } else {
        await client.query(
          'UPDATE printable_codes SET status = 1 WHERE id = $1;',
          [recordId]
        );
      }
      await client.end();
    }

    res.json({ ok: true });
  } catch (err) {
    if (client) {
      try { await client.end(); } catch {}
    }
    console.error('[/api/print-jobs/reprint] Error:', err);
    res.status(500).send(err?.message || 'Reprint failed');
  }
});

app.post('/api/print-jobs/start', async (req, res) => {
  const { connection, selectedGtin, expirationDays, quantity, printer, template, bitmaps } = req.body;
  const qty = Math.min(10000, Math.max(1, Number(quantity) || 0));
  if (!connection || !printer || !template || qty <= 0) {
    return res.status(400).send('Missing required print job parameters');
  }

  let client;
  try {
    client = await connectWithFallback(connection);
    const cols = await getTableColumns(client, 'printable_codes');
    const colSet = new Set(cols.map(c => c.name));
    const hasDtimeStatus = colSet.has('dtime_status');

    const params = [];
    let where = 'status = 0';
    if (selectedGtin && selectedGtin !== 'all') {
      params.push(`%${selectedGtin}%`);
      where += ` AND code LIKE $${params.length}`;
    }
    if (expirationDays && !isNaN(expirationDays) && Number(expirationDays) > 0) {
      params.push(Number(expirationDays));
      where += ` AND dtime_ins >= NOW() - ($${params.length} * INTERVAL '1 day')`;
    }
    params.push(qty);

    const orderCol = colSet.has('id') ? 'ORDER BY id ASC' : '';
    const selectRes = await client.query(
      `SELECT id, code FROM printable_codes WHERE ${where} ${orderCol} LIMIT $${params.length};`,
      params
    );

    const rows = selectRes.rows;
    if (rows.length === 0) {
      await client.end();
      return res.status(404).send('Нет нераспечатанных кодов (статус 0) по выбранным фильтрам');
    }

    const jobId = crypto.randomUUID();
    const job = {
      id: jobId,
      status: 'running',
      requested: qty,
      available: rows.length,
      printed: 0,
      lastCode: null,
      error: null,
      stopRequested: false
    };
    printJobs.set(jobId, job);

    // Keep only last 20 jobs in memory
    if (printJobs.size > 20) {
      const oldestKey = printJobs.keys().next().value;
      if (oldestKey && oldestKey !== jobId) printJobs.delete(oldestKey);
    }

    res.json({
      id: job.id,
      status: job.status,
      requested: job.requested,
      available: job.available,
      printed: job.printed
    });

    // Run per-label print loop in background, keeping a single TCP session for network printers
    (async () => {
      let netSession = null;
      try {
        const waitUntilPrinterReady = async (initialMessage) => {
          job.status = 'paused';
          job.error = initialMessage;
          while (!job.stopRequested) {
            await new Promise(r => setTimeout(r, 750));
            if (job.stopRequested) break;
            const st = await netSession.queryStatus();
            if (st.ok) {
              job.status = 'running';
              job.error = null;
              return true;
            }
            job.error = `Принтер не готов: ${st.message}`;
          }
          job.status = 'stopped';
          return false;
        };

        if (printer.type === 'network') {
          netSession = new NetworkPrinterSession(printer.host, printer.port || 9100, printer.language || 'tspl');
          await netSession.connect(5000);
          try {
            await netSession.checkReady();
          } catch (readyErr) {
            if (readyErr instanceof PrinterNotReadyError) {
              const resumed = await waitUntilPrinterReady(readyErr.message);
              if (!resumed) return;
            } else {
              throw readyErr;
            }
          }
        }

        let dbUpdateChain = Promise.resolve();
        const queueDbUpdate = (rowId) => {
          dbUpdateChain = dbUpdateChain.then(() => {
            if (hasDtimeStatus) {
              return client.query(
                'UPDATE printable_codes SET status = 1, dtime_status = NOW() WHERE id = $1 AND status = 0;',
                [rowId]
              );
            }
            return client.query(
              'UPDATE printable_codes SET status = 1 WHERE id = $1 AND status = 0;',
              [rowId]
            );
          });
        };

        for (let idx = 0; idx < rows.length; idx++) {
          const row = rows[idx];
          if (job.stopRequested) {
            job.status = 'stopped';
            break;
          }

          const labelBuf = buildLabelBuffer({
            printer,
            template,
            code: row.code,
            bitmaps: Array.isArray(bitmaps) ? bitmaps : []
          });

          if (netSession) {
            try {
              await netSession.sendLabel(labelBuf, idx);
            } catch (sendErr) {
              if (sendErr instanceof PrinterNotReadyError) {
                // Current label was already written to TCP stream before status check caught the pause/error.
                queueDbUpdate(row.id);
                job.printed += 1;
                job.lastCode = row.code;

                const resumed = await waitUntilPrinterReady(sendErr.message);
                if (!resumed) break;
                continue;
              }
              throw sendErr;
            }
          } else {
            await dispatchToPrinter(printer, labelBuf, false);
            await new Promise(r => setTimeout(r, 60));
          }

          queueDbUpdate(row.id);
          job.printed += 1;
          job.lastCode = row.code;
        }

        await dbUpdateChain;

        if (job.status === 'running') {
          job.status = 'completed';
        }
      } catch (loopErr) {
        job.status = 'error';
        job.error = loopErr instanceof Error ? loopErr.message : String(loopErr);
        logToFile(`Print job ${jobId} failed after ${job.printed} labels: ${job.error}`);
      } finally {
        try { await netSession?.close(); } catch {}
        try { await client.end(); } catch {}
      }
    })();
  } catch (err) {
    if (client) {
      try { await client.end(); } catch {}
    }
    console.error('[/api/print-jobs/start] Error:', err);
    res.status(500).send(err?.message || 'Failed to start print job');
  }
});

app.get('/api/print-jobs/:id', (req, res) => {
  const job = printJobs.get(req.params.id);
  if (!job) return res.status(404).send('Print job not found');
  res.json({
    id: job.id,
    status: job.status,
    requested: job.requested,
    available: job.available,
    printed: job.printed,
    lastCode: job.lastCode,
    error: job.error
  });
});

app.post('/api/print-jobs/:id/stop', (req, res) => {
  const job = printJobs.get(req.params.id);
  if (!job) return res.status(404).send('Print job not found');
  job.stopRequested = true;
  res.json({ ok: true });
});

app.post('/api/columns', async (req, res) => {
  const { connection } = req.body;
  if (!connection) return res.status(400).send('Missing connection');

  let client;
  try {
    client = await connectWithFallback(connection);
    const columns = await getCodesTableColumns(client);
    await client.end();
    res.json({ columns });
  } catch (err) {
    if (client) {
      try { await client.end(); } catch {}
    }
    console.error('Columns query error', err);
    res.status(500).send(err?.message || 'Columns query error');
  }
});

function getNextLevel(availableLevels, currentLevel) {
  const idx = availableLevels.indexOf(currentLevel);
  if (idx === -1) return 'code';
  if (idx + 1 < availableLevels.length) return availableLevels[idx + 1];
  return 'code';
}

function getDateColForLevel(colSet, level) {
  const candidate = `dtime_${level}`;
  if (colSet.has(candidate)) return escapeIdentifier(candidate);
  if (colSet.has('dtime_ins')) return escapeIdentifier('dtime_ins');
  return null;
}

async function queryContainerNodes(client, { where, params, level, childLevel, colSet, limit = 500 }) {
  const lvlExpr = nonEmptyExpr(level);
  const dateCol = getDateColForLevel(colSet, level);
  const childCountSql = childLevel && childLevel !== 'code'
    ? `COUNT(DISTINCT ${nonEmptyExpr(childLevel)})::int AS child_count`
    : `COUNT(*)::int AS child_count`;
  const lastDateSql = dateCol ? `MAX(${dateCol})::text AS last_date` : `NULL::text AS last_date`;

  const sql = `
    SELECT
      ${lvlExpr} AS container_code,
      COUNT(*)::int AS items_count,
      ${childCountSql},
      ARRAY_REMOVE(ARRAY_AGG(DISTINCT SUBSTRING(code FROM '01([0-9]{14})')), NULL) AS gtins,
      ${lastDateSql}
    FROM codes
    WHERE ${where} AND ${lvlExpr} IS NOT NULL
    GROUP BY ${lvlExpr}
    ORDER BY ${dateCol ? `MAX(${dateCol}) DESC NULLS LAST,` : ''} ${lvlExpr} ASC
    LIMIT ${Number(limit) || 500};
  `;

  const res = await client.query(sql, params);
  return res.rows.map(r => ({
    level,
    code: r.container_code,
    itemsCount: Number(r.items_count || 0),
    childLevel: childLevel || 'code',
    childCount: Number(r.child_count || 0),
    gtins: Array.isArray(r.gtins) ? r.gtins : [],
    lastDate: r.last_date || null
  }));
}

async function queryLeafRecords(client, { where, params, colSet, limit = 2000 }) {
  const desiredCols = ['id', 'code', 'status', 'production_date', 'dtime_ins', 'dtime_status', 'grcode', 'sscc', 'sscc1'];
  const existingCols = desiredCols.filter(c => colSet.has(c));
  const selectSql = existingCols.map(escapeIdentifier).join(', ');
  const orderCol = colSet.has('id') ? 'ORDER BY id ASC' : '';
  const sql = `SELECT ${selectSql} FROM codes WHERE ${where} ${orderCol} LIMIT ${Number(limit) || 2000};`;
  const res = await client.query(sql, params);
  return res.rows;
}

app.post('/api/aggregation/overview', async (req, res) => {
  const { connection, selectedGtin, startDate, endDate, dateField, status, rootLevel, limit } = req.body;
  if (!connection || !startDate || !dateField) return res.status(400).send('Missing parameters');
  if (!validateDateField(dateField)) return res.status(400).send('Invalid dateField');

  let client;
  try {
    client = await connectWithFallback(connection);
    const { levels, colSet } = await getAggregationSchema(client);
    const { where, params } = buildCodesWhere({ selectedGtin, startDate, endDate, dateField, status });

    const totalRes = await client.query(`SELECT COUNT(*)::int AS total FROM codes WHERE ${where};`, params);
    const totalCodes = Number(totalRes.rows[0]?.total || 0);

    if (levels.length === 0) {
      await client.end();
      return res.json({
        availableLevels: [],
        activeRootLevel: null,
        totalCodes,
        unaggregatedCount: totalCodes,
        levelStats: [],
        nodes: [],
        totalNodesCount: 0,
        anomalies: { unaggregatedCount: totalCodes, partialLevels: [], irregularGroups: [] }
      });
    }

    const aggStats = await fetchAggregationStats(client, where, params, levels);
    const statsByLevel = Object.fromEntries(aggStats.stats.map(s => [s.level, s]));

    let activeRootLevel = null;
    if (rootLevel && levels.includes(rootLevel)) {
      activeRootLevel = rootLevel;
    } else {
      const firstPopulated = aggStats.stats.find(s => s.distinctCount > 0);
      activeRootLevel = firstPopulated ? firstPopulated.level : levels[0];
    }

    const childLevel = getNextLevel(levels, activeRootLevel);
    const nodes = activeRootLevel
      ? await queryContainerNodes(client, { where, params, level: activeRootLevel, childLevel, colSet, limit: limit || 500 })
      : [];
    const totalNodesCount = statsByLevel[activeRootLevel]?.distinctCount || 0;

    // Anomalies: 1) partial aggregation between adjacent populated levels
    const partialLevels = [];
    for (let i = 0; i < levels.length - 1; i++) {
      const parentLvl = levels[i];
      const childLvl = levels[i + 1];
      if ((statsByLevel[parentLvl]?.distinctCount || 0) > 0 && (statsByLevel[childLvl]?.distinctCount || 0) > 0) {
        const pExpr = nonEmptyExpr(parentLvl);
        const cExpr = nonEmptyExpr(childLvl);
        const partialRes = await client.query(
          `SELECT COUNT(DISTINCT ${cExpr})::int AS containers_count, COUNT(*)::int AS items_count
           FROM codes
           WHERE ${where} AND ${cExpr} IS NOT NULL AND ${pExpr} IS NULL;`,
          params
        );
        const containersCount = Number(partialRes.rows[0]?.containers_count || 0);
        const itemsCount = Number(partialRes.rows[0]?.items_count || 0);
        if (itemsCount > 0) {
          partialLevels.push({ childLevel: childLvl, parentLevel: parentLvl, containersCount, itemsCount });
        }
      }
    }

    // Anomalies: 2) irregular container fill counts (deviation from mode per level)
    const irregularGroups = [];
    for (const lvl of levels) {
      const st = statsByLevel[lvl];
      if (!st || st.distinctCount < 3) continue;

      const lvlExpr = nonEmptyExpr(lvl);
      const nextLvl = getNextLevel(levels, lvl);
      const useChildDistinct = nextLvl !== 'code' && (statsByLevel[nextLvl]?.distinctCount || 0) > 0;
      const countExpr = useChildDistinct ? `COUNT(DISTINCT ${nonEmptyExpr(nextLvl)})::int` : `COUNT(*)::int`;

      const distRes = await client.query(`
        WITH per_container AS (
          SELECT ${lvlExpr} AS c_code, ${countExpr} AS cnt
          FROM codes
          WHERE ${where} AND ${lvlExpr} IS NOT NULL
          GROUP BY ${lvlExpr}
        ),
        freq AS (
          SELECT cnt, COUNT(*)::int AS freq_cnt
          FROM per_container
          GROUP BY cnt
          ORDER BY freq_cnt DESC, cnt DESC
          LIMIT 1
        )
        SELECT
          (SELECT cnt FROM freq) AS expected_count,
          (SELECT freq_cnt FROM freq) AS expected_freq,
          (SELECT COUNT(*)::int FROM per_container) AS total_containers,
          (SELECT COUNT(*)::int FROM per_container WHERE cnt <> (SELECT cnt FROM freq)) AS irregular_count;
      `, params);

      const meta = distRes.rows[0];
      const expectedCount = Number(meta?.expected_count || 0);
      const expectedFreq = Number(meta?.expected_freq || 0);
      const totalContainers = Number(meta?.total_containers || 0);
      const irregularCount = Number(meta?.irregular_count || 0);

      if (expectedCount > 0 && expectedFreq >= 2 && irregularCount > 0) {
        const samplesParams = [...params, expectedCount];
        const expectedParamIdx = samplesParams.length;
        const samplesRes = await client.query(`
          WITH per_container AS (
            SELECT ${lvlExpr} AS c_code, ${countExpr} AS cnt
            FROM codes
            WHERE ${where} AND ${lvlExpr} IS NOT NULL
            GROUP BY ${lvlExpr}
          )
          SELECT c_code, cnt
          FROM per_container
          WHERE cnt <> $${expectedParamIdx}
          ORDER BY cnt ASC, c_code ASC
          LIMIT 50;
        `, samplesParams);

        irregularGroups.push({
          level: lvl,
          expectedCount,
          totalContainers,
          irregularCount,
          samples: samplesRes.rows.map(r => ({
            code: r.c_code,
            count: Number(r.cnt || 0),
            expectedCount
          }))
        });
      }
    }

    await client.end();

    res.json({
      availableLevels: levels,
      activeRootLevel,
      totalCodes,
      unaggregatedCount: aggStats.unaggregatedCount,
      levelStats: aggStats.stats,
      nodes,
      totalNodesCount,
      anomalies: {
        unaggregatedCount: aggStats.unaggregatedCount,
        partialLevels,
        irregularGroups
      }
    });
  } catch (err) {
    if (client) {
      try { await client.end(); } catch {}
    }
    console.error('[/api/aggregation/overview] Error:', err);
    res.status(500).send(err?.message || 'Aggregation overview error');
  }
});

app.post('/api/aggregation/children', async (req, res) => {
  const { connection, selectedGtin, startDate, endDate, dateField, status, parentLevel, parentCode, ancestors } = req.body;
  if (!connection || !parentLevel || !parentCode) return res.status(400).send('Missing parameters');
  if (dateField && !validateDateField(dateField)) return res.status(400).send('Invalid dateField');

  let client;
  try {
    client = await connectWithFallback(connection);
    const { levels, colSet } = await getAggregationSchema(client);
    if (!levels.includes(parentLevel)) {
      await client.end();
      return res.status(400).send(`Уровень ${parentLevel} отсутствует в таблице codes`);
    }

    const { where: baseWhere, params } = buildCodesWhere({ selectedGtin, startDate, endDate, dateField, status });
    let where = baseWhere;

    // Apply parent filter and any ancestor constraints
    params.push(parentCode);
    where += ` AND ${nonEmptyExpr(parentLevel)} = $${params.length}`;

    if (ancestors && typeof ancestors === 'object') {
      for (const lvl of levels) {
        if (lvl !== parentLevel && ancestors[lvl]) {
          params.push(ancestors[lvl]);
          where += ` AND ${nonEmptyExpr(lvl)} = $${params.length}`;
        }
      }
    }

    // Walk down hierarchy to find the next populated level (skipping completely empty intermediate levels)
    let nextLevel = getNextLevel(levels, parentLevel);
    while (nextLevel !== 'code') {
      const checkRes = await client.query(
        `SELECT COUNT(*) FILTER (WHERE ${nonEmptyExpr(nextLevel)} IS NOT NULL)::int AS cnt FROM codes WHERE ${where};`,
        params
      );
      if (Number(checkRes.rows[0]?.cnt || 0) > 0) {
        break;
      }
      nextLevel = getNextLevel(levels, nextLevel);
    }

    if (nextLevel === 'code') {
      const leaves = await queryLeafRecords(client, { where, params, colSet, limit: 2000 });
      const totalRes = await client.query(`SELECT COUNT(*)::int AS total FROM codes WHERE ${where};`, params);
      await client.end();
      return res.json({
        childLevel: 'code',
        nodes: [],
        leaves,
        totalCount: Number(totalRes.rows[0]?.total || leaves.length)
      });
    }

    const grandChildLevel = getNextLevel(levels, nextLevel);
    const nodes = await queryContainerNodes(client, {
      where,
      params,
      level: nextLevel,
      childLevel: grandChildLevel,
      colSet,
      limit: 1000
    });

    // Also check if there are direct ungrouped leaves under this parent (where nextLevel is NULL)
    const directRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM codes WHERE ${where} AND ${nonEmptyExpr(nextLevel)} IS NULL;`,
      params
    );
    const directLeavesCount = Number(directRes.rows[0]?.cnt || 0);
    let directLeaves = [];
    if (directLeavesCount > 0) {
      directLeaves = await queryLeafRecords(client, {
        where: `${where} AND ${nonEmptyExpr(nextLevel)} IS NULL`,
        params,
        colSet,
        limit: 500
      });
    }

    await client.end();
    return res.json({
      childLevel: nextLevel,
      nodes,
      leaves: directLeaves,
      totalCount: nodes.length
    });
  } catch (err) {
    if (client) {
      try { await client.end(); } catch {}
    }
    console.error('[/api/aggregation/children] Error:', err);
    res.status(500).send(err?.message || 'Aggregation children error');
  }
});

app.post('/api/aggregation/search', async (req, res) => {
  const { connection, query } = req.body;
  const trimmed = typeof query === 'string' ? query.trim() : '';
  if (!connection || !trimmed) return res.status(400).send('Missing connection or query');

  let client;
  try {
    client = await connectWithFallback(connection);
    const { levels, colSet } = await getAggregationSchema(client);

    let matchedLevel = null;
    let matchedValue = null;
    let exactMatch = true;

    const cleanTrimmed = stripControlChars(trimmed);

    // 1) Exact match across hierarchy levels (top-down) and then `code`
    for (const lvl of levels) {
      const r = await client.query(
        `SELECT ${nonEmptyExpr(lvl)} AS val FROM codes WHERE ${nonEmptyExpr(lvl)} = $1 LIMIT 1;`,
        [trimmed]
      );
      if (r.rows.length > 0) {
        matchedLevel = lvl;
        matchedValue = r.rows[0].val;
        break;
      }
    }

    if (!matchedLevel) {
      const r = await client.query(`SELECT code AS val FROM codes WHERE code = $1 LIMIT 1;`, [trimmed]);
      if (r.rows.length > 0) {
        matchedLevel = 'code';
        matchedValue = r.rows[0].val;
      }
    }

    // 1.5) Exact match ignoring invisible control characters (e.g. GS 0x1D stripped by HID scanner)
    if (!matchedLevel && cleanTrimmed) {
      for (const lvl of levels) {
        const r = await client.query(
          `SELECT ${nonEmptyExpr(lvl)} AS val FROM codes WHERE ${strippedExpr(lvl)} = $1 LIMIT 1;`,
          [cleanTrimmed]
        );
        if (r.rows.length > 0) {
          matchedLevel = lvl;
          matchedValue = r.rows[0].val;
          break;
        }
      }

      if (!matchedLevel) {
        const r = await client.query(
          `SELECT code AS val FROM codes WHERE ${strippedExpr('code')} = $1 LIMIT 1;`,
          [cleanTrimmed]
        );
        if (r.rows.length > 0) {
          matchedLevel = 'code';
          matchedValue = r.rows[0].val;
        }
      }
    }

    // 2) Fallback: partial match (LIKE %query%)
    if (!matchedLevel && cleanTrimmed) {
      exactMatch = false;
      const matches = [];
      for (const lvl of levels) {
        const r = await client.query(
          `SELECT ${nonEmptyExpr(lvl)} AS val, COUNT(*)::int AS items_count
           FROM codes
           WHERE ${strippedExpr(lvl)} ILIKE $1
           GROUP BY ${nonEmptyExpr(lvl)}
           LIMIT 10;`,
          [`%${cleanTrimmed}%`]
        );
        for (const row of r.rows) {
          matches.push({ level: lvl, value: row.val, itemsCount: Number(row.items_count || 0) });
        }
      }
      if (matches.length < 15) {
        const r = await client.query(
          `SELECT code AS val FROM codes WHERE ${strippedExpr('code')} ILIKE $1 LIMIT ${15 - matches.length};`,
          [`%${cleanTrimmed}%`]
        );
        for (const row of r.rows) {
          matches.push({ level: 'code', value: row.val, itemsCount: 1 });
        }
      }

      if (matches.length === 0) {
        await client.end();
        return res.json({ found: false, availableLevels: levels, matches: [] });
      }

      if (matches.length > 1) {
        await client.end();
        return res.json({ found: true, exactMatch: false, availableLevels: levels, matches });
      }

      matchedLevel = matches[0].level;
      matchedValue = matches[0].value;
    }

    // Build chain and children for the matched item
    const chainCols = ['code', ...levels].map(c => `${nonEmptyExpr(c)} AS ${escapeIdentifier(c)}`).join(', ');
    const whereClause = matchedLevel === 'code' ? `code = $1` : `${nonEmptyExpr(matchedLevel)} = $1`;
    const sampleRes = await client.query(`SELECT ${chainCols} FROM codes WHERE ${whereClause} LIMIT 1;`, [matchedValue]);
    const sample = sampleRes.rows[0] || {};

    const chain = {
      sscc1: levels.includes('sscc1') ? (sample.sscc1 || null) : null,
      sscc: levels.includes('sscc') ? (sample.sscc || null) : null,
      grcode: levels.includes('grcode') ? (sample.grcode || null) : null,
      code: matchedLevel === 'code' ? matchedValue : null
    };

    // For container match: clear lower levels in chain so it shows path UP to matched container
    if (matchedLevel === 'sscc1') {
      chain.sscc = null;
      chain.grcode = null;
    } else if (matchedLevel === 'sscc') {
      chain.grcode = null;
    }

    if (matchedLevel === 'code') {
      const leaves = await queryLeafRecords(client, { where: 'code = $1', params: [matchedValue], colSet, limit: 10 });
      await client.end();
      return res.json({
        found: true,
        exactMatch,
        matchedLevel: 'code',
        matchedValue,
        availableLevels: levels,
        chain,
        itemsCount: leaves.length,
        childLevel: null,
        childCount: 0,
        children: [],
        leaves
      });
    }

    const totalRes = await client.query(`SELECT COUNT(*)::int AS total FROM codes WHERE ${whereClause};`, [matchedValue]);
    const itemsCount = Number(totalRes.rows[0]?.total || 0);

    let nextLevel = getNextLevel(levels, matchedLevel);
    while (nextLevel !== 'code') {
      const checkRes = await client.query(
        `SELECT COUNT(*) FILTER (WHERE ${nonEmptyExpr(nextLevel)} IS NOT NULL)::int AS cnt FROM codes WHERE ${whereClause};`,
        [matchedValue]
      );
      if (Number(checkRes.rows[0]?.cnt || 0) > 0) break;
      nextLevel = getNextLevel(levels, nextLevel);
    }

    let children = [];
    let leaves = [];
    if (nextLevel === 'code') {
      leaves = await queryLeafRecords(client, { where: whereClause, params: [matchedValue], colSet, limit: 2000 });
    } else {
      const grandChild = getNextLevel(levels, nextLevel);
      children = await queryContainerNodes(client, {
        where: whereClause,
        params: [matchedValue],
        level: nextLevel,
        childLevel: grandChild,
        colSet,
        limit: 1000
      });
    }

    await client.end();
    return res.json({
      found: true,
      exactMatch,
      matchedLevel,
      matchedValue,
      availableLevels: levels,
      chain,
      itemsCount,
      childLevel: nextLevel,
      childCount: nextLevel === 'code' ? leaves.length : children.length,
      children,
      leaves
    });
  } catch (err) {
    if (client) {
      try { await client.end(); } catch {}
    }
    console.error('[/api/aggregation/search] Error:', err);
    res.status(500).send(err?.message || 'Aggregation search error');
  }
});

app.post('/api/aggregation/export', async (req, res) => {
  const { connection, selectedGtin, startDate, endDate, dateField, status, filterLevel, filterCode, anomalyType, childLevel, parentLevel } = req.body;
  if (!connection) return res.status(400).send('Missing connection');
  if (dateField && !validateDateField(dateField)) return res.status(400).send('Invalid dateField');

  let client;
  try {
    client = await connectWithFallback(connection);
    const { levels, colSet } = await getAggregationSchema(client);

    const { where: baseWhere, params } = buildCodesWhere({ selectedGtin, startDate, endDate, dateField, status });
    let where = baseWhere;

    if (filterLevel && filterCode) {
      if (filterLevel === 'code') {
        params.push(filterCode);
        where += ` AND code = $${params.length}`;
      } else if (levels.includes(filterLevel)) {
        params.push(filterCode);
        where += ` AND ${nonEmptyExpr(filterLevel)} = $${params.length}`;
      } else {
        await client.end();
        return res.status(400).send(`Неизвестный уровень ${filterLevel}`);
      }
    } else if (anomalyType === 'unaggregated' && levels.length > 0) {
      const unaggCond = levels.map(l => `${nonEmptyExpr(l)} IS NULL`).join(' AND ');
      where += ` AND (${unaggCond})`;
    } else if (anomalyType === 'partial' && childLevel && parentLevel && levels.includes(childLevel) && levels.includes(parentLevel)) {
      where += ` AND ${nonEmptyExpr(childLevel)} IS NOT NULL AND ${nonEmptyExpr(parentLevel)} IS NULL`;
    }

    const desiredCols = ['sscc1', 'sscc', 'grcode', 'code', 'status', 'production_date', 'dtime_ins', 'dtime_grcode', 'dtime_sscc', 'dtime_sscc1'];
    const existingCols = desiredCols.filter(c => colSet.has(c));
    const selectSql = existingCols.map(escapeIdentifier).join(', ');
    const orderParts = levels.map(l => `${escapeIdentifier(l)} ASC NULLS LAST`);
    if (colSet.has('id')) orderParts.push('id ASC');

    const sql = `SELECT ${selectSql} FROM codes WHERE ${where} ORDER BY ${orderParts.join(', ')};`;
    const result = await client.query(sql, params);
    await client.end();
    res.json(result.rows);
  } catch (err) {
    if (client) {
      try { await client.end(); } catch {}
    }
    console.error('[/api/aggregation/export] Error:', err);
    res.status(500).send(err?.message || 'Aggregation export error');
  }
});

app.post('/api/full', async (req, res) => {
  const { connection, selectedGtin, startDate, endDate, dateField, limit, exportAll, columns, markAsExported, status, searchCode } = req.body;
  console.log('[/api/full] Request received:', { markAsExported, columnsCount: columns?.length });
  if (!connection || !startDate || !dateField) return res.status(400).send('Missing parameters');
  if (!validateDateField(dateField)) return res.status(400).send('Invalid dateField');

  const params = [];
  let where = '';

  // date filters: equality for single date, range if endDate provided
  if (endDate) {
    params.push(startDate);
    where += `${dateField}::date >= $${params.length}`;

    params.push(endDate);
    where += ` AND ${dateField}::date <= $${params.length}`;
  } else {
    params.push(startDate);
    where += `${dateField}::date = $${params.length}`;
  }

  // If selectedGtin provided, apply code filter
  if (selectedGtin && selectedGtin !== 'all') {
    params.push(`%${selectedGtin}%`);
    where = `code LIKE $${params.length} AND ` + where;
  }

  // If searchCode provided, apply granular code filter (ignoring GS/control chars if stripped by HID scanner)
  if (searchCode) {
    const cleanSearch = stripControlChars(searchCode);
    if (cleanSearch) {
      params.push(`%${cleanSearch}%`);
      const pIdx = params.length;
      where = `(code LIKE $${pIdx} OR REGEXP_REPLACE(code, E'[\\\\x00-\\\\x1F\\\\x7F]', '', 'g') LIKE $${pIdx}) AND ` + where;
    }
  }

  // Filter by status if provided and not 'all'
  if (status && status !== 'all') {
    params.push(status);
    where = `status = $${params.length} AND ` + where;
  }

  const lim = Number(limit) || null; // null means no LIMIT — fetch all matching rows

  let client;
  try {
    client = await connectWithFallback(connection);

    let selectClause = '*';
    let requestedId = true;
    let addedIdInternally = false;

    if (Array.isArray(columns) && columns.length > 0) {
      // Dynamically validate requested columns against the actual schema of table `codes`
      const tableColumns = await getCodesTableColumns(client);
      const allowedColumnNames = new Set(tableColumns.map(c => c.name));
      const validColumns = [...new Set(columns.filter(c => typeof c === 'string' && allowedColumnNames.has(c)))];

      if (validColumns.length === 0) {
        await client.end();
        return res.status(400).send('Выбранные поля не найдены в таблице codes');
      }

      requestedId = validColumns.includes('id');

      // Internal requirement: we MUST have 'id' to perform batch status updates
      if (markAsExported && !requestedId && allowedColumnNames.has('id')) {
        validColumns.push('id');
        addedIdInternally = true;
      }
      selectClause = validColumns.map(escapeIdentifier).join(', ');
    }

    const sql = `SELECT ${selectClause} FROM codes WHERE ${where}${lim ? ` LIMIT ${lim}` : ''};`;
    const result = await client.query(sql, params);
    if (result.rows.length > 0) {
      console.log('[/api/full] Sample row structure:', Object.keys(result.rows[0]));
    }

    // If markAsExported is true, update the status of the returned rows to 9
    if (markAsExported && result.rows.length > 0) {
      const ids = result.rows.map(r => r.id).filter(val => val !== undefined && val !== null);
      console.log(`[/api/full] Found ${result.rows.length} rows, extracted ${ids.length} valid IDs`);
      if (ids.length > 0) {
        try {
          const updateRes = await client.query('UPDATE codes SET status = 9, dtime_status = NOW() WHERE id = ANY($1)', [ids]);
          console.log(`[/api/full] Update success: changed ${updateRes.rowCount} rows`);
          logToFile(`Updated status to 9 for ${ids.length} records`);
        } catch (updateErr) {
          console.error('[/api/full] Status update failed:', updateErr);
          logToFile(`Status update failed: ${updateErr?.message || updateErr}`);
        }
      }
    }

    await client.end();

    // If we added 'id' internally but the user didn't ask for it, strip it now
    if (addedIdInternally) {
      const finalRows = result.rows.map(row => {
        const { id, ...rest } = row;
        return rest;
      });
      res.json(finalRows);
    } else {
      res.json(result.rows);
    }
  } catch (err) {
    if (client) {
      try { await client.end(); } catch {}
    }
    console.error('Query error', err);
    res.status(500).send(err?.message || 'Query error');
  }
});

app.post('/api/delete', async (req, res) => {
  const { connection, selectedGtin, startDate, endDate, dateField, status, ids, searchCode } = req.body;
  console.log('[/api/delete] Request received:', { selectedGtin, startDate, endDate, idsCount: ids?.length });
  
  if (!connection || !startDate || !dateField) return res.status(400).send('Missing parameters');
  if (!validateDateField(dateField)) return res.status(400).send('Invalid dateField');

  const params = [];
  let where = '';

  // date filters
  if (endDate) {
    params.push(startDate);
    where += `${dateField}::date >= $${params.length}`;

    params.push(endDate);
    where += ` AND ${dateField}::date <= $${params.length}`;
  } else {
    params.push(startDate);
    where += `${dateField}::date = $${params.length}`;
  }

  // product filter
  if (selectedGtin && selectedGtin !== 'all') {
    params.push(`%${selectedGtin}%`);
    where = `code LIKE $${params.length} AND ` + where;
  }

  // searchCode filter (ignoring GS/control chars if stripped by HID scanner)
  if (searchCode) {
    const cleanSearch = stripControlChars(searchCode);
    if (cleanSearch) {
      params.push(`%${cleanSearch}%`);
      const pIdx = params.length;
      where = `(code LIKE $${pIdx} OR REGEXP_REPLACE(code, E'[\\\\x00-\\\\x1F\\\\x7F]', '', 'g') LIKE $${pIdx}) AND ` + where;
    }
  }

  // status filter
  if (status && status !== 'all') {
    params.push(status);
    where = `status = $${params.length} AND ` + where;
  }

  // specific IDs filter
  if (Array.isArray(ids) && ids.length > 0) {
    params.push(ids);
    where += ` AND id = ANY($${params.length})`;
  }

  try {
    const client = await connectWithFallback(connection);
    
    // Safety check: Don't allow deletion if WHERE clause is empty (shouldn't happen with date check but let's be safe)
    if (!where) {
      await client.end();
      return res.status(400).send('Empty WHERE clause');
    }

    const sql = `DELETE FROM codes WHERE ${where};`;
    const result = await client.query(sql, params);
    
    await client.end();
    
    logToFile(`Deleted ${result.rowCount} records with filters: GTIN=${selectedGtin}, Start=${startDate}, End=${endDate}`);
    res.json({ deletedCount: result.rowCount });
  } catch (err) {
    console.error('Delete error', err);
    res.status(500).send(err?.message || 'Delete error');
  }
});

app.get('/api/settings', async (_, res) => {
  try {
    if (!settingsCacheLoaded) {
      await refreshSettingsCache();
    }
    const data = getCachedSettings();

    return res.json(data);
  } catch (err) {
    console.error('Failed to read settings', err);
    logToFile('Settings read failed: ' + (err?.stack || err));
    return res.status(500).send('Failed to read settings');
  }
});

app.post('/api/settings', async (req, res) => {
  try {
    const body = req.body || { connections: [], products: [] };
    const normalized = normalizeSettings(body);
    if (!settingsCacheLoaded) {
      await refreshSettingsCache();
    }
    settingsCache = normalizeSettings(normalized);
    settingsCacheLoaded = true;

    const result = await writeSettingsToTargets(normalized);
    return res.json({ ok: true, path: result.path, attempts: result.attempts });
  } catch (err) {
    console.error('Failed to write settings', err);
    logToFile('Settings write failed: ' + (err?.stack || err));
    return res.status(500).send('Failed to write settings');
  }
});

// --- Auto-Update System ---
let CURRENT_VERSION = '2.1.1';
try {
  if (process.env.APP_VERSION) {
    CURRENT_VERSION = process.env.APP_VERSION;
  } else {
    // Dev mode fallback
    const pkgPath = path.join(process.cwd(), 'package.json');
    if (fsSync.existsSync(pkgPath)) {
      CURRENT_VERSION = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8')).version;
    }
  }
} catch (e) {}
const REPO_OWNER = 'Andrejj12380';
const REPO_NAME = 'postgres-code-query-tool';

async function getLatestRelease() {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.github.com',
      path: `/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`,
      headers: { 'User-Agent': 'markview-updater' }
    };
    https.get(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`GitHub API error: ${res.statusCode}`));
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

app.get('/api/check-update', async (req, res) => {
  try {
    const latest = await getLatestRelease();
    const latestVersion = latest.tag_name.replace(/^v/, '');
    const updateAvailable = latestVersion !== CURRENT_VERSION;
    res.json({
      currentVersion: CURRENT_VERSION,
      latestVersion,
      updateAvailable,
      releaseNotes: latest.body,
      releaseUrl: latest.html_url
    });
  } catch (err) {
    console.error('Update check failed:', err);
    res.status(500).json({ error: 'Failed to check for updates' });
  }
});

let downloadProgress = 0;
app.post('/api/download-update', async (req, res) => {
  try {
    const latest = await getLatestRelease();
    const asset = latest.assets.find(a => a.name.endsWith('.exe'));
    if (!asset) return res.status(404).send('No executable asset found in latest release');

    const tempPath = path.join(exeDir, 'markview_new.exe');
    downloadProgress = 0;
    
    // Respond immediately that we started
    res.json({ started: true });

    // Start download in "background"
    const file = fsSync.createWriteStream(tempPath);
    file.on('error', (err) => {
      console.error('File write error:', err);
      downloadProgress = -1;
    });

    const download = (url) => {
      https.get(url, (response) => {
        if (response.statusCode === 302 || response.statusCode === 301) {
          download(response.headers.location);
          return;
        }
        
        const totalSize = parseInt(response.headers['content-length'], 10);
        let downloaded = 0;
        
        response.pipe(file);
        response.on('data', (chunk) => {
          downloaded += chunk.length;
          if (totalSize) {
            downloadProgress = Math.floor((downloaded / totalSize) * 100);
          }
        });

        file.on('finish', () => {
          file.close();
          downloadProgress = 100;
        });
      }).on('error', (err) => {
        console.error('Download error:', err);
        downloadProgress = -1; // Indicate error
        fsSync.unlink(tempPath, () => {});
      });
    };

    download(asset.browser_download_url);
    
  } catch (err) {
    console.error('Download start failed:', err);
    if (!res.headersSent) res.status(500).send(err.message);
  }
});

app.get('/api/download-progress', (req, res) => {
  res.json({ progress: downloadProgress });
});

app.post('/api/apply-update', (req, res) => {
  const isDevelopment = !isPkg;
  if (isDevelopment) {
    return res.status(400).send('Update cannot be applied in development mode');
  }

  const currentExe = process.execPath;
  const newExe = path.join(exeDir, 'markview_new.exe');
  const batchPath = path.join(exeDir, 'apply_update.bat');

  const batchContent = `@echo off
timeout /t 2 /nobreak > nul
if exist "${newExe}" (
    move /y "${newExe}" "${currentExe}" > nul
    start "" "${currentExe}"
)
(goto) 2>nul & del "%~f0"
`;

  try {
    fsSync.writeFileSync(batchPath, batchContent, 'utf-8');
    logToFile('Update script created. Exiting app to apply update...');
    res.json({ ok: true });
    
    // Give time for response to reach client before exiting
    setTimeout(() => {
      const cp = require('child_process');
      const child = cp.spawn('cmd.exe', ['/c', batchPath], {
        detached: true,
        stdio: 'ignore',
        cwd: exeDir,
        windowsHide: true
      });
      child.unref();
      process.exit(0);
    }, 1000);
  } catch (err) {
    console.error('Failed to apply update:', err);
    res.status(500).send(err.message);
  }
});

app.get('/', (_, res) => res.send('Postgres query server is running'));

const shouldAutoOpen = process.env.SUPPRESS_AUTO_OPEN !== '1';

const startServer = async () => {
  let port = Number(process.env.SERVER_PORT) || Number(process.env.PORT) || 3005;
  const maxAttempts = 10;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const serverInstance = await new Promise((resolve, reject) => {
        const s = app.listen(port)
          .once('listening', () => resolve(s))
          .once('error', err => reject(err));
      });
      console.log(`Server listening on port ${port}`);
      logToFile(`Server listening on port ${port}`);
      if (shouldAutoOpen) {
        // Try to open default browser to the UI (best-effort)
        try {
          openBrowser(`http://localhost:${port}`);
        } catch (e) {
          console.warn('Failed to open browser:', e?.message || e);
          logToFile('Failed to open browser: ' + (e && e.stack ? e.stack : e));
        }
      }
      return serverInstance;
    } catch (err) {
      if (err && err.code === 'EADDRINUSE') {
        port += 1;
        continue;
      }
      console.error('Failed to start server', err);
      process.exit(1);
    }
  }
  console.error('No free ports found');
  process.exit(1);
};

startServer();
