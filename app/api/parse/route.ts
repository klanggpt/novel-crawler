import { NextRequest, NextResponse } from 'next/server';
import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import { fetchArticleHtml, FetchChallengeError, FetchTransportError, FetchRateLimitError, isChallengePage } from '@/lib/fetchHtml';
import { shubaPage, shubaNextControls } from '@/lib/shuba';
import { findNavigationUrls } from '@/lib/sites';

function processNovelContent(rawHtml: string) {
  if (!rawHtml) return { formattedHtml: '', plainText: '' };

  let clean = rawHtml
    .replace(/[\r\n]+/g, ' ')
    .replace(/(<br\s*\/?>\s*)+/gi, '</p><p>')
    .replace(/<p>\s*<\/p>/gi, '');

  if (!clean.startsWith('<p>')) {
    clean = `<p>${clean}</p>`;
  }

  const { document } = parseHTML(`<div>${clean}</div>`);
  let paragraphs = Array.from(document.querySelectorAll('p'))
    .map((p: any) => (p.textContent || '').trim())
    .filter((text: string) => text.length > 0);

  // Some novels are structured as lists rather than paragraphs. Preserve each
  // list item as a paragraph instead of returning a successful empty article.
  if (!paragraphs.length) {
    paragraphs = Array.from(document.querySelectorAll('li'))
      .map((item: any) => (item.textContent || '').trim())
      .filter((text: string) => text.length > 0);
  }

  const plainText = paragraphs.join('\n\n');
  const formattedHtml = paragraphs.map((text: string) => `<p>${text}</p>`).join('');

  return { formattedHtml, plainText };
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || !body.url) {
      return NextResponse.json({ error: 'กรุณาระบุ URL' }, { status: 400 });
    }

    const targetUrl = body.url;
    const forceRender = body.forceRender || false;
    const suppliedHtml = typeof body.html === 'string' ? body.html : '';
    if (new TextEncoder().encode(suppliedHtml).byteLength > 3_500_000) {
      return NextResponse.json({ error: 'หน้าเว็บมีขนาดใหญ่เกินไป' }, { status: 413 });
    }

    const html = suppliedHtml || await fetchArticleHtml(targetUrl, forceRender);
    const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl : targetUrl;

    if (html && isChallengePage(html)) {
      return NextResponse.json(
        { code: 'WEBVIEW_REQUIRED', error: 'เว็บไซต์กำลังแสดงหน้า Cloudflare/CAPTCHA กรุณายืนยันผ่าน WebView' },
        { status: 428 }
      );
    }
    if (!html) {
      return NextResponse.json(
        { code: 'DIRECT_FETCH_FAILED', error: 'ไม่สามารถดึงหน้าเว็บจากเซิร์ฟเวอร์ได้' },
        { status: 503 }
      );
    }

    const parseStartedAt = Date.now();
    const htmlBytes = new TextEncoder().encode(html).byteLength;
    const domStartedAt = Date.now();
    const { document } = parseHTML(html);
    const domParseMs = Date.now() - domStartedAt;
    const source = shubaPage(targetUrl);
    const page = shubaPage(pageUrl);
    if (source?.chapter && (source.book !== page?.book || source.chapter !== page.chapter)) {
      return NextResponse.json({ error: 'หน้าที่เปิดไม่ตรงกับตอนที่ขอ' }, { status: 422 });
    }
    const navUrls = findNavigationUrls(document, pageUrl);
    const buttons = source?.chapter ? shubaNextControls(document) : [];
    if (source?.chapter) {
      const validLink = (value: string | null) => {
        if (!value || /^[#?]|^javascript:/i.test(value)) return null;
        const link = shubaPage(value, pageUrl);
        return link?.chapter && link.book === source.book && link.chapter !== source.chapter
          && link.url.startsWith('https://') ? link.url : null;
      };
      navUrls.prevUrl = validLink(navUrls.prevUrl);
      const linked = buttons.flatMap(button =>
        ['href', 'data-href', 'data-url', 'data-cid-url'].map(key => validLink(button.getAttribute(key)))
      ).find(Boolean);
      // A JavaScript placeholder must not hide another working Next control.
      navUrls.nextUrl = linked ?? (buttons.length ? null : validLink(navUrls.nextUrl));
    }
    const nextButton = buttons.length > 0 && !navUrls.nextUrl;
    const heading = source?.chapter ? document.querySelector('#nr_title,.chapter-title,h1')?.textContent?.trim() : '';
    const readabilityStartedAt = Date.now();
    const reader = new Readability(document);
    const article = reader.parse();
    const readabilityMs = Date.now() - readabilityStartedAt;

    if (!article || !article.content) {
      return NextResponse.json(
        { error: 'ดึงหน้าเว็บได้ แต่ไม่พบเนื้อหาหลักในหน้านี้' },
        { status: 422 }
      );
    }

    const contentStartedAt = Date.now();
    const { formattedHtml, plainText } = processNovelContent(article.content);
    const contentFormatMs = Date.now() - contentStartedAt;
    if (!plainText.trim() || !formattedHtml.trim()) {
      return NextResponse.json(
        { error: 'ดึงหน้าเว็บได้ แต่ไม่พบข้อความเนื้อหาที่อ่านได้' },
        { status: 422 }
      );
    }

    return NextResponse.json({
      title: heading || article.title || 'ไม่มีชื่อเรื่อง',
      content: formattedHtml,
      textContent: plainText,
      prevUrl: navUrls.prevUrl,
      nextUrl: navUrls.nextUrl,
      ...(nextButton ? { nextButton: true } : {}),
      timings: {
        htmlBytes,
        domParseMs,
        readabilityMs,
        contentFormatMs,
        totalParseMs: Date.now() - parseStartedAt,
      },
    });

  } catch (error: any) {
    if (error instanceof FetchChallengeError) {
      return NextResponse.json(
        { code: 'WEBVIEW_REQUIRED', error: error.message },
        { status: 428 }
      );
    }
    if (error instanceof FetchRateLimitError) {
      return NextResponse.json({ code: 'RATE_LIMITED', error: error.message }, { status: 429 });
    }
    if (error instanceof FetchTransportError) {
      return NextResponse.json(
        { code: 'DIRECT_FETCH_FAILED', error: error.message },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { error: `API Error: ${error.message || String(error)}` },
      { status: 500 }
    );
  }
}
