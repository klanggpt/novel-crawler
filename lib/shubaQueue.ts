import { fetchChapterContent, followShubaButton, type Chapter } from './chapterFetch';
import { nextInBook, shubaPage } from './shuba';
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
  const anchor = await fetchChapterContent(last.url, id, 'queue', false, current);
  if (!current()) return;
  if (last.status === 'pending') {
    last = await save(last, anchor);
    if (current()) progress(last, 0);
  }
  let href = anchor.nextUrl;
  let previous = anchor.textContent;
  while (current() && (limit === 0 || count < limit)) {
    await pause();
    if (!current()) return;
    const clicked = href ? null : await followShubaButton(last.url, 'queue', current, confirmAdvance);
    if (!current()) return;
    if (!href && !clicked) return 'ไม่พบปุ่มตอนถัดไปหรือถึงตอนล่าสุดแล้ว';
    const next = nextInBook(last.url, href || clicked!.url);
    if (known.has(next.chapter)) return 'พบตอนที่อยู่ในโปรเจกต์แล้ว จึงหยุดเพื่อป้องกันการวนซ้ำ';
    const data = clicked?.data ?? await fetchChapterContent(next.url, id, 'queue', false, current);
    if (!current()) return;
    if (data.textContent.trim() === previous.trim()) throw new Error('เนื้อหาซ้ำกับตอนก่อนหน้า จึงหยุดตรวจสอบ');
    const ch = await store.ensureChapter(id, {
      url: next.url, title: data.title || 'ตอน ' + next.chapter, order: last.order + 1,
    });
    if (!ch) throw new Error('เพิ่มตอนใหม่ไม่สำเร็จ');
    if (!current()) return;
    if (ch.status !== 'pending') return 'ตอนนี้ถูกบันทึกแล้ว';
    last = await save(ch, data);
    if (!current()) return;
    known.add(next.chapter);
    progress(last, ++count);
    previous = data.textContent;
    href = data.nextUrl;
  }
  return 'ดึงครบตามจำนวนที่เลือกแล้ว';
}
