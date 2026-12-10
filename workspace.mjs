import { createReadStream, watch } from 'node:fs';
import {
  mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile,
} from 'node:fs/promises';
import { createInterface } from 'node:readline';
import * as z from 'zod/v4';
import path from 'node:path';
import { DEFAULT_MAX_READ_LINES, DEFAULT_MAX_READ_CHARS, normalizeWorkspaceSettings, readFileRange, isWithin, hasPathSeparator, invalidateLineIndex, createRepeatGuard } from './workspace-core.mjs';

const MAX_DIRECTORY_ENTRIES = 100;
const MAX_SEARCH_RESULTS = 30;
const MAX_SEARCH_CHARS = 8_000;
const MAX_SEARCH_FILES = 5_000;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const SEARCH_SKIP_DIRECTORIES = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache',
  '.mypy_cache', 'dist', 'build', '.next', '.cache',
]);
const SEARCH_SKIP_EXTENSIONS = new Set([
  '.sqlite', '.sqlite3', '.db', '.pyc', '.pyo', '.exe', '.dll', '.png',
  '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.zip', '.7z', '.mp3', '.mp4',
  '.wav', '.ico', '.parquet', '.bin',
]);

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function errorResult(error) {
  return { isError: true, content: [{ type: 'text', text: error.message || String(error) }] };
}


function resolveInputPath(input, currentSettings, defaultWorkspaceRoot) {
  const value = String(input ?? '.').trim() || '.';
  if (currentSettings.accessMode === 'restricted') {
    return path.isAbsolute(value) ? path.resolve(value) : path.resolve(currentSettings.allowedRoot, value);
  }
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(defaultWorkspaceRoot, value);
}

function assertAllowed(target, currentSettings) {
  if (currentSettings.accessMode === 'restricted' && !isWithin(currentSettings.allowedRoot, target)) {
    throw new Error(`Access denied: '${target}' is outside the selected restricted folder.`);
  }
}

async function resolveExistingPath(input, currentSettings, defaultWorkspaceRoot) {
  const candidate = resolveInputPath(input, currentSettings, defaultWorkspaceRoot);
  const actual = await realpath(candidate);
  assertAllowed(actual, currentSettings);
  return actual;
}

async function resolveNewPath(input, currentSettings, defaultWorkspaceRoot) {
  const candidate = resolveInputPath(input, currentSettings, defaultWorkspaceRoot);
  const parent = await realpath(path.dirname(candidate));
  assertAllowed(parent, currentSettings);
  const destination = path.join(parent, path.basename(candidate));
  try {
    const actualDestination = await realpath(destination);
    assertAllowed(actualDestination, currentSettings);
    return actualDestination;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return destination;
}

async function readSettingsFile(settingsPath, fallbackRoot) {
  const raw = JSON.parse(await readFile(settingsPath, 'utf8'));
  const next = normalizeWorkspaceSettings(raw, fallbackRoot);
  if (next.accessMode === 'restricted') {
    const resolvedRoot = await realpath(path.resolve(next.allowedRoot));
    const rootInfo = await stat(resolvedRoot);
    if (!rootInfo.isDirectory()) throw new Error('The restricted access location is not a folder.');
    next.allowedRoot = resolvedRoot;
  }
  return next;
}

async function ensureSettingsFile(settingsPath, fallbackRoot) {
  await mkdir(path.dirname(settingsPath), { recursive: true });
  try {
    await stat(settingsPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const initial = normalizeWorkspaceSettings({
      schemaVersion: 2,
      accessMode: 'restricted',
      allowedRoot: fallbackRoot,
      permissionMode: 'safe',
      maxReadLines: DEFAULT_MAX_READ_LINES,
      maxReadChars: DEFAULT_MAX_READ_CHARS,
    });
    await writeFile(settingsPath, `${JSON.stringify(initial, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  }
}

async function walkFiles(startDirectory, state, onFile) {
  if (state.filesVisited >= MAX_SEARCH_FILES || state.results.length >= state.resultLimit) return;
  let entries;
  try {
    entries = await readdir(startDirectory, { withFileTypes: true });
  } catch {
    state.directoriesSkipped += 1;
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (state.filesVisited >= MAX_SEARCH_FILES || state.results.length >= state.resultLimit) break;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(startDirectory, entry.name);
    if (entry.isDirectory()) {
      if (SEARCH_SKIP_DIRECTORIES.has(entry.name.toLowerCase())) continue;
      try {
        const child = await realpath(fullPath);
        if (isWithin(state.searchRoot, child)) await walkFiles(child, state, onFile);
      } catch {
        state.directoriesSkipped += 1;
      }
    } else if (entry.isFile()) {
      state.filesVisited += 1;
      await onFile(fullPath, entry.name);
    }
  }
}

async function findFirstTextMatch(filePath, needle) {
  const input = createReadStream(filePath, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  try {
    for await (const line of lines) {
      lineNumber += 1;
      if (line.toLowerCase().includes(needle)) {
        lines.close();
        input.destroy();
        return { lineNumber, snippet: line.trim().slice(0, 240) };
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return null;
}

export async function registerWorkspaceTools(server, options = {}) {
  const defaultWorkspaceRoot = path.resolve(options.defaultWorkspaceRoot || process.env.WORKSPACE_ROOT || process.cwd());
  const dataDir = options.dataDir || process.env.UNIFIED_MCP_DATA_DIR || path.resolve('data');
  const settingsPath = path.resolve(process.env.WORKSPACE_SETTINGS_PATH || path.join(dataDir, 'workspace-settings.json'));
  const fallbackRoot = process.env.WORKSPACE_ROOT || defaultWorkspaceRoot;
  await ensureSettingsFile(settingsPath, fallbackRoot);
  let settings = await readSettingsFile(settingsPath, fallbackRoot);
  let settingsError = null;
  // registerTool() creates tools enabled by default in the MCP SDK.
  // Start from that real state so Safe Mode explicitly disables edit on startup.
  let editEnabled = true;
  let editTool;
  const repeatedReads = createRepeatGuard();
  const repeatedSearches = createRepeatGuard();

  function applyPermissionMode(next) {
    const shouldEnable = next.permissionMode === 'operator';
    if (!editTool || shouldEnable === editEnabled) return;
    if (shouldEnable) editTool.enable();
    else editTool.disable();
    editEnabled = shouldEnable;
  }

  async function refreshSettings() {
    try {
      settings = await readSettingsFile(settingsPath, fallbackRoot);
      settingsError = null;
      applyPermissionMode(settings);
      return settings;
    } catch (error) {
      settingsError = error.message;
      throw new Error(`Workspace settings are invalid; the last valid settings remain active. ${error.message}`);
    }
  }

  function getSettingsOrThrow() {
    if (!settings) throw new Error('Workspace settings have not loaded.');
    if (settingsError) throw new Error(`Workspace settings need attention: ${settingsError}`);
    return settings;
  }

  server.registerTool('read', {
    description: 'List a directory or read a text file. Returns exact line ranges and the file length. Repeated reads of the same unchanged file use a cached line index so requested ranges can be retrieved without rescanning earlier lines. In Restricted mode, relative paths start at the selected folder. In Unrestricted mode, relative paths start at the configured workspace folder; absolute paths can address other locations.',
    inputSchema: z.object({
      path: z.string().default('.'),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
    }),
  }, async ({ path: requestedPath, start_line, end_line }) => {
    try {
      const currentSettings = await refreshSettings();
      const target = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
      const info = await stat(target);
      const displayPath = currentSettings.accessMode === 'restricted'
        ? (path.relative(currentSettings.allowedRoot, target) || '.')
        : target;
      if (info.isDirectory()) {
        const entries = (await readdir(target, { withFileTypes: true }))
          .filter((entry) => !entry.isSymbolicLink())
          .sort((a, b) => a.name.localeCompare(b.name));
        const shown = entries.slice(0, MAX_DIRECTORY_ENTRIES)
          .map((entry) => `${entry.isDirectory() ? '[DIR] ' : '[FILE] '}${entry.name}`);
        const suffix = entries.length > MAX_DIRECTORY_ENTRIES
          ? `\n... ${entries.length - MAX_DIRECTORY_ENTRIES} more entries omitted.` : '';
        return textResult(`${displayPath}\n${shown.join('\n')}${suffix}`);
      }
      if (!info.isFile()) throw new Error('Only folders and regular text files can be read.');
      const first = start_line ?? 1;
      const requestedLast = end_line ?? (first + currentSettings.maxReadLines - 1);
      const fileVersion = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      const repeated = repeatedReads(`${target}|${fileVersion}|${first}|${requestedLast}`);
      if (repeated > 2) {
        return errorResult(new Error('Loop protection: this exact file range has already been returned twice without the file changing. Use the previous result or request a different range.'));
      }
      const result = await readFileRange(target, first, requestedLast, currentSettings);
      if (!result.selected.length) {
        if (result.lineTooLong) {
          return textResult(`${displayPath}\nLine ${result.blockedLine ?? first} exceeds the current ${currentSettings.maxReadChars.toLocaleString()}-character read limit. Increase the character limit or request a later line. No partial line was returned.`);
        }
        return textResult(`${displayPath}\nNo lines returned. The file contains ${result.totalLines} lines; requested start_line ${first} is past its end.`);
      }
      const notices = [];
      if (result.capped) notices.push(`The request was capped at ${currentSettings.maxReadLines} lines.`);
      if (result.moreLines) notices.push(`More lines remain. The next line is ${result.nextLine}; the file contains ${result.totalLines} lines.`);
      if (result.lineTooLong) notices.push(`Line ${result.blockedLine ?? result.nextLine} alone exceeds the ${currentSettings.maxReadChars.toLocaleString()}-character limit; no partial line was returned.`);
      else if (result.truncated) notices.push(`The response reached the ${currentSettings.maxReadChars.toLocaleString()}-character output limit. Only complete lines were returned; continue at the reported next line.`);
      if (result.indexFallback) notices.push('This very large file used sequential reading because a full line index would be too large to cache.');
      const header = `${displayPath}\nLines ${first}-${result.endLine} of ${result.totalLines ?? 'at least ' + result.endLine}:`;
      return textResult(`${header}\n${result.selected.join('\n')}${notices.length ? `\n\n${notices.join(' ')}` : ''}`);
    } catch (error) { return errorResult(error); }
  });

  server.registerTool('search', {
    description: 'Search file names and text contents under a directory. Searches text as a stream rather than loading each file fully into memory. Recursive search skips common generated/dependency folders and binary file types. In Restricted mode, relative paths start at the selected folder. In Unrestricted mode, relative paths start at the configured workspace folder; absolute paths can address other locations.',
    inputSchema: z.object({
      query: z.string().min(1).max(200),
      path: z.string().default('.'),
      limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS).default(20),
    }),
  }, async ({ query, path: requestedPath, limit }) => {
    try {
      const currentSettings = await refreshSettings();
      const start = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
      const info = await stat(start);
      if (!info.isDirectory()) throw new Error('Search path must be a folder.');
      const repeated = repeatedSearches(`${start}|${query.toLocaleLowerCase()}|${limit}`);
      if (repeated > 2) {
        return errorResult(new Error('Loop protection: this exact search was already run twice recently. Use the previous results or change the search terms or folder.'));
      }
      const needle = query.toLocaleLowerCase();
      const state = { filesVisited: 0, directoriesSkipped: 0, results: [], resultLimit: limit, searchRoot: start };
      await walkFiles(start, state, async (fullPath, name) => {
        const displayPath = currentSettings.accessMode === 'restricted'
          ? path.relative(currentSettings.allowedRoot, fullPath) : fullPath;
        if (name.toLocaleLowerCase().includes(needle)) {
          state.results.push(`${displayPath} [filename match]`);
          return;
        }
        if (SEARCH_SKIP_EXTENSIONS.has(path.extname(name).toLowerCase())) return;
        try {
          const fileInfo = await stat(fullPath);
          if (fileInfo.size > MAX_SEARCH_FILE_BYTES) return;
          const match = await findFirstTextMatch(fullPath, needle);
          if (match) state.results.push(`${displayPath}:${match.lineNumber}: ${match.snippet}`);
        } catch {
          // Unreadable or changing files are skipped; the search continues.
        }
      });
      const includedResults = [];
      let outputChars = 0;
      let omittedResults = 0;
      for (const result of state.results) {
        const extra = result.length + (includedResults.length ? 1 : 0);
        if (outputChars + extra > MAX_SEARCH_CHARS) { omittedResults += 1; continue; }
        includedResults.push(result);
        outputChars += extra;
      }
      const output = includedResults.length ? includedResults.join('\n') : (state.results.length ? 'Matches were found, but the first result exceeds the output limit.' : 'No matches found.');
      const notes = [`Searched ${state.filesVisited} files.`];
      if (omittedResults) notes.push(`Omitted ${omittedResults} additional matches to keep the response within the output limit.`);
      if (state.directoriesSkipped) notes.push(`Skipped ${state.directoriesSkipped} unreadable directories.`);
      if (state.filesVisited >= MAX_SEARCH_FILES) notes.push(`Search stopped after ${MAX_SEARCH_FILES.toLocaleString()} files.`);
      return textResult(`${output}\n\n${notes.join(' ')}`);
    } catch (error) { return errorResult(error); }
  });

  editTool = server.registerTool('edit', {
    description: 'Operator Mode only. Create, overwrite, or precisely replace file contents; create folders; move or rename files; or delete files. This tool is unavailable in Safe Mode. In Restricted mode, all source and destination paths must remain within the selected folder.',
    inputSchema: z.object({
      path: z.string().min(1),
      operation: z.enum(['create', 'overwrite', 'replace', 'create_directory', 'move', 'rename', 'delete']),
      content: z.string().optional(),
      find: z.string().optional(),
      replacement: z.string().optional(),
      destination: z.string().optional(),
    }),
  }, async ({ path: requestedPath, operation, content, find, replacement, destination }) => {
    try {
      const currentSettings = await refreshSettings();
      if (currentSettings.permissionMode !== 'operator') throw new Error('Workspace is in Safe Mode. Switch to Operator Mode before making changes.');
      if (operation === 'delete') {
        const target = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
        const info = await stat(target);
        if (!info.isFile()) throw new Error('Delete currently supports files only; folders cannot be deleted.');
        await rm(target);
        invalidateLineIndex(target);
        return textResult(`Deleted ${target}.`);
      }
      if (operation === 'move' || operation === 'rename') {
        if (!destination?.trim()) throw new Error('destination is required for move or rename.');
        const source = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
        const sourceInfo = await stat(source);
        if (!sourceInfo.isFile()) throw new Error('Move and rename currently support files only.');
        let destinationInput = destination.trim();
        if (operation === 'rename' && !path.isAbsolute(destinationInput) && !hasPathSeparator(destinationInput)) {
          destinationInput = path.join(path.dirname(requestedPath), destinationInput);
        }
        const target = await resolveNewPath(destinationInput, currentSettings, defaultWorkspaceRoot);
        try {
          await stat(target);
          throw new Error('The destination already exists; no file was moved or overwritten.');
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        await rename(source, target);
        invalidateLineIndex(source);
        invalidateLineIndex(target);
        return textResult(`${operation === 'rename' ? 'Renamed' : 'Moved'} file to ${target}.`);
      }
      const target = await resolveNewPath(requestedPath, currentSettings, defaultWorkspaceRoot);
      if (operation === 'create_directory') {
        await mkdir(target);
        return textResult(`Created directory ${target}.`);
      }
      if (operation === 'create') {
        if (content === undefined) throw new Error('content is required for create.');
        await writeFile(target, content, { encoding: 'utf8', flag: 'wx' });
        invalidateLineIndex(target);
        return textResult(`Created ${target}.`);
      }
      if (operation === 'overwrite') {
        if (content === undefined) throw new Error('content is required for overwrite.');
        const existing = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
        const info = await stat(existing);
        if (!info.isFile()) throw new Error('Overwrite only supports existing files.');
        await writeFile(existing, content, 'utf8');
        invalidateLineIndex(existing);
        return textResult(`Overwrote ${existing}.`);
      }
      if (operation === 'replace') {
        if (!find) throw new Error('find is required for replace.');
        if (replacement === undefined) throw new Error('replacement is required for replace.');
        const existing = await resolveExistingPath(requestedPath, currentSettings, defaultWorkspaceRoot);
        const info = await stat(existing);
        if (!info.isFile()) throw new Error('Replace only supports existing files.');
        const original = await readFile(existing, 'utf8');
        const firstIndex = original.indexOf(find);
        if (firstIndex === -1) throw new Error('The exact text to replace was not found; no changes were made.');
        if (original.indexOf(find, firstIndex + find.length) !== -1) throw new Error('The text occurs more than once; provide a more specific passage. No changes were made.');
        const updated = original.slice(0, firstIndex) + replacement + original.slice(firstIndex + find.length);
        await writeFile(existing, updated, 'utf8');
        invalidateLineIndex(existing);
        return textResult(`Updated one matching passage in ${existing}.`);
      }
      throw new Error('Unsupported edit operation.');
    } catch (error) { return errorResult(error); }
  });

  applyPermissionMode(settings);
  try {
    const watcher = watch(path.dirname(settingsPath), (eventType, filename) => {
      if (!filename || filename.toString() === path.basename(settingsPath)) {
        void refreshSettings().catch((error) => console.error(`Workspace settings reload failed: ${error.message}`));
      }
    });
    watcher.on('error', (error) => console.error(`Workspace settings watcher error: ${error.message}`));
  } catch (error) {
    console.error(`Workspace settings watcher could not start: ${error.message}`);
  }
  return { settingsPath, getSettings: () => settings, refreshSettings };
}

