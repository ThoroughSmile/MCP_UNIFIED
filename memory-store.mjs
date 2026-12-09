import { DatabaseSync } from 'node:sqlite';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const MEMORY_HOME = path.resolve(process.env.MEMORY_HOME || MODULE_DIR);
export const MEMORY_FILES_DIR = path.join(MEMORY_HOME, 'MemoryFiles');
export const SETTINGS_PATH = path.join(MEMORY_HOME, 'memory-settings.json');
export const MIGRATION_STATUS_PATH = path.join(MEMORY_HOME, 'migration-status.json');
export const LEGACY_MEMORY_HOME = path.resolve(
  process.env.LEGACY_MEMORY_HOME || path.join(MEMORY_HOME, '..', 'MemoryMCP'),
);
export const LEGACY_MEMORY_FILES_DIR = path.join(LEGACY_MEMORY_HOME, 'MemoryFiles');
export const LEGACY_SETTINGS_PATH = path.join(LEGACY_MEMORY_HOME, 'memory-settings.json');
export const LEGACY_DB_PATH = path.resolve(
  process.env.LEGACY_MEMORY_DB_PATH || path.join(MEMORY_HOME, '..', 'project-memory.sqlite'),
);

export const DEFAULT_MEMORY_FILES = [
  { label: 'Qwen 0.8B Personal', fileName: 'Qwen 0.8B Personal.sqlite' },
  { label: 'Qwen 4B Personal', fileName: 'Qwen 4B Personal.sqlite' },
  { label: 'AdventureBot Discord', fileName: 'AdventureBot Discord.sqlite' },
];

const VALID_CATEGORIES = new Set(['general', 'project', 'progress']);
const now = () => new Date().toISOString();

export function cleanText(value, label, maxLength) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`${label} is required.`);
  if (text.length > maxLength) throw new Error(`${label} must be ${maxLength} characters or fewer.`);
  return text;
}

export function validateMemoryFileName(fileName) {
  if (typeof fileName !== 'string' || !fileName.trim()) throw new Error('Choose a memory file.');
  const base = path.basename(fileName);
  if (base !== fileName || !/^[\p{L}\p{N} _().-]+\.sqlite$/u.test(base)) {
    throw new Error('Memory files must be .sqlite files stored in the MemoryFiles folder.');
  }
  return base;
}

export function sanitizeFileLabel(label) {
  const clean = cleanText(label, 'Memory file name', 70)
    .replace(/\.sqlite$/i, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!clean) throw new Error('Enter a valid memory file name.');
  return `${clean}.sqlite`;
}

export function resolveMemoryFile(fileName) {
  const safeName = validateMemoryFileName(fileName);
  const root = path.resolve(MEMORY_FILES_DIR);
  const resolved = path.resolve(root, safeName);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('The selected memory file is outside the MemoryFiles folder.');
  }
  return resolved;
}

export function readSettings() {
  if (!existsSync(SETTINGS_PATH)) {
    const initial = { schemaVersion: 2, activeMemoryFile: DEFAULT_MEMORY_FILES[1].fileName };
    writeSettings(initial);
    return initial;
  }
  let settings;
  try { settings = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')); }
  catch (error) { throw new Error(`Cannot read ${SETTINGS_PATH}: ${error.message}`); }
  return { schemaVersion: 2, activeMemoryFile: validateMemoryFileName(settings.activeMemoryFile) };
}

export function writeSettings(settings) {
  const activeMemoryFile = validateMemoryFileName(settings.activeMemoryFile);
  mkdirSync(MEMORY_HOME, { recursive: true });
  const payload = `${JSON.stringify({ schemaVersion: 2, activeMemoryFile }, null, 2)}\n`;
  const temp = `${SETTINGS_PATH}.${process.pid}.tmp`;
  writeFileSync(temp, payload, 'utf8');
  try {
    renameSync(temp, SETTINGS_PATH);
  } catch {
    // Windows may not replace an existing destination with renameSync.
    writeFileSync(SETTINGS_PATH, payload, 'utf8');
    rmSync(temp, { force: true });
  }
  return { schemaVersion: 2, activeMemoryFile };
}

export function openMemoryDatabase(filePath) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY,
      category TEXT NOT NULL CHECK (category IN ('general', 'project', 'progress')),
      scope TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL COLLATE NOCASE,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (category, scope, title)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category, updated_at DESC);
  `);
  return db;
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}
function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function extractLegacyRows(sourcePath, preferSpace = 'qwen-4b-personal') {
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    if (!tableExists(source, 'memories')) return [];
    const cols = columnsOf(source, 'memories');
    if (['category', 'scope', 'title', 'content', 'created_at', 'updated_at'].every((c) => cols.includes(c))) {
      let sql = 'SELECT category, scope, title, content, created_at, updated_at FROM memories';
      if (cols.includes('space_id') && tableExists(source, 'memory_spaces')) sql += ' WHERE space_id = ?';
      return cols.includes('space_id') && tableExists(source, 'memory_spaces')
        ? source.prepare(sql).all(preferSpace)
        : source.prepare(sql).all();
    }
    if (['project', 'memory_key', 'content', 'updated_at'].every((c) => cols.includes(c))) {
      return source.prepare('SELECT project, memory_key, content, updated_at FROM memories').all().map((r) => ({
        category: 'project', scope: r.project ?? '', title: r.memory_key,
        content: r.content, created_at: r.updated_at, updated_at: r.updated_at,
      }));
    }
    return [];
  } finally { source.close(); }
}

function importRows(targetPath, rows) {
  const db = openMemoryDatabase(targetPath);
  let imported = 0;
  let skipped = 0;
  const insert = db.prepare(`INSERT INTO memories (category, scope, title, content, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(category, scope, title) DO NOTHING`);
  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const row of rows) {
      const title = String(row.title ?? '').trim();
      const content = String(row.content ?? '').trim();
      if (!title || !content) { skipped++; continue; }
      const category = VALID_CATEGORIES.has(row.category) ? row.category : 'general';
      const result = insert.run(
        category, String(row.scope ?? '').slice(0, 120), title.slice(0, 120), content.slice(0, 6000),
        String(row.created_at || now()), String(row.updated_at || now()),
      );
      if (Number(result.changes) === 1) imported++; else skipped++;
    }
    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  } finally { db.close(); }
  return { imported, skipped, total: rows.length };
}

function readLegacyActiveFile() {
  if (!existsSync(LEGACY_SETTINGS_PATH)) return null;
  try {
    const value = JSON.parse(readFileSync(LEGACY_SETTINGS_PATH, 'utf8')).activeMemoryFile;
    return validateMemoryFileName(value);
  } catch { return null; }
}

function migrateOldFiles() {
  const details = [];
  if (existsSync(LEGACY_MEMORY_FILES_DIR)) {
    for (const entry of readdirSync(LEGACY_MEMORY_FILES_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.sqlite')) continue;
      let fileName;
      try { fileName = validateMemoryFileName(entry.name); } catch { continue; }
      const targetPath = resolveMemoryFile(fileName);
      if (existsSync(targetPath)) continue;
      const sourcePath = path.join(LEGACY_MEMORY_FILES_DIR, entry.name);
      const rows = extractLegacyRows(sourcePath, 'qwen-4b-personal');
      const result = importRows(targetPath, rows);
      details.push({ fileName, sourcePath, ...result });
    }
  }

  const qwen4b = DEFAULT_MEMORY_FILES[1].fileName;
  const qwen4bPath = resolveMemoryFile(qwen4b);
  // Import the standalone legacy database as an additional source. Existing
  // matching records are skipped by the unique key; unrelated entries merge.
  if (existsSync(LEGACY_DB_PATH)) {
    const rows = extractLegacyRows(LEGACY_DB_PATH, 'qwen-4b-personal');
    const result = importRows(qwen4bPath, rows);
    details.push({ fileName: qwen4b, sourcePath: LEGACY_DB_PATH, ...result });
  }
  return details;
}

export function initializeMemoryHome() {
  mkdirSync(MEMORY_HOME, { recursive: true });
  mkdirSync(MEMORY_FILES_DIR, { recursive: true });
  let migration = null;
  const isFirstRun = !existsSync(MIGRATION_STATUS_PATH);
  if (isFirstRun) {
    migration = migrateOldFiles();
    const legacyActive = readLegacyActiveFile();
    const legacyActiveExists = legacyActive && existsSync(resolveMemoryFile(legacyActive));
    if (!existsSync(SETTINGS_PATH) && legacyActiveExists) writeSettings({ activeMemoryFile: legacyActive });
    writeFileSync(MIGRATION_STATUS_PATH, `${JSON.stringify({
      completedAt: now(), sourceProfiles: LEGACY_MEMORY_FILES_DIR,
      legacyDatabase: LEGACY_DB_PATH, imports: migration,
    }, null, 2)}\n`, 'utf8');
  }
  const created = [];
  for (const item of DEFAULT_MEMORY_FILES) {
    const filePath = resolveMemoryFile(item.fileName);
    const existed = existsSync(filePath);
    const db = openMemoryDatabase(filePath);
    db.close();
    if (!existed) created.push(item.fileName);
  }
  let settings = readSettings();
  if (!existsSync(resolveMemoryFile(settings.activeMemoryFile))) {
    settings = writeSettings({ activeMemoryFile: DEFAULT_MEMORY_FILES[1].fileName });
  }
  return {
    memoryHome: MEMORY_HOME,
    memoryFilesDir: MEMORY_FILES_DIR,
    created,
    activeMemoryFile: settings.activeMemoryFile,
    migration,
    migrationStatusPath: MIGRATION_STATUS_PATH,
  };
}

export function getActiveMemory() {
  const settings = readSettings();
  const filePath = resolveMemoryFile(settings.activeMemoryFile);
  if (!existsSync(filePath)) throw new Error(`The active memory file does not exist: ${filePath}`);
  return { fileName: settings.activeMemoryFile, filePath };
}

export function listMemoryFiles() {
  const activeMemoryFile = readSettings().activeMemoryFile;
  return readdirSync(MEMORY_FILES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.sqlite'))
    .map((entry) => {
      const fullPath = path.join(MEMORY_FILES_DIR, entry.name);
      const stat = statSync(fullPath);
      const db = openMemoryDatabase(fullPath);
      const memoryCount = Number(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n);
      db.close();
      return { fileName: entry.name, label: entry.name.replace(/\.sqlite$/i, ''), fullPath, isActive: entry.name === activeMemoryFile, memoryCount, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function createMemoryFile(label) {
  const fileName = sanitizeFileLabel(label);
  const targetPath = resolveMemoryFile(fileName);
  if (existsSync(targetPath)) throw new Error(`A memory file named "${fileName}" already exists.`);
  const db = openMemoryDatabase(targetPath); db.close();
  return { fileName, fullPath: targetPath };
}

export function setActiveMemoryFile(fileName) {
  const safeName = validateMemoryFileName(fileName);
  const targetPath = resolveMemoryFile(safeName);
  if (!existsSync(targetPath)) throw new Error('That memory file does not exist. Refresh and try again.');
  return writeSettings({ activeMemoryFile: safeName });
}

export function listMemories(fileName) {
  const db = openMemoryDatabase(resolveMemoryFile(fileName));
  try {
    return db.prepare(`SELECT id, category, scope, title, content, created_at, updated_at
      FROM memories ORDER BY updated_at DESC, title COLLATE NOCASE`).all();
  } finally { db.close(); }
}

export function saveMemory(input) {
  const category = VALID_CATEGORIES.has(input.category) ? input.category : 'general';
  const scope = String(input.scope ?? '').trim().slice(0, 120);
  const title = cleanText(input.title, 'Memory title', 120);
  const content = cleanText(input.content, 'Memory content', 6000);
  const db = openMemoryDatabase(resolveMemoryFile(input.fileName));
  try {
    const timestamp = now();
    if (input.id !== null && input.id !== undefined && input.id !== '') {
      const id = Number(input.id);
      const result = db.prepare('UPDATE memories SET category=?, scope=?, title=?, content=?, updated_at=? WHERE id=?')
        .run(category, scope, title, content, timestamp, id);
      if (Number(result.changes) !== 1) throw new Error('The selected memory no longer exists. Refresh and try again.');
      return { saved: 'updated', id };
    }
    const existing = db.prepare('SELECT id FROM memories WHERE category=? AND scope=? AND title=? COLLATE NOCASE').get(category, scope, title);
    if (existing) {
      db.prepare('UPDATE memories SET content=?, updated_at=? WHERE id=?').run(content, timestamp, existing.id);
      return { saved: 'updated', id: Number(existing.id) };
    }
    const result = db.prepare(`INSERT INTO memories (category, scope, title, content, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(category, scope, title, content, timestamp, timestamp);
    return { saved: 'created', id: Number(result.lastInsertRowid) };
  } finally { db.close(); }
}

export function deleteMemory(fileName, id) {
  const db = openMemoryDatabase(resolveMemoryFile(fileName));
  try {
    const result = db.prepare('DELETE FROM memories WHERE id=?').run(Number(id));
    if (Number(result.changes) !== 1) throw new Error('Memory not found; nothing was deleted.');
    return { deleted: true };
  } finally { db.close(); }
}

export function copyMemories(sourceFileName, targetFileName, ids) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100) throw new Error('Select between 1 and 100 memories to copy.');
  if (sourceFileName === targetFileName) throw new Error('Choose a different destination memory file.');
  const sourceDb = openMemoryDatabase(resolveMemoryFile(sourceFileName));
  let selected;
  try {
    const placeholders = ids.map(() => '?').join(',');
    selected = sourceDb.prepare(`SELECT category, scope, title, content, created_at, updated_at FROM memories WHERE id IN (${placeholders})`).all(...ids.map(Number));
  } finally { sourceDb.close(); }
  if (selected.length === 0) throw new Error('None of the selected memories were found.');
  const targetDb = openMemoryDatabase(resolveMemoryFile(targetFileName));
  let copied = 0;
  let skipped = 0;
  try {
    const insert = targetDb.prepare(`INSERT INTO memories (category, scope, title, content, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(category, scope, title) DO NOTHING`);
    targetDb.exec('BEGIN IMMEDIATE;');
    try {
      for (const memory of selected) {
        const result = insert.run(memory.category, memory.scope, memory.title, memory.content, memory.created_at, now());
        if (Number(result.changes) === 1) copied++; else skipped++;
      }
      targetDb.exec('COMMIT;');
    } catch (error) { targetDb.exec('ROLLBACK;'); throw error; }
  } finally { targetDb.close(); }
  return { copied, skipped, total: selected.length };
}

export function listMemoriesForModel(query, category, limit = 8) {
  const active = getActiveMemory();
  const db = openMemoryDatabase(active.filePath);
  try {
    let rows = db.prepare('SELECT id, category, scope, title, content, updated_at FROM memories').all();
    if (category) rows = rows.filter((row) => row.category === category);
    if (query?.trim()) {
      const terms = [...new Set(query.toLowerCase().split(/[^a-z0-9_-]+/).filter((term) => term.length > 1))];
      rows = rows.map((row) => {
        const searchable = `${row.category} ${row.scope} ${row.title} ${row.content}`.toLowerCase();
        let score = 0;
        for (const term of terms) {
          if (row.title.toLowerCase().includes(term)) score += 8;
          if (row.scope.toLowerCase().includes(term)) score += 5;
          if (row.content.toLowerCase().includes(term)) score += 1;
        }
        return { row, score };
      }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || b.row.updated_at.localeCompare(a.row.updated_at)).map((x) => x.row);
    } else {
      const order = { general: 0, project: 1, progress: 2 };
      rows.sort((a, b) => order[a.category] - order[b.category] || b.updated_at.localeCompare(a.updated_at));
    }
    return { active, memories: rows.slice(0, limit) };
  } finally { db.close(); }
}

export function saveMemoryForModel(input) {
  const active = getActiveMemory();
  const result = saveMemory({ ...input, fileName: active.fileName });
  return { ...result, fileName: active.fileName };
}

export function initializeAndGetState() {
  const initialization = initializeMemoryHome();
  return { ...initialization, files: listMemoryFiles(), settingsPath: SETTINGS_PATH };
}
