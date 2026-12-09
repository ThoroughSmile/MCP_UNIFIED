import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'unified-memory-test-'));
process.env.UNIFIED_MCP_DATA_DIR = dataDir;
process.env.MEMORY_HOME = path.join(dataDir, 'memory');
const store = await import('../memory-store.mjs');

test('initializes separate blank memory profiles', () => {
  const state = store.initializeMemoryHome();
  assert.equal(state.created.length, 3);
  assert.equal(state.activeMemoryFile, 'Qwen 4B Personal.sqlite');
  assert.equal(store.listMemoryFiles().length, 3);
});

test('remember updates an existing identity instead of duplicating it', () => {
  const fileName = store.getActiveMemory().fileName;
  const first = store.saveMemory({ fileName, category: 'project', scope: 'AdventureBot', title: 'Rebirth mechanics', content: 'Base cost is 100 gold.' });
  const second = store.saveMemory({ fileName, category: 'project', scope: 'AdventureBot', title: 'Rebirth mechanics', content: 'Base cost is 100 gold; multiplier is 1.5.' });
  assert.equal(first.saved, 'created');
  assert.equal(second.saved, 'updated');
  assert.equal(store.listMemories(fileName).length, 1);
});

test('FTS recall finds relevant memories and respects category and limit', () => {
  const fileName = store.getActiveMemory().fileName;
  store.saveMemory({ fileName, category: 'general', scope: '', title: 'Cooking notes', content: 'Use paprika and cumin.' });
  store.saveMemory({ fileName, category: 'project', scope: 'AdventureBot', title: 'Rebirth formula', content: 'The rebirth cost multiplier is one point five.' });
  const results = store.listMemoriesForModel('rebirth formul', 'project', 1);
  assert.equal(results.memories.length, 1);
  assert.equal(results.memories[0].title, 'Rebirth formula');
});

test('memory copy preserves entries and skips duplicates', () => {
  const source = store.getActiveMemory().fileName;
  const destination = 'Qwen 0.8B Personal.sqlite';
  const row = store.listMemories(source).find((item) => item.title === 'Rebirth formula');
  const first = store.copyMemories(source, destination, [row.id]);
  const second = store.copyMemories(source, destination, [row.id]);
  assert.deepEqual(first, { copied: 1, skipped: 0, total: 1 });
  assert.deepEqual(second, { copied: 0, skipped: 1, total: 1 });
});

test('active profile can be switched and the model-facing save follows it', () => {
  store.setActiveMemoryFile('Qwen 0.8B Personal.sqlite');
  const saved = store.saveMemoryForModel({ category: 'progress', scope: 'Test', title: 'Active profile', content: 'This is saved to the selected profile.' });
  assert.equal(saved.fileName, 'Qwen 0.8B Personal.sqlite');
  assert.equal(store.getActiveMemory().fileName, 'Qwen 0.8B Personal.sqlite');
  assert.equal(store.listMemories(saved.fileName).length, 2);
});

test.after(async () => {
  await rm(dataDir, { recursive: true, force: true });
});
