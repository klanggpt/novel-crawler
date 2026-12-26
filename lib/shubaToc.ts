import { parseHTML } from 'linkedom';
import { isChapterTitle } from './readerIntegrity.mjs';
import { shubaPage, type ShubaImport } from './shuba';

const clean = (s?: string | null) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, 180);

export function shubaToc(html: string, page: NonNullable<ReturnType<typeof shubaPage>>): ShubaImport {
  const { document } = parseHTML(html);
  const namedBook = Array.from(document.querySelectorAll('a[href]')).find((link) => {
    const target = shubaPage(link.getAttribute('href') || '', page.url);
    return target?.book === page.book && target.kind === 'book' && clean(link.textContent)
      && !/^(目錄|目录|返回|書頁|书页|詳情|详情)/.test(clean(link.textContent));
  });
  const bookName = clean(document.querySelector('meta[property="og:novel:book_name"]')?.getAttribute('content'))
    || clean(document.querySelector('.bookinfo .info h1, .info h1')?.textContent)
    || clean(namedBook?.textContent)
    || (page.chapter ? '' : clean(document.querySelector('h1, h2')?.textContent));
  const title = bookName.replace(/(?:最新章[節节]|章[節节]列表|章[節节]目[錄录]|目[錄录]).*$/, '').trim()
    || '69書吧 · ' + page.book;
  const chapterName = clean(document.querySelector('#nr_title, .chapter-title, h1')?.textContent);
  const current = page.chapter ? { url: page.url, title: chapterName || clean(document.title) || 'ตอนที่เปิดอยู่', order: 0 } : null;
  const result: ShubaImport = {
    index: page.index, title, current, chapters: [], unresolved: 0,
    pageCount: document.querySelectorAll('#indexselect-top option').length,
  };
  const seen = new Set<string>();
  // A chapter page also contains previous/next controls. Only inspect its directory rows.
  const rows = document.querySelectorAll(
    '.ch-item, .protected-chapter-link, a[href], [role="link"], [data-cid-url], [data-href], [data-url], select option[value]',
  );
  for (const el of Array.from(rows)) {
    const item = el.closest('.ch-item, .protected-chapter-link, [role="link"]');
    const inList = el.closest('ul.last9, #catalog, #chapters, .chapter-list, .chapterlist, #chapterlist, #list, select');
    if (el.closest('#pb_next, #pb_prev, [rel="next"], [rel="prev"], #indexselect-top, #indexselect-bottom')) continue;
    const row = item || el;
    if (row !== el) continue;
    const name = clean(row.textContent) || clean(row.getAttribute('title') || row.getAttribute('aria-label'));
    if (!name || /^(?:上[一個个]?|下[一個个]?)[章頁页]|^(?:目錄|目录|開始閱讀|开始阅读|最新章[節节]|返回|next|prev)/i.test(name)) continue;
    if (page.chapter && !item && !inList && !isChapterTitle(name)) continue;
    const nodes = [row, ...Array.from(row.querySelectorAll('[href],[data-cid-url],[data-url],[data-href]'))];
    let link = null;
    for (const node of nodes) {
      for (const attr of ['href', 'data-cid-url', 'data-href', 'data-url', 'value']) {
        const value = node.getAttribute(attr)?.trim();
        if (!value || /^[#?]/.test(value) || (attr !== 'href' && !value.includes('/'))) continue;
        const target = shubaPage(value, page.url);
        if (target?.book === page.book && target.chapter) {
          link = target;
          break;
        }
      }
      if (link) break;
    }
    if (!link?.chapter) {
      if (item && (inList || row.matches('.ch-item, .protected-chapter-link'))) result.unresolved++;
      continue;
    }
    if (seen.has(link.chapter)) continue;
    seen.add(link.chapter);
    result.chapters.push({ url: link.url, title: name, order: result.chapters.length });
  }
  return result;
}
