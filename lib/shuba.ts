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
