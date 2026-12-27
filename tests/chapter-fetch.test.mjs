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
  const scripts = [...java.matchAll(/String (probeScript|captureScript|script) = ([^\n]*PAGE_CHECK[\s\S]*?);\n/g)];
  assert.equal(scripts.length, 4);
  const dom = new JSDOM('<body><p>Just a moment, she said.</p></body>', { url });
  const { document, location } = dom.window;
  Object.defineProperty(document, 'readyState', { value: 'complete' });
  document.body.innerText = document.body.textContent;
  for (const expandToc of [true, false]) {
    for (const [, name, expression] of scripts) {
      const script = vm.runInNewContext(expression, { PAGE_CHECK: vm.runInNewContext(check), expandToc, shuba: false });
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

const shuba = load('lib/shuba.ts', {});
const link = id => 'https://69shuba.tw/read/339477/' + id;

function queueFixture({ seed = 'pending', stop = false, dest = {}, fail = false } = {}) {
  const rows = [{ id: 'root', url: link(81), order: 0, status: seed, title: 'opening' }];
  const calls = [], counts = [];
  let active = true;
  const page = url => ({ title: url, content: 'html', textContent: url, nextUrl: dest[url] ?? null, nextButton: true });
  const { runShubaQueue } = load('lib/shubaQueue.ts', {
    ...shuba,
    fetchChapterContent: async url => { calls.push(url); return page(url); },
    followShubaButton: async from => {
      calls.push('click:' + from);
      const url = [link(81), link(42), link(700)][rows.length];
      if (stop) active = false;
      return url ? { url, data: page(url) } : null;
    },
  });
  const store = {
    getProject: async () => ({ sourceUrl: 'https://69shuba.tw/indexlist/339477/', chapters: rows }),
    ensureChapter: async (_, item) => {
      const row = { ...item, status: 'pending', id: 'ch' + rows.length };
      rows.push(row);
      return row;
    },
    updateChapter: async (_, id, patch) => {
      if (fail && id !== 'root') { fail = false; throw Error('disk full'); }
      return Object.assign(rows.find(r => r.id === id), patch);
    },
  };
  const run = limit => runShubaQueue(store, 'p', limit, () => active, (_, n) => counts.push(n), async () => {});
  return { rows, counts, calls, run };
}

test('continuous import saves the seed and follows nonsequential JS destinations to the end', async () => {
  const f = queueFixture();
  assert.match(await f.run(0), /ยังเปิดตอนถัดไปไม่ได้/);
  assert.deepEqual(f.rows.map(c => c.url), [81, 42, 700].map(link));
  assert.deepEqual(f.rows.map(c => c.order), [0, 1, 2]);
  assert.deepEqual(f.counts, [0, 1, 2]);
  assert.ok(f.rows.every(c => c.status === 'fetched' && c.originalText === c.url));
});
test('count new chapters only, preserve translated seed and resume at the tail', async () => {
  const f = queueFixture({ seed: 'translated', dest: { [link(81)]: link(42) } });
  await f.run(1);
  assert.deepEqual(f.calls, [link(81), link(42)]);
  assert.equal(f.rows[0].status, 'translated');
  await f.run(1);
  assert.deepEqual(f.rows.map(c => c.url), [81, 42, 700].map(link));
});
test('stop during WebView navigation prevents an insert and failed writes resume safely', async () => {
  const cancelled = queueFixture({ stop: true });
  await cancelled.run(10);
  assert.equal(cancelled.rows.length, 1);
  const f = queueFixture({ fail: true });
  await assert.rejects(f.run(50), /disk full/);
  assert.equal(f.rows[1].status, 'pending');
  await f.run(1);
  assert.deepEqual(f.rows.map(c => c.url), [81, 42, 700].map(link));
});
test('do not follow unrelated URLs or loop through chapters with different query strings', async () => {
  for (const url of [link(81) + '?a', 'https://69shuba.tw/read/2/42', 'https://other.org/read/339477/42']) {
    const f = queueFixture({ dest: { [link(81)]: url } });
    await assert.rejects(f.run(100), /หยุด/);
    assert.deepEqual(f.calls, [link(81)]);
  }
  const f = queueFixture({ dest: { [link(81)]: link(42), [link(42)]: link(81) + '?a' } });
  assert.match(await f.run(0), /วนซ้ำ/);
  assert.equal(f.rows.length, 2);
});
test('Android invokes only an enabled #pb_next on a loaded non-challenge page', () => {
  const java = readFileSync('packages/capacitor-browser-fetch/android/src/main/java/com/blackzecond/novelcrawler/browserfetch/BrowserFetchPlugin.java', 'utf8');
  const check = java.split('String PAGE_CHECK =')[1].split('@PluginMethod')[0].trim().slice(0, -1);
  const expression = java.split('String SHUBA_NEXT =')[1].split('private void startBackgroundPrefetch')[0].trim().slice(0, -1);
  const script = vm.runInNewContext(expression, { PAGE_CHECK: vm.runInNewContext(check) });
  const dom = new JSDOM('<body><button id="pb_next">下一章</button></body>', { url: link(81) });
  const { document, location } = dom.window;
  Object.defineProperty(document, 'readyState', { value: 'complete' });
  document.body.innerText = 'text';
  const btn = document.querySelector('button');
  btn.getClientRects = () => [{}];
  let clicks = 0;
  btn.onclick = () => { clicks++; };
  const run = () => vm.runInNewContext(script, { document, location });
  assert.equal(run(), 'clicked');
  document.body.id = 'challenge-running';
  assert.equal(run(), 'blocked');
  document.body.id = '';
  btn.disabled = true;
  assert.equal(run(), 'disabled');
  btn.remove();
  assert.equal(run(), 'missing');
  assert.equal(clicks, 1);
  dom.window.close();
});
test('reader stays silent on CAPTCHA while an explicit queue allows one verification', async () => {
  let prompts = 0, verified = false;
  const { followShubaButton } = load('lib/chapterFetch.ts', {
    ...shuba,
    nextShubaPage: async () => {
      if (!verified) throw Object.assign(Error('CAPTCHA'), { code: 'WEBVIEW_REQUIRED' });
      return { url: link(42), html: 'next' };
    },
    fetchWithNativeBrowser: async () => {
      prompts++;
      verified = true;
      return { url: link(81), html: 'seed' };
    },
  }, async () => Response.json(ok));
  await assert.rejects(followShubaButton(link(81), 'prefetch', () => true), /CAPTCHA/);
  assert.equal(prompts, 0);
  const next = await followShubaButton(link(81), 'queue', () => true);
  assert.equal(prompts, 1);
  assert.equal(next.url, link(42));
});

test('Shuba probe can stabilize while the rest of the page is still loading and changing', () => {
  const java = readFileSync('packages/capacitor-browser-fetch/android/src/main/java/com/blackzecond/novelcrawler/browserfetch/BrowserFetchPlugin.java', 'utf8');
  const check = java.split('String PAGE_CHECK =')[1].split('@PluginMethod')[0].trim().slice(0, -1);
  const expr = java.match(/String probeScript = ([\s\S]*?);\n/)[1];
  const script = vm.runInNewContext(expr, { PAGE_CHECK: vm.runInNewContext(check), shuba: true });
  const dom = new JSDOM('<body><article>chapter one</article><button id="pb_next">下一章</button><aside></aside></body>', {url: link(81)});
  const { document, location, history } = dom.window;
  Object.defineProperty(document, 'readyState', { value: 'interactive' });
  Object.defineProperty(document.body, 'innerText', { get: () => document.body.textContent });
  const probe = () => JSON.parse(vm.runInNewContext(script, { document, location }));
  const a = probe();
  assert.ok(a.ready && a.hasButton);
  document.querySelector('aside').textContent = 'clock changes ' + 'ad'.repeat(200);
  assert.equal(probe().signature, a.signature);
  history.pushState({}, '', link(42));
  assert.equal(probe().sample, a.sample);
  document.querySelector('article').textContent = 'chapter two';
  assert.notEqual(probe().sample, a.sample);
  assert.equal(probe().url, link(42));
  document.body.id = 'challenge-running';
  assert.equal(probe().challenge, true);
  dom.window.close();
});

test('legacy and phase-specific navigation timeouts can continue after one manual next', async () => {
  for (const code of [undefined, 'SOURCE_TIMEOUT', 'NEXT_TIMEOUT', 'CONTENT_TIMEOUT']) {
    let opened = 0;
    const api = load('lib/chapterFetch.ts', {
      ...shuba,
      nextShubaPage: async () => { throw Object.assign(Error(code || 'หมดเวลารอดึงบทถัดไป'), {code}); },
      fetchWithNativeBrowser: async () => { opened++; return {url: link(42), html: 'next'}; },
    }, async () => Response.json(ok));
    await assert.rejects(api.followShubaButton(link(81), 'prefetch', () => true, () => true));
    await assert.rejects(api.followShubaButton(link(81), 'queue', () => true, () => false));
    assert.equal(opened, 0);
    const result = await api.followShubaButton(link(81), 'queue', () => true, () => true);
    assert.equal(opened, 1);
    assert.equal(result.url, link(42));
  }
});
test('timeout recovery rejects same chapter or foreign book and does not prompt on rate limits', async () => {
  let selected = link(81), code = 'NEXT_TIMEOUT', attempts = 0;
  const api = load('lib/chapterFetch.ts', {
    ...shuba,
    nextShubaPage: async () => { throw Object.assign(Error(code), {code}); },
    fetchWithNativeBrowser: async () => { attempts++; return {url: selected, html: 'text'}; },
  }, async () => assert.fail('invalid destination was sent for parsing'));
  const run = () => api.followShubaButton(link(81), 'queue', () => true, () => true);
  await assert.rejects(run(), /ยังอยู่ตอนเดิม/);
  selected = 'https://69shuba.tw/read/123/888';
  await assert.rejects(run(), /เรื่องนี้/);
  code = 'RATE_LIMITED';
  await assert.rejects(run(), /RATE_LIMITED/);
  assert.equal(attempts, 2);
});

test('Android scrolls to a lazy footer and clicks a visible text-only 下一章 instead of a hidden duplicate', () => {
  const java = readFileSync('packages/capacitor-browser-fetch/android/src/main/java/com/blackzecond/novelcrawler/browserfetch/BrowserFetchPlugin.java', 'utf8');
  const check = java.split('String PAGE_CHECK =')[1].split('@PluginMethod')[0].trim().slice(0, -1);
  const expression = java.split('String SHUBA_NEXT =')[1].split('private void startBackgroundPrefetch')[0].trim().slice(0, -1);
  const script = vm.runInNewContext(expression, { PAGE_CHECK: vm.runInNewContext(check) });
  const dom = new JSDOM('<body><button id="pb_next" hidden>下一章</button><nav>上一章 目录</nav></body>', {url:link(81)});
  const {document, location, Element} = dom.window;
  Object.defineProperty(document, 'readyState', { value: 'complete' });
  Object.defineProperty(document.documentElement, 'scrollHeight', { value: 900 });
  Element.prototype.getClientRects = () => [{}];
  document.body.innerText = 'text';
  const run = () => vm.runInNewContext(script, {document, location, URL});
  const clicks = [];
  document.addEventListener('click', event => { event.preventDefault(); clicks.push(event.target.closest('[data-key]')?.dataset.key); });
  assert.equal(run(), 'hidden');
  assert.equal(document.documentElement.scrollTop, 900);
  const nav = document.querySelector('nav');
  for (const html of [
    '<span data-key="next" role="link">下 一 章 »</span>',
    '<div><span data-key="next">下一章</span></div>',
    '<a data-key="next" href="javascript:;"><span>下一章</span></a>',
    '<button data-key="next" aria-label="下一章">→</button>',
    '<div data-key="next" role="button"><i>下</i>一章</div>',
  ]) {
    nav.innerHTML = html + '<a href="https://example.org/">下一章</a><button>下一頁</button><a href="/read/7/42">下一章</a>';
    clicks.length = 0;
    assert.equal(run(), 'clicked');
    assert.deepEqual(clicks, ['next']);
  }
  nav.innerHTML = '<button>上一章</button><button>下一頁</button><span>下一章精彩預告</span>';
  clicks.length = 0;
  document.querySelector('[hidden]').remove();
  assert.equal(run(), 'missing');
  assert.deepEqual(clicks, []);
  dom.window.close();
});

test('existing APK can resume an explicit queue after NO_NEXT, while silent prefetch never prompts', async () => {
  for (const code of ['NO_NEXT', 'NEXT_HIDDEN', 'NEXT_DISABLED']) {
    const opened = [];
    const api = load('lib/chapterFetch.ts', {
      ...shuba,
      nextShubaPage: async () => { throw Object.assign(Error('ไม่พบปุ่มตอนถัดไป'), {code}); },
      fetchWithNativeBrowser: async from => { opened.push(from); return {url: link(42), html: 'next'}; },
    }, async () => Response.json(ok));
    const background = await api.followShubaButton(link(81), 'prefetch', () => true, () => assert.fail());
    assert.equal(background, null);
    assert.equal(await api.followShubaButton(link(81), 'queue', () => true, () => false), null);
    assert.deepEqual(opened, []);
    const chapter = await api.followShubaButton(link(81), 'queue', () => true, () => true);
    assert.deepEqual(opened, [link(81)]);
    assert.equal(chapter.url, link(42));
  }
});

// Observed suffixes for chapters 50–100, including the confirmed +2 at chapter 100.
const observed = [
  260,264,268,272,276,280,284,288,292,296,299,304,308,312,316,320,324,328,332,335,
  339,343,348,351,356,360,364,368,372,376,381,385,388,392,396,400,405,408,411,414,
  417,420,423,426,429,432,435,438,441,444,446,
].map(id => link(1635000 + id));
const miss = () => Object.assign(Error('not found'), { code: 'CHAPTER_MISS' });

test('only numbered HTTPS chapters of book 339477 get relative candidates', () => {
  assert.deepEqual(shuba.shubaDirectNext(link(1635299) + '?x=1#top', '第 ６０ 章 title'),
    { number: 61, urls: [1635303, 1635302, 1635304, 1635301, 1635305, 1635300].map(link) });
  for (const [from, title] of [
    [link(1635276), '番外'], [link(0), '第54章'], [link(Number.MAX_SAFE_INTEGER), '第54章'],
    [link(1635276).replace('https:', 'http:'), '第54章'],
    [link(1635276).replace('339477', '339478'), '第54章'],
    [link(1635276).replace('69shuba.tw', 'other.org'), '第54章'],
  ]) assert.equal(shuba.shubaDirectNext(from, title), null);
});

test('historical steps fit, and only consecutive chapters inform the next prediction', () => {
  const history = [];
  observed.forEach((url, index) => {
    const title = '第' + (index + 50) + '章';
    history.push({ url, title });
    const plan = shuba.shubaDirectNext(url, title, history);
    if (index === 50) return assert.equal(plan.urls[0], link(1635448));
    assert.ok(plan.urls.includes(observed[index + 1]));
    const lastStep = index ? Number(url.slice(-3)) - Number(observed[index-1].slice(-3)) : 4;
    assert.equal(plan.urls[0], link(Number(url.split('/').at(-1)) + lastStep));
  });

  history.at(-2).title = '第90章';
  assert.equal(shuba.shubaDirectNext(observed.at(-1), '第100章', history).urls[0], link(1635450));
});

function directQueueFixture({ titleFor = n => '第' + n + '章', sameBody = false, stopAt, href } = {}) {
  const rows = [1, 50, 51, 52, 53, 54].map((n, order) => ({
    url: link(1635064 + (n - 1) * 4), title: '第' + n + '章', id: 'ch' + n, order, status: 'translated',
  }));
  const calls = [];
  let active = true;
  const store = {
    getProject: async () => ({ sourceUrl: 'https://69shuba.tw/indexlist/339477/', chapters: rows }),
    getChapterContent: async (_, id) => ({ ...rows.find(c => c.id === id), readerContent: '<p>54</p>' }),
    ensureChapter: async (_, item) => {
      const chapter = { ...item, id: 'next' + item.order, status: 'pending' };
      rows.push(chapter);
      return chapter;
    },
    updateChapter: async (_, id, patch) => Object.assign(rows.find(c => c.id === id), patch),
  };
  const { runShubaQueue } = load('lib/shubaQueue.ts', {
    ...shuba,
    fetchChapterContent: async (url, id, mode) => {
      assert.equal(mode, 'queue');
      assert.equal(id, 'p');
      calls.push(url);
      if (!observed.includes(url) && url !== href) throw miss();
      const n = url === href ? 56 : observed.indexOf(url) + 50;
      if (n === stopAt) active = false;
      return { title: titleFor(n), content: '<p>' + (sameBody ? 54 : n) + '</p>', textContent: String(n),
        nextButton: true, nextUrl: href ?? null };
    },
    followShubaButton: () => assert.fail('unexpected Next button click'),
  });
  return { rows, calls, run: limit => runShubaQueue(store, 'p', limit, () => active, () => {}, async () => {}) };
}

test('resume from 54 and save ten new chapters without a click or reloading the seed', async () => {
  const q = directQueueFixture();
  await q.run(10);
  assert.equal(q.calls.length, 15);
  assert.deepEqual(q.calls.slice(0, 3), [1635280, 1635284, 1635288].map(link));
  assert.deepEqual(q.calls.slice(4, 14), [296,300,299,302,303,301,304,309,308,312].map(n => link(1635000+n)));
  assert.equal(q.rows[5].status, 'translated');
  assert.equal(q.rows.length, 16);
  assert.equal(q.rows.at(-1).title, '第64章');
  assert.equal(q.rows.at(-1).order, 15);
  assert.ok(q.rows.slice(6).every(c => c.status === 'fetched'));
});
test('a guessed URL never writes wrong, unnumbered, repeated or cancelled content', async () => {
  for (const bad of ['第56章', '第54章', '目錄', '']) {
    const q = directQueueFixture({ titleFor: () => bad });
    await assert.rejects(q.run(10), /ต้องการตอนที่ 55/);
    assert.equal(q.rows.length, 6);
    assert.equal(q.calls[0], link(1635280));
    assert.deepEqual([...q.calls].sort(), [277,278,279,280,281,282].map(n => link(1635000+n)));
  }
  const dup = directQueueFixture({ sameBody: true });
  await assert.rejects(dup.run(10), /เนื้อหาซ้ำ/);
  assert.equal(dup.rows.length, 6);
  const cancelled = directQueueFixture({ stopAt: 56 });
  await cancelled.run(10);
  assert.equal(cancelled.rows.at(-1).title, '第55章');
});
test('a real same-book next link takes precedence if the site changes the sequence', async () => {
  const q = directQueueFixture({ href: link(2000001), titleFor: n => n === 55 ? '第55章' : '第56章' });
  await q.run(2);
  assert.deepEqual(q.calls, [link(1635280), link(2000001)]);
  assert.equal(q.rows.at(-1).title, '第56章');
});

test('resume at chapter 60 from cache and reject a mismatched title before saving', async () => {
  const q = directQueueFixture();
  await q.run(6);
  assert.equal(q.rows.at(-1).url, link(1635299));
  await q.run(3);
  assert.deepEqual(q.calls.slice(7), [302,303,301,304,309,308,312].map(n => link(1635000+n)));
  const mismatch = directQueueFixture({ titleFor: n => '第' + (n === 60 ? 61 : n) + '章' });
  await assert.rejects(mismatch.run(10), /ต้องการตอนที่ 60/);
  assert.equal(mismatch.rows.at(-1).url, link(1635296));
  assert.deepEqual(mismatch.calls.slice(5,8), [1635300, 1635299, 1635298].map(link));
});

test('the queue learns +3 during a run and persists only matched pages across restarts', async () => {
  const q = directQueueFixture();
  await q.run(35);
  assert.equal(q.rows.at(-1).title, '第89章');
  assert.equal(q.calls.at(-1), observed[39]);
  const calls = q.calls.length;
  await q.run(10);
  assert.deepEqual(q.calls.slice(calls), observed.slice(40, 50));
  await q.run(1);
  assert.equal(q.rows.at(-1).url, link(1635446));
  assert.deepEqual(q.rows.slice(1).map(row => row.url), observed);
});

test('wrong heading, then duplicate text, then the requested chapter, with pacing', async () => {
  const plan = shuba.shubaDirectNext(link(1635299), '第60章');
  const events = [];
  const result = await shuba.findShubaNext(plan, ok, new Set(), () => true, async () => events.push('wait'),
    async url => {
      events.push(url);
      return { ...ok, title: url === plan.urls[0] ? '第62章' : '第61章',
        ...(url === link(1635301) ? { content: 'new', textContent: 'new' } : {}) };
    });
  assert.equal(result.url, link(1635301));
  assert.deepEqual(events, [plan.urls[0], 'wait', plan.urls[1], 'wait', link(1635301)]);
});

test('a cancelled retry, a CAPTCHA, rate limit or transport failure never advances to another candidate', async () => {
  const plan = shuba.shubaDirectNext(link(1635429), '第94章');
  for (const code of ['WEBVIEW_REQUIRED', 'RATE_LIMITED', 'NETWORK']) {
    let count = 0;
    await assert.rejects(shuba.findShubaNext(plan, ok, new Set(), () => true, async () => {},
      async () => { count++; throw Object.assign(Error(code), { code }); }), { code });
    assert.equal(count, 1);
  }
  let active = true, reads = 0;
  assert.equal(await shuba.findShubaNext(plan, ok, new Set(), () => active, async () => { active = false; },
    async () => { reads++; throw miss(); }), null);
  assert.equal(reads, 1);
});

test('missing hidden pages retry silently, while verification pauses and rate limits are respected', async () => {
  for (const code of ['SOURCE_TIMEOUT', 'WEBVIEW_REQUIRED', 'RATE_LIMITED']) {
    const f = setup({ native: true, hiddenError: Object.assign(Error(code), { code }) });
    await assert.rejects(f.fetchChapterContent(link(100), 'p', 'prefetch', false, () => true, true),
      { code: code === 'SOURCE_TIMEOUT' ? 'CHAPTER_MISS' : code });
    assert.deepEqual(f.calls, ['hidden']);
  }
  const api = load('lib/chapterFetch.ts', {
    prefersNativeBrowser: () => true, prefetchWithNativeBrowser: async () => page,
    fetchWithNativeBrowser: () => assert.fail('manual browser on a missing page'),
  }, async () => Response.json({ error: 'no chapter' }, { status: 422 }));
  await assert.rejects(api.fetchChapterContent(link(100), 'p', 'queue', false, () => true, true),
    { code: 'CHAPTER_MISS' });
});

const recent = [438,441,444].map((suffix, i) => ({
  url: link(1635000 + suffix), title: '第' + (97 + i) + '章', id: 's' + i, order: i, status: 'fetched',
}));
const plan100 = () => shuba.shubaDirectNext(recent[2].url, recent[2].title, recent);
const sampleChapter = n => ({ title: '第' + n + '章', textContent: String(n), content: '<p>' + n + '</p>' });

test('99 to 100: reverse immediately after overshooting, ignore misses and remember the verified +2', async () => {
  for (const overshoot of [447,448,449]) {
    const ids = [];
    const found = await shuba.findShubaNext(plan100(), sampleChapter(99), new Set(), () => true, async () => {},
      async url => {
        const suffix = Number(url.slice(-3));
        ids.push(suffix);
        if (suffix === overshoot) return sampleChapter(101);
        if (overshoot === 449 && suffix === 448) return sampleChapter(99);
        if (suffix === 446) return sampleChapter(100);
        throw miss();
      });
    assert.equal(found.url, link(1635446));
    assert.equal(ids.at(-2), overshoot);
    assert.equal(ids.at(-1), 446);
    const history = [...recent, { url: found.url, title: found.data.title }];
    assert.equal(shuba.shubaDirectNext(found.url, found.data.title, history).urls[0], link(1635448));
  }
});

test('failed searches include heading outcomes as well as missing IDs', async () => {
  await assert.rejects(shuba.findShubaNext(plan100(), sampleChapter(99), new Set(), () => true, async () => {},
    async url => {
      if (url === link(1635447)) return sampleChapter(101);
      if (url === link(1635446)) return sampleChapter(99);
      throw miss();
    }), /1635447 → ตอน 101 · 1635446 → ตอน 99 .*1635448 → อ่านหน้าไม่ได้/);
});

test('a lower heading directs the next attempt upward', async () => {
  const ids = [];
  const result = await shuba.findShubaNext(plan100(), sampleChapter(99), new Set(), () => true, async () => {},
    async url => {
      const suffix = Number(url.slice(-3));
      ids.push(suffix);
      return sampleChapter(suffix === 447 ? 99 : 100);
    });
  assert.equal(result.url, link(1635448));
  assert.deepEqual(ids, [447,448]);
});

test('probe both limits +1 and +6, never repeat URLs, and report each attempted ID on failure', async () => {
  for (const expected of [445,450]) {
    const result = await shuba.findShubaNext(plan100(), sampleChapter(99), new Set(), () => true, async () => {},
      async url => {
        if (url !== link(1635000 + expected)) throw miss();
        return sampleChapter(100);
      });
    assert.equal(result.url, link(1635000 + expected));
  }
  const seen = [];
  await assert.rejects(shuba.findShubaNext(plan100(), sampleChapter(99), new Set(['1635448']), () => true,
    async () => {}, async url => { seen.push(url); throw miss(); }), err => {
      assert.match(err.message, /ต้องการตอนที่ 100/);
      for (const url of seen) assert.ok(err.message.includes(url.split('/').at(-1)));
      return true;
    });
  assert.deepEqual(seen.sort(), [445,446,447,449,450].map(s => link(1635000+s)));
});
