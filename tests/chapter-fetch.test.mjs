import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import * as integrity from '../lib/readerIntegrity.mjs';

function load(path, bindings, fetch) {
  const js = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', 'fetch', 'console', js)(exports, () => bindings, fetch, { info() {} });
  return exports;
}
const url = 'https://example.org/1';
const page = { url, html: '<p>chapter</p>' };
const ok = { content: page.html, textContent: 'chapter' };
function setup({ native = false, android = true, status = 200, hiddenError, content = ok } = {}) {
  const calls = [];
  const api = load('lib/chapterFetch.ts', {
    prefersNativeBrowser: () => android && native,
    rememberNativeBrowser: () => { if (android) native = true; },
    prefetchWithNativeBrowser: async () => {
      if (!android) return null;
      calls.push('hidden');
      if (hiddenError) throw hiddenError;
      return page;
    },
    fetchWithNativeBrowser: async () => {
      if (!android) return null;
      calls.push('manual');
      return page;
    },
  }, async (_, opts) => {
    const supplied = JSON.parse(opts.body).html;
    calls.push(supplied ? 'parse' : 'direct');
    if (!supplied && status !== 200) return Response.json({ error: 'source ' + status }, { status });
    return Response.json(content);
  });
  return { calls, ...api, run: (mode, force, current) => api.fetchChapterContent(url, 'project', mode, force, current) };
}

test('direct succeeds without opening Android', async () => {
  const f = setup();
  assert.deepEqual(await f.run('read'), ok);
  assert.deepEqual(f.calls, ['direct']);
});
test('a verified session serves reads, queue and prefetch without prompting', async () => {
  const f = setup({ status: 428 });
  for (const mode of ['read', 'queue', 'prefetch']) await f.run(mode);
  assert.deepEqual(f.calls, ['direct', 'hidden', 'parse', 'hidden', 'parse', 'hidden', 'parse']);
});
test('failed background verification stays silent and next read prompts once', async () => {
  const f = setup({ status: 428, hiddenError: Error('CAPTCHA') });
  await assert.rejects(f.run('prefetch'), /CAPTCHA/);
  await f.run('read');
  assert.deepEqual(f.calls, ['direct', 'hidden', 'manual', 'parse']);
});
test('web preserves original challenge and API errors never open UI', async () => {
  for (const status of [428, 413, 429, 500]) {
    const f = setup({ android: status !== 428, status });
    await assert.rejects(f.run('queue'), new RegExp('source ' + status));
    assert.deepEqual(f.calls, ['direct']);
  }
});
test('navigation away prevents opening browser and force refresh stays interactive', async () => {
  const f = setup({ native: true });
  await assert.rejects(f.run('read', false, () => false));
  await f.run('read', true);
  assert.deepEqual(f.calls, ['manual', 'parse']);
});
test('empty chapter is rejected and hidden 429 stops the queue', async () => {
  await assert.rejects(setup({ content: { ...ok, textContent: '  ' } }).run('read'), /เนื้อหา/);
  const f = setup({ native: true, hiddenError: Object.assign(Error('slow down'), { code: 'RATE_LIMITED' }) });
  await assert.rejects(f.run('queue'), /slow down/);
  await assert.rejects(f.run('read'), /จำกัด/);
  assert.deepEqual(f.calls, ['hidden']);
});
test('simultaneous readers share one job even before metadata resolves, and retries work', async () => {
  const f = setup();
  const jobs = new Map();
  const start = () => f.runOnce(jobs, url, () => f.run('prefetch'));
  const first = start();
  assert.equal(first, start());
  await first;
  assert.deepEqual(f.calls, ['direct']);
  await assert.rejects(f.runOnce(jobs, url, async () => { throw Error('store'); }));
  assert.equal(jobs.size, 0);
  await start();
  assert.equal(f.calls.length, 2);
});
test('direct rate limit takes precedence over challenge HTML', async () => {
  const api = load('lib/fetchHtml.ts', integrity, async () => new Response('<form id="challenge-form">', { status: 429 }));
  await assert.rejects(api.fetchArticleHtml(url), api.FetchRateLimitError);
});

// Execute the actual JS embedded in the Android plugin, including its Java string escaping.
test('live WebView probes and captures reject a challenge appearing between polls', () => {
  const java = readFileSync('packages/capacitor-browser-fetch/android/src/main/java/com/blackzecond/novelcrawler/browserfetch/BrowserFetchPlugin.java', 'utf8');
  const check = java.split('String PAGE_CHECK =')[1].split('@PluginMethod')[0].trim().slice(0, -1);
  const scripts = [...java.matchAll(/String (probeScript|captureScript|script) = (.*PAGE_CHECK.*);/g)];
  assert.equal(scripts.length, 4);
  const dom = new JSDOM('<body><p>Just a moment, she said.</p></body>', { url });
  const { document, location } = dom.window;
  Object.defineProperty(document, 'readyState', { value: 'complete' });
  document.body.innerText = document.body.textContent;
  for (const expandToc of [true, false]) {
    for (const [, name, expression] of scripts) {
      const script = vm.runInNewContext(expression, { PAGE_CHECK: vm.runInNewContext(check), expandToc });
      const run = () => JSON.parse(vm.runInNewContext(script, { document, location }));
      assert.equal(name === 'probeScript' ? run().challenge : !!run().html, name !== 'probeScript');
      document.body.id = 'challenge-running';
      if (name === 'script') assert.equal(run(), null);
      else assert.equal(run().challenge, true);
      document.body.id = '';
    }
  }
  dom.window.close();
});
