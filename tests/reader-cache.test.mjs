import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import * as integrity from '../lib/readerIntegrity.mjs';

const require = createRequire(import.meta.url);
function load(file, mocks = {}) {
  const output = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', output)(exports, key => mocks[key] ?? require(key));
  return exports;
}

test('concurrent chapter reads share only in-flight auth, skip missing translations and retain translated files', async () => {
  let auth = 0;
  const downloads = [], updates = [];
  const client = {
    auth: { async getUser() { auth++; return { data: { user: { id: 'u' } } }; } },
    from(table) {
      let chapter;
      return {
        select() { assert.equal(table, 'novel_chapters'); return this; },
        update(patch) { assert.equal(table, 'novel_projects'); updates.push(patch); return this; },
        eq(key, value) { if (key === 'id') chapter = value; return this; },
        async maybeSingle() {
          return { data: {
            id: chapter, reader_storage_path: chapter + '/reader', status: chapter === 't' ? 'translated' : 'fetched',
            ...(chapter === 't' ? { translated_storage_provider: 'supabase', translated_storage_path: 'translation' } : {}),
          } };
        },
      };
    },
    storage: { from: () => ({ download: async path => {
      downloads.push(path);
      return { data: new Blob([path]) };
    } }) },
  };
  const { supabaseStore: store } = load('lib/cloudStorage.ts', {
    '@/lib/supabase': { getSupabase: () => client }, '@/lib/novelMemory': {}, '@/lib/readerIntegrity.mjs': integrity,
  });
  await Promise.all(['1','2'].map(id => store.getChapterContent('p', id)));
  assert.equal(auth, 1);
  assert.deepEqual(downloads.sort(), ['1/reader', '2/reader']);
  const saved = await store.getChapterContent('p', 't');
  assert.equal(auth, 2);
  assert.equal(saved.translatedText, 'translation');
  assert.equal(saved.preProofreadText, 'u/p/t/pre-proofread.txt');
  await store.updateProject('p', { lastReadChapterId: 't' }, { skipReload: true });
  assert.equal(updates[0].last_read_chapter_id, 't');
});

test('Reader prepares two saved chapters, reuses each on Next and never contacts the source for them', async t => {
  const chapters = [1,2,3,4,5].map(n => ({
    url: 'https://example.org/read/' + n, title: 'chapter ' + n, id: String(n), order: n, status: 'fetched',
  }));
  const reads = [], progress = [], remote = [];
  const store = {
    getProject: async () => ({ id: 'p', title: 'Book', chapters, glossary: {}, wordReplacements: [] }),
    getChapterContent: async (_, id) => {
      reads.push(id);
      return { ...chapters[Number(id) - 1], readerContent: '<p>body ' + id + '</p>' };
    },
    updateProject: async (_, patch, options) => progress.push([patch.lastReadChapterId, options?.skipReload]),
  };
  const dom = new JSDOM('<div id="root"></div>', {
    url: 'http://localhost/read?projectId=p&chapterId=1&url=' + encodeURIComponent(chapters[0].url),
  });
  const { window } = dom;
  window.scrollTo = () => {};
  const previous = {};
  for (const [key, value] of Object.entries({ window, document: window.document, localStorage: window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true })) {
    previous[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const noop = async () => {};
  const chapterFetch = load('lib/chapterFetch.ts', { './shuba': {}, './nativeBrowserFetch': {} });
  const Reader = load('app/read/page.tsx', {
    '@/lib/storage': { getStore: () => store }, '@/lib/readerIntegrity.mjs': integrity,
    '@/lib/chapterFetch': { ...chapterFetch, fetchChapterContent: async url => remote.push(url) },
    '@/lib/readerPrefs': load('lib/readerPrefs.ts'), '@/lib/shuba': load('lib/shuba.ts'),
    '@/lib/globalDictionary': { loadGlobalDictionaryEntries: noop }, '@/lib/ai': {}, '@/lib/novelMemory': {},
    '@/lib/cloudPreferences': { loadCloudReadingHistory: noop, saveCloudReadingHistory: noop,
      loadCloudReaderSettings: noop, saveCloudReaderSettings: noop },
    '@/components/DetectedGlossaryModal': {}, '@/lib/wordReplacements': { applyWordReplacementsToHtml: html => html },
  }).default;
  await act(async () => root.render(React.createElement(Reader)));
  assert.deepEqual(reads, ['1','2','3']);
  for (const n of [2,3]) {
    await act(async () => document.querySelector('button[aria-label="ตอนถัดไป"]').click());
    assert.match(document.body.textContent, new RegExp('body ' + n));
    assert.equal(new URL(window.location.href).searchParams.get('chapterId'), String(n));
    assert.equal(reads.length, n + 2);
  }
  assert.deepEqual(reads, ['1','2','3','4','5']);
  assert.deepEqual(progress, [['1',true],['2',true],['3',true]]);
  assert.deepEqual(remote, []);
});
