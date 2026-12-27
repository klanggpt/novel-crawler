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

// Temporary rule for book 339477. Chapter 60 is one ID below the normal
// sequence. Compute both endpoints independently so 61 returns to 1635304.
function chapterId339477(chapter: number) {
  return chapter === 60 ? 1635299 : 1635064 + 4 * (chapter - 1);
}

export function shubaDirectNext(from: string, title: string) {
  const page = shubaPage(from);
  if (page?.book !== '339477' || !page.chapter || !page.url.startsWith('https://')) return null;
  const chapter = shubaChapterNumber(title);
  if (!chapter || page.chapter !== String(chapterId339477(chapter))) return null;
  const nextId = chapterId339477(chapter + 1);
  if (!Number.isSafeInteger(nextId)) return null;
  return { url: new URL('/read/339477/' + nextId, page.url).href, number: chapter + 1 };
}

export function checkShubaChapter(expected: number, title: string) {
  const found = shubaChapterNumber(title);
  if (found !== expected) {
    const message = found ? 'เว็บเปิดตอนที่ ' + found : 'อ่านเลขตอนจากชื่อบทไม่ได้';
    throw new Error('หยุดก่อนบันทึก · ต้องการตอนที่ ' + expected + ' แต่' + message + ' กรุณาตรวจสอบสารบัญ');
  }
}
