import { fetchChapterContent, followShubaButton, type Chapter } from './chapterFetch';
import { findShubaNext, sameShubaContent, nextInBook, shubaDirectNext, shubaPage } from './shuba';
import type { NovelChapter, NovelStore } from './storage';

// Resume from the last stored chapter, including a pending row left by a failed write.
export async function runShubaQueue(
  store: NovelStore, id: string, limit: number, current: () => boolean,
  progress: (chapter: NovelChapter, count: number) => void,
  pause: () => Promise<void>,
  confirmAdvance?: (message: string) => boolean,
) {
  const project = await store.getProject(id);
  const book = shubaPage(project?.sourceUrl ?? '')?.book;
  const chapters = project?.chapters.slice().sort((a, b) => a.order - b.order) ?? [];
  let last = chapters[chapters.length - 1];
  const seed = shubaPage(last?.url ?? '');
  if (!book || !seed?.chapter || seed.book !== book) throw new Error('เลือกตอนเริ่มต้นของเรื่องนี้ก่อน');
  const known = new Set(chapters.map(ch => shubaPage(ch.url)?.chapter));
  const save = async (ch: NovelChapter, data: Chapter) => {
    const saved = await store.updateChapter(id, ch.id, {
      url: ch.url, title: ch.title, order: ch.order, originalText: data.textContent,
      readerContent: data.content, status: 'fetched', error: undefined,
    });
    if (!saved) throw new Error('บันทึกเนื้อหาตอนไม่สำเร็จ');
    return saved;
  };
  if (!current()) return;
  let count = 0;
  // A saved, numbered chapter is enough to resume without re-opening its WebView.
  const cached = last.status !== 'pending' && shubaDirectNext(last.url, last.title)
    ? await store.getChapterContent(id, last.id, { includeTranslatedText: false }) : null;
  if (!current()) return;
  const anchor = cached?.url === last.url && (cached.originalText || cached.readerContent)
    ? { title: last.title, textContent: cached.originalText ?? '', content: cached.readerContent ?? '', prevUrl: null, nextUrl: null }
    : await fetchChapterContent(last.url, id, 'queue', false, current);
  if (!current()) return;
  if (last.status === 'pending') {
    last = await save(last, anchor);
    if (current()) progress(last, 0);
  }
  const history = chapters.slice(-3).map(({ url, title }) => ({ url, title }));
  history[history.length - 1].title = anchor.title;
  let previous = anchor;
  while (current() && (limit === 0 || count < limit)) {
    const started = performance.now();
    await pause();
    if (!current()) return;
    const afterPause = performance.now();
    const href = previous.nextUrl;
    const plan = href ? null : shubaDirectNext(last.url, previous.title, history);
    const resolved = href ? null : plan
      ? await findShubaNext(plan, previous, known, current, pause,
          url => fetchChapterContent(url, id, 'queue', false, current, true))
      : await followShubaButton(last.url, 'queue', current, confirmAdvance);
    if (!current()) return;
    if (!href && !resolved) return 'หยุดเพราะยังเปิดตอนถัดไปไม่ได้';
    const next = nextInBook(last.url, href || resolved!.url);
    if (known.has(next.chapter)) return 'พบตอนที่อยู่ในโปรเจกต์แล้ว จึงหยุดเพื่อป้องกันการวนซ้ำ';
    const data = resolved?.data ?? await fetchChapterContent(next.url, id, 'queue', false, current);
    if (!current()) return;
    if (sameShubaContent(previous, data)) throw new Error('เนื้อหาซ้ำกับตอนก่อนหน้า จึงหยุดตรวจสอบ');
    const fetched = performance.now();
    const ch = await store.ensureChapter(id, {
      url: next.url, title: data.title || 'ตอน ' + next.chapter, order: last.order + 1,
    });
    if (!ch) throw new Error('เพิ่มตอนใหม่ไม่สำเร็จ');
    if (!current()) return;
    if (ch.status !== 'pending') return 'ตอนนี้ถูกบันทึกแล้ว';
    const ensured = performance.now();
    last = await save(ch, data);
    history.push({ url: last.url, title: last.title });
    if (history.length > 3) history.shift();
    const saved = performance.now();
    console.info('[ShubaQueueTiming]', {
      route: href ? 'link' : plan ? 'probe' : 'button', pauseMs: Math.round(afterPause - started),
      fetchMs: Math.round(fetched - afterPause), ensureMs: Math.round(ensured - fetched),
      saveMs: Math.round(saved - ensured), totalMs: Math.round(saved - started),
    });
    if (!current()) return;
    known.add(next.chapter);
    progress(last, ++count);
    previous = data;
  }
  return 'ดึงครบตามจำนวนที่เลือกแล้ว';
}
