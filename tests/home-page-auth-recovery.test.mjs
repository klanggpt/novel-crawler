import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Module from 'node:module';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const integrity = await import('../lib/readerIntegrity.mjs');
const deferred = () => {
  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
};

function compileTsModule(filePath, mocks) {
  const absolutePath = resolve(filePath);
  const source = readFileSync(absolutePath, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const compiled = new Module(absolutePath);
  compiled.filename = absolutePath;
  compiled.paths = Module._nodeModulePaths(dirname(absolutePath));
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    compiled._compile(output, absolutePath);
  } finally {
    Module._load = originalLoad;
  }
  return compiled.exports;
}

function makeSupabase(state) {
  return {
    auth: {
      getSession: async () => {
        state.getSessionCalls += 1;
        const result = state.sessionResults.shift();
        return typeof result === 'function' ? result() : result;
      },
      getUser: async () => {
        state.getUserCalls += 1;
        const result = state.userResults.shift() ?? { data: { user: { id: 'account-A' } }, error: null };
        return typeof result === 'function' ? result() : result;
      },
      onAuthStateChange: (callback) => {
        state.authCallback = callback;
        return { data: { subscription: { unsubscribe() {} } } };
      },
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: state.preferenceRows.shift() ?? null,
            error: null,
          }),
        }),
      }),
    }),
  };
}

async function mountHomePage(state, { localHistory = [] } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const previousGlobals = {};
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'getComputedStyle']) {
    previousGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }
  const setGlobal = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  setGlobal('window', dom.window);
  setGlobal('document', dom.window.document);
  setGlobal('navigator', dom.window.navigator);
  setGlobal('HTMLElement', dom.window.HTMLElement);
  setGlobal('Node', dom.window.Node);
  setGlobal('Event', dom.window.Event);
  setGlobal('MouseEvent', dom.window.MouseEvent);
  setGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.localStorage.setItem('novel_history', JSON.stringify(localHistory));

  const supabase = makeSupabase(state);
  const cloudModule = compileTsModule('lib/cloudPreferences.ts', {
    '@/lib/supabase': { getSupabase: () => supabase, isSupabaseConfigured: () => true },
  });
  const project = {
    id: 'project-A',
    title: 'นิยายบัญชี A',
    host: 'example.com',
    chapters: [
      { id: 'chapter-A', url: '/chapter/A', title: 'ตอน A', status: 'fetched' },
      { id: 'chapter-B', url: '/chapter/B', title: 'ตอน B', status: 'fetched' },
    ],
    updatedAt: 10,
    coverUrl: null,
    lastReadChapterId: null,
  };
  const store = { createProject: state.createProject, listProjects: async () => {
    state.listProjectsCalls += 1;
    const nextError = state.listProjectsErrors?.shift();
    if (nextError) throw nextError;
    return state.projects ?? [project];
  } };
  const router = { replace: (url) => { state.redirects.push(url); }, push() {} };
  const iconStub = new Proxy({}, { get: () => () => null });
  const mocks = {
    'next/navigation': { useRouter: () => router },
    // Keep this isolated jsdom harness focused on shelf behavior rather than
    // Next.js Link's viewport-prefetch implementation (which needs browser APIs).
    'next/link': ({ href, children, ...props }) => React.createElement('a', { href, ...props }, children),
    'lucide-react': iconStub,
    '@/lib/storage': { getLocalProjectsForMigration: () => [], getStore: () => store },
    '@/lib/supabase': { getSupabase: () => supabase, isSupabaseConfigured: () => true },
    '@/lib/readerPrefs': {
      applySavedTheme() {},
      loadReaderSettings: () => ({ theme: 'light' }),
      saveReaderSettings() {},
    },
    '@/lib/cloudPreferences': {
      loadCloudReaderSettings: async () => null,
      saveCloudReaderSettings: async () => {},
      loadCloudReadingHistory: cloudModule.loadCloudReadingHistory,
    },
    '@/lib/readerIntegrity.mjs': integrity,
    '@/lib/shuba': compileTsModule('lib/shuba.ts', {}),
    '@/lib/nativeBrowserFetch': { fetchWithNativeBrowser: state.browser ?? (async () => null), rememberNativeBrowser() {} },
    '@/lib/novelMemory': { exportNovelMemoryBundle: async () => ({}) },
    '@/components/NovelCover': () => null,
  };
  const pageModule = compileTsModule('app/page.tsx', mocks);
  const rootElement = dom.window.document.getElementById('root');
  const root = createRoot(rootElement);
  await act(async () => {
    root.render(React.createElement(pageModule.default));
    await new Promise((resolve) => setImmediate(resolve));
  });

  return {
    dom,
    state,
    async flush() {
      await act(async () => {
        for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
      });
    },
    async clickRetry() {
      const button = [...dom.window.document.querySelectorAll('button')]
        .find((node) => node.textContent.includes('ลองโหลดอีกครั้ง'));
      assert.ok(button, 'retry button should be visible');
      await act(async () => {
        button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
    },
    async unmount() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of Object.entries(previousGlobals)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
      delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

const historyA = { projectId: 'project-A', url: '/chapter/A', title: 'ตอน A', readAt: 200 };
const localHistoryB = [{ projectId: 'project-A', url: '/chapter/B', title: 'ตอน B', readAt: 100 }];
const sessionA = { data: { session: { user: { id: 'account-A' } } }, error: null };
const authError = { message: 'temporary auth network failure' };
const preferences = (reading_history) => ({ reader_settings: null, ai_settings: null, reading_history });

test('home page keeps the last cloud chapter when same-account getUser returns an auth error', async () => {
  const state = {
    getSessionCalls: 0,
    getUserCalls: 0,
    listProjectsCalls: 0,
    redirects: [],
    sessionResults: [sessionA],
    userResults: [
      { data: { user: { id: 'account-A' } }, error: null },
      { data: { user: null }, error: authError },
    ],
    preferenceRows: [preferences([historyA])],
  };
  const app = await mountHomePage(state, { localHistory: localHistoryB });
  try {
    await app.flush();
    const readLink = () => app.dom.window.document.querySelector('a[aria-label="อ่านต่อ นิยายบัญชี A ตอน ตอน A"]');
    assert.ok(readLink(), 'cloud chapter A should be selected on the first successful load');
    app.state.authCallback('SIGNED_IN', { user: { id: 'account-A' } });
    await app.flush();
    assert.equal(state.getUserCalls, 2);
    assert.equal(new URL(readLink().href).searchParams.get('url'), '/chapter/A',
      'a transient auth verification failure must not replace the last successful cloud snapshot with local chapter B');
  } finally {
    await app.unmount();
  }
});

test('home page clears the previous cloud chapter for a missing preference row, null history, or empty array', async () => {
  for (const emptyPreferences of [null, preferences(null), preferences([])]) {
    const state = {
      getSessionCalls: 0,
      getUserCalls: 0,
      listProjectsCalls: 0,
      redirects: [],
      sessionResults: [sessionA],
      userResults: [
        { data: { user: { id: 'account-A' } }, error: null },
        { data: { user: { id: 'account-A' } }, error: null },
      ],
      preferenceRows: [preferences([historyA]), emptyPreferences],
    };
    const app = await mountHomePage(state);
    try {
      await app.flush();
      assert.ok(app.dom.window.document.querySelector('a[aria-label="อ่านต่อ นิยายบัญชี A ตอน ตอน A"]'));
      app.state.authCallback('SIGNED_IN', { user: { id: 'account-A' } });
      await app.flush();
      assert.equal(app.dom.window.document.querySelector('a[aria-label="อ่านต่อ นิยายบัญชี A ตอน ตอน A"]'), null,
        'a successful empty cloud response must clear old cloud history');
    } finally {
      await app.unmount();
    }
  }
});

test('home page retry rechecks the session after the initial getSession failure', async () => {
  const retrySession = deferred();
  const state = {
    getSessionCalls: 0,
    getUserCalls: 0,
    listProjectsCalls: 0,
    redirects: [],
    sessionResults: [
      { data: { session: null }, error: authError },
      () => retrySession.promise,
    ],
    userResults: [{ data: { user: { id: 'account-A' } }, error: null }],
    preferenceRows: [preferences([])],
  };
  const app = await mountHomePage(state);
  try {
    await app.flush();
    assert.equal(state.getSessionCalls, 1);
    assert.equal(state.listProjectsCalls, 0);
    assert.ok(app.dom.window.document.querySelector('[role="alert"]'));
    await app.clickRetry();
    assert.equal(state.getSessionCalls, 2, 'retry must repeat the failed session request');
    assert.equal(state.listProjectsCalls, 0, 'project loading waits until session resolution');
    assert.equal(app.dom.window.document.querySelector('#novel-toc-url'), null,
      'the empty-library form must stay hidden while session retry is pending');
    retrySession.resolve(sessionA);
    await app.flush();
    assert.equal(state.listProjectsCalls, 1);
    assert.ok(app.dom.window.document.body.textContent.includes('นิยายบัญชี A'));
    assert.equal(app.dom.window.document.querySelector('#novel-toc-url'), null);
  } finally {
    await app.unmount();
  }
});

test('home page allows another session retry after the service remains offline', async () => {
  const state = {
    getSessionCalls: 0,
    getUserCalls: 0,
    listProjectsCalls: 0,
    redirects: [],
    sessionResults: [
      { data: { session: null }, error: authError },
      { data: { session: null }, error: authError },
      sessionA,
    ],
    userResults: [{ data: { user: { id: 'account-A' } }, error: null }],
    preferenceRows: [preferences([])],
  };
  const app = await mountHomePage(state);
  try {
    await app.flush();
    await app.clickRetry();
    await app.flush();
    assert.equal(state.getSessionCalls, 2);
    assert.ok(app.dom.window.document.querySelector('[role="alert"]'));
    assert.ok([...app.dom.window.document.querySelectorAll('button')].some((button) => button.textContent.includes('ลองโหลดอีกครั้ง')));
    assert.equal(app.dom.window.document.querySelector('#novel-toc-url'), null);
    await app.clickRetry();
    await app.flush();
    assert.equal(state.getSessionCalls, 3);
    assert.equal(state.listProjectsCalls, 1);
    assert.ok(app.dom.window.document.body.textContent.includes('นิยายบัญชี A'));
  } finally {
    await app.unmount();
  }
});

test('home page routes to login when a retried session is confirmed signed out', async () => {
  const state = {
    getSessionCalls: 0,
    getUserCalls: 0,
    listProjectsCalls: 0,
    redirects: [],
    sessionResults: [
      { data: { session: null }, error: authError },
      { data: { session: null }, error: null },
    ],
    userResults: [],
    preferenceRows: [],
  };
  const app = await mountHomePage(state);
  try {
    await app.flush();
    await app.clickRetry();
    await app.flush();
    assert.deepEqual(state.redirects, ['/login']);
    assert.equal(state.listProjectsCalls, 0);
    assert.equal(app.dom.window.document.querySelector('#novel-toc-url'), null);
  } finally {
    await app.unmount();
  }
});

test('retry after a project-list failure does not recheck the known session', async () => {
  const state = {
    getSessionCalls: 0,
    getUserCalls: 0,
    listProjectsCalls: 0,
    listProjectsErrors: [new Error('temporary project-list failure')],
    redirects: [],
    sessionResults: [sessionA],
    userResults: [{ data: { user: { id: 'account-A' } }, error: null }],
    preferenceRows: [preferences([])],
  };
  const app = await mountHomePage(state);
  try {
    await app.flush();
    assert.ok(app.dom.window.document.querySelector('[role="alert"]'));
    await app.clickRetry();
    await app.flush();
    assert.equal(state.getSessionCalls, 1);
    assert.equal(state.listProjectsCalls, 2);
    assert.ok(app.dom.window.document.body.textContent.includes('นิยายบัญชี A'));
  } finally {
    await app.unmount();
  }
});

test('late initial session response cannot replace the account activated by a newer auth event', async () => {
  const initialSession = deferred();
  const projectB = {
    id: 'project-B',
    title: 'นิยายบัญชี B',
    host: 'example.net',
    chapters: [],
    updatedAt: 20,
    coverUrl: null,
    lastReadChapterId: null,
  };
  const state = {
    getSessionCalls: 0,
    getUserCalls: 0,
    listProjectsCalls: 0,
    redirects: [],
    projects: [projectB],
    sessionResults: [() => initialSession.promise],
    userResults: [{ data: { user: { id: 'account-B' } }, error: null }],
    preferenceRows: [preferences([])],
  };
  const app = await mountHomePage(state);
  try {
    state.authCallback('SIGNED_IN', { user: { id: 'account-B' } });
    await app.flush();
    assert.ok(app.dom.window.document.body.textContent.includes('นิยายบัญชี B'));
    initialSession.resolve(sessionA);
    await app.flush();
    assert.ok(app.dom.window.document.body.textContent.includes('นิยายบัญชี B'));
    assert.equal(app.dom.window.document.body.textContent.includes('นิยายบัญชี A'), false);
    assert.equal(state.listProjectsCalls, 1);
  } finally {
    await app.unmount();
  }
});

const chapterUrl = 'https://69shuba.tw/read/339477/1635260';
const indexUrl = 'https://69shuba.tw/indexlist/339477/';
const shuba = compileTsModule('lib/shuba.ts', {});
const { shubaToc } = compileTsModule('lib/shubaToc.ts', { './shuba': shuba, './readerIntegrity.mjs': integrity });
const { POST: analyze } = compileTsModule('app/api/toc/route.ts', {
  '@/lib/shuba': shuba,
  '@/lib/shubaToc': { shubaToc },
  '@/lib/fetchHtml': compileTsModule('lib/fetchHtml.ts', { '@/lib/readerIntegrity.mjs': integrity }),
  '@/lib/sites': compileTsModule('lib/sites.ts', { '@/lib/readerIntegrity.mjs': integrity }),
});
const analyzePage = (html, pageUrl = chapterUrl, url = chapterUrl) =>
  analyze({ json: async () => ({ html, pageUrl, url }) });
const onlyTitles = '<h1 id="nr_title">第15章 遠方</h1><ul class="last9">' +
  '<li><span class="ch-item" role="link">第14章</span></li>' +
  '<li><span class="ch-item" role="link">第15章</span></li></ul>' +
  '<a href="javascript:;" id="pb_next">下一章</a>';

test('69shuba distinguishes visible title-only rows from chapter URLs', async () => {
  const data = await (await analyzePage(onlyTitles)).json();
  assert.equal(data.type, 'shuba');
  assert.equal(data.selection.index, indexUrl);
  assert.equal(data.selection.unresolved, 2);
  assert.deepEqual(data.selection.chapters, []);
  assert.equal(data.selection.current.url, chapterUrl);
  assert.equal(data.selection.current.title, '第15章 遠方');
});

test('69shuba imports explicit URLs in source order, including the current chapter only once', async () => {
  const data = await (await analyzePage(`
    <a href="/book/339477/">遠方</a>
    <ul class="last9">
      <li><span class="ch-item" data-href="/read/339477/9">第1章</span></li>
      <li><span class="protected-chapter-link" data-cid-url="${chapterUrl}">第2章</span></li>
      <li><a href="${chapterUrl}#top">第2章</a></li>
      <li><a href="/read/333/444">錯誤</a></li>
      <li><a href="https://69shuba.tw.invalid/read/339477/1">錯誤</a></li>
      <li><a href="https://user@69shuba.tw/read/339477/1">錯誤</a></li>
      <li><a href="/read/339477/55" rel="next">下一章</a></li>
      <li><span role="link" data-url="/read/339477/6">第3章</span></li>
      <li><a href="/read/339477/99">第4章</a></li>
    </ul>
    <select id="indexselect-top"><option>1</option><option>2</option></select>
  `)).json();
  assert.equal(data.selection.title, '遠方');
  assert.deepEqual(data.selection.chapters.map(ch => ch.url.split('/').pop()), ['9', '1635260', '6', '99']);
  assert.deepEqual(data.selection.chapters.map(ch => ch.order), [0, 1, 2, 3]);
  assert.equal(data.selection.pageCount, 2);
  assert.equal(data.selection.unresolved, 0);
});

test('69shuba rejects other books and never imports challenge HTML or invents a chapter on a directory', async () => {
  assert.equal((await analyzePage(onlyTitles, 'https://69shuba.tw/read/123/4')).status, 422);
  assert.equal((await analyzePage('<form id="challenge-form"></form>')).status, 428);
  const data = await (await analyzePage(onlyTitles, indexUrl)).json();
  assert.equal(data.selection.current, null);
  const other = 'https://example.org/book/1';
  const generic = await (await analyzePage('<a href="/book/2">Chapter 2</a>', other, other)).json();
  assert.equal(generic.type, 'directory');
  assert.equal(generic.count, 1);
});

test('APK can start from one confirmed chapter without saving title-only rows as broken links', async () => {
  const created = [];
  const app = await mountHomePage({
    projects: [], getSessionCalls: 0, getUserCalls: 0, listProjectsCalls: 0, redirects: [],
    sessionResults: [sessionA], userResults: [{ data: { user: { id: 'account-A' } }, error: null }],
    preferenceRows: [preferences([])],
    browser: async (url, options) => {
      assert.equal(url, chapterUrl);
      assert.equal(options.expandToc, false);
      return { url, html: onlyTitles };
    },
    createProject: async (p) => { created.push(p); return { id: 'test-id' }; },
  });
  const previousFetch = globalThis.fetch;
  try {
    await app.flush();
    globalThis.fetch = async (path, opts) => {
      assert.equal(path, '/api/toc');
      return analyze({ json: async () => JSON.parse(opts.body) });
    };
    const { document, Event, HTMLInputElement } = app.dom.window;
    const input = document.querySelector('#novel-toc-url');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, chapterUrl);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { input.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await app.flush();
    assert.equal(created.length, 0);
    const button = [...document.querySelectorAll('button')].find(b => b.textContent.includes('เริ่มโปรเจกต์จากตอนนี้'));
    assert.ok(button, document.body.textContent.slice(-500));
    await act(async () => button.click());
    assert.equal(created.length, 1);
    assert.equal(created[0].sourceUrl, indexUrl);
    assert.deepEqual(created[0].chapters, [{ title: '第15章 遠方', url: chapterUrl, order: 0 }]);
  } finally {
    globalThis.fetch = previousFetch;
    await app.unmount();
  }
});

test('parse differentiates JS navigation, explicit next links and a mismatched chapter', async () => {
  const { POST } = compileTsModule('app/api/parse/route.ts', {
    '@/lib/shuba': shuba,
    '@/lib/fetchHtml': compileTsModule('lib/fetchHtml.ts', { '@/lib/readerIntegrity.mjs': integrity }),
    '@/lib/sites': compileTsModule('lib/sites.ts', { '@/lib/readerIntegrity.mjs': integrity }),
  });
  const parse = (btn, pageUrl = chapterUrl) => POST({ json: async () => ({
    url: chapterUrl, pageUrl, html: '<html><head><title>Test</title></head><body><article><h1 id="nr_title">第15章</h1><p>' +
      'A sample paragraph. '.repeat(80) + '</p></article>' + btn + '</body></html>',
  }) });
  const js = await (await parse('<a href="javascript:;" id="pb_next">下一章</a>')).json();
  assert.equal(js.nextButton, true);
  assert.equal(js.nextUrl, null);
  assert.equal(js.title, '第15章');
  const mobile = await (await parse('<div role="button"><span>下 一 章 »</span></div>')).json();
  assert.equal(mobile.nextButton, true);
  assert.equal(mobile.nextUrl, null);
  const other = await (await parse('<button>下一頁</button><span>下一章精彩預告</span>')).json();
  assert.equal(other.nextButton, undefined);
  const mixed = await (await parse('<a id="pb_next" href="javascript:;">下一章</a><span data-cid-url="/read/339477/42">下一章</span>')).json();
  assert.equal(mixed.nextUrl, 'https://69shuba.tw/read/339477/42');
  const direct = await (await parse('<button id="pb_next" data-href="/read/339477/8734">下一章</button>')).json();
  assert.equal(direct.nextUrl, 'https://69shuba.tw/read/339477/8734');
  assert.equal((await parse('', 'https://69shuba.tw/read/339477/7')).status, 422);
});
