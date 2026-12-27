import type { Chapter } from './chapterFetch';

// Only accept actual book and chapter URLs. Chapter numbers in the UI are not URL IDs.
export function shubaPage(value: string, base?: string) {
  try {
    const url = new URL(value, base);
    if (!/^https?:$/.test(url.protocol) || !/^(?:www\.)?69shuba\.tw$/.test(url.hostname)
      || url.username || url.password || url.port) return null;
    const match = url.pathname.match(/^\/(read|book|indexlist)\/(\d+)(?:\/(\d+))?\/?$/);
    if (!match || (match[1] === 'read' && !match[3])) return null;
    url.hash = '';
    return {
      book: match[2], kind: match[1], url: url.href,
      chapter: match[1] === 'read' ? match[3] : null,
      index: new URL('/indexlist/' + match[2] + '/', url).href,
    };
  } catch {
    return null;
  }
}

export type ShubaChapter = { url: string; title: string; order: number };

export interface ShubaImport {
  index: string;
  title: string;
  current: ShubaChapter | null;
  chapters: ShubaChapter[];
  unresolved: number;
  pageCount: number;
}

export function nextInBook(from: string, destination: string) {
  const source = shubaPage(from);
  const target = shubaPage(destination, from);
  if (!source?.chapter || !target?.chapter || source.book !== target.book || target.chapter === source.chapter
    || !target.url.startsWith('https://')) {
    throw new Error('หยุดเพราะลิงก์ไม่ใช่ตอนใหม่ของเรื่องนี้');
  }
  return target;
}

// The mobile layout may render a JS-only button instead of an anchor.
export function shubaNextControls(document: Document): Element[] {
  const controls = document.querySelectorAll(
    '#pb_next,a,button,[role="link"],[role="button"],[onclick],[data-href],[data-url],[data-cid-url],input[type=button],span,li,div',
  );
  const label = (value: string | null) => /^(?:下一章|下章|下一節|下一节|ตอนถัดไป|nextchapter)$/i
    .test((value ?? '').replace(/[\s\u200b-\u200d\ufeff›»→▶❯>]+/g, ''));
  return Array.from(controls).filter(el => {
    if (el.closest('[disabled],[aria-disabled=true],.disabled,[hidden],[aria-hidden=true],.ch-item,.protected-chapter-link')) return false;
    if (el.id === 'pb_next' || label(el.getAttribute('aria-label')) || label(el.getAttribute('title'))
      || label(el.getAttribute('value'))) return true;
    return (el.textContent?.length ?? 0) < 60 && label(el.textContent);
  });
}

// Project order is not a chapter number: a library can contain 1, 50, 51, ...
export function shubaChapterNumber(title: string): number | null {
  const match = title.normalize('NFKC').match(/第\s*(\d+)\s*章/);
  const value = Number(match?.[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// Derive the stride from consecutive chapter headings, never from shelf order alone.
type SavedPage = { url: string; title: string };
export function shubaDirectNext(from: string, title: string, history: SavedPage[] = []) {
  const page = shubaPage(from);
  const chapter = shubaChapterNumber(title);
  if (page?.book !== '339477' || !page.chapter || !page.url.startsWith('https://') || !chapter) return null;
  const id = Number(page.chapter);
  if (id <= 0 || !Number.isSafeInteger(id + 6) || !Number.isSafeInteger(chapter + 1)) return null;
  // Recover the last successful step even after restarting the reader. A gap
  // in the shelf or a chapter from another book is not evidence of a stride.
  const last = history.at(-1);
  const previous = history.at(-2);
  const priorPage = previous && shubaPage(previous.url);
  const step = priorPage?.chapter && priorPage.book === page.book && previous
    && last?.url === from && shubaChapterNumber(last.title) === chapter
    && shubaChapterNumber(previous.title) === chapter - 1
    ? id - Number(priorPage.chapter) : 0;
  const preferred = step >= 1 && step <= 6 ? step : 4;
  // Prioritize nearby IDs. At equal distance, try the common steps before the extremes.
  const strides = [4, 3, 5, 2, 1, 6].sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred));
  return {
    number: chapter + 1,
    urls: strides.map(step => new URL('/read/339477/' + (id + step), page.url).href),
  };
}

export function sameShubaContent(previous: Pick<Chapter, 'textContent' | 'content'>, next: Chapter) {
  const normalize = (s: string) => s.replace(/\s+/g, '');
  if (previous.textContent.trim()) return normalize(previous.textContent) === normalize(next.textContent);
  return !!previous.content.trim() && normalize(previous.content) === normalize(next.content);
}

// A probe may miss, but a challenge, rate limit or transport error ends the search.
export async function findShubaNext(
  plan: NonNullable<ReturnType<typeof shubaDirectNext>>,
  previous: Pick<Chapter, 'textContent' | 'content'>, known: Set<string | undefined | null>,
  current: () => boolean, pause: () => Promise<void>, read: (url: string) => Promise<Chapter>,
) {
  const results: string[] = [];
  const remaining = plan.urls.map(url => ({ url, id: Number(shubaPage(url)?.chapter) }))
    .filter(candidate => !known.has(String(candidate.id)));
  while (remaining.length) {
    if (!current()) return null;
    const { url, id } = remaining.shift()!;
    if (results.length) await pause();
    if (!current()) return null;
    const started = performance.now();
    const attempt = results.length + 1;
    let data: Chapter;
    try {
      data = await read(url);
    } catch (error) {
      if ((error as { code?: string })?.code !== 'CHAPTER_MISS') throw error;
      results.push(id + ' → อ่านหน้าไม่ได้');
      continue;
    } finally {
      console.info('[ShubaProbe]', { attempt, elapsedMs: Math.round(performance.now() - started) });
    }
    if (!current()) return null;
    const found = shubaChapterNumber(data.title);
    if (!found) {
      results.push(id + ' → ไม่พบเลขตอน');
      continue;
    }
    if (found !== plan.number) {
      results.push(id + ' → ตอน ' + found);
      // Try lower IDs after an overshoot and higher IDs after an undershoot.
      // Keep the other side as a last resort in case a stale page misled us.
      const direction = found > plan.number ? -1 : 1;
      const rank = (candidate: number) => {
        const distance = (candidate - id) * direction;
        return distance > 0 ? distance : 6 - distance;
      };
      remaining.sort((a, b) => rank(a.id) - rank(b.id));
      continue;
    }
    if (sameShubaContent(previous, data)) {
      results.push(id + ' → เนื้อหาซ้ำ');
      continue;
    }
    return { url, data };
  }
  if (!current()) return null;
  const detail = results.length ? 'ลอง URL ID ' + results.join(' · ') : 'ทุก URL อยู่ในโปรเจกต์แล้ว';
  throw new Error('หยุดก่อนบันทึก · ต้องการตอนที่ ' + plan.number + ' · ' + detail + ' · กรุณาตรวจสอบสารบัญ');
}
