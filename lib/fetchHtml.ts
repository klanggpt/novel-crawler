// Server-side direct fetch shared by /api/parse and /api/toc.
// Anti-bot challenges are handed to Android WebView immediately.

export class FetchChallengeError extends Error {
  constructor(message = 'เว็บไซต์กำลังแสดงหน้า Cloudflare/CAPTCHA') {
    super(message);
    this.name = 'FetchChallengeError';
  }
}

export class FetchRateLimitError extends Error {
  constructor() {
    super('เว็บไซต์จำกัดการดึงข้อมูล กรุณารอสักครู่แล้วลองใหม่');
  }
}

export class FetchTransportError extends Error {
  constructor(message = 'ไม่สามารถเชื่อมต่อเว็บไซต์ต้นทางได้') {
    super(message);
    this.name = 'FetchTransportError';
  }
}

import { isCloudflareChallengeMarkup } from '@/lib/readerIntegrity.mjs';

export function isChallengePage(html: string): boolean {
  return isCloudflareChallengeMarkup({ html });
}

function isChallengeResponse(response: Response, html: string): boolean {
  // HTTP deny/rate-limit/server errors are transport failures, not proof of a CAPTCHA.
  return response.headers.get('cf-mitigated')?.toLowerCase() === 'challenge'
    || isChallengePage(html);
}

/**
 * Fetches the page directly from its source.
 * External scraping/proxy services are intentionally disabled.
 * forceRender remains accepted for API compatibility but does not invoke a proxy.
 */
export async function fetchArticleHtml(targetUrl: string, _forceRender = false): Promise<string> {
  const hostname = (() => { try { return new URL(targetUrl).hostname; } catch { return 'invalid-url'; } })();
  const startedAt = Date.now();
  try {
    const response = await fetch(targetUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,th;q=0.8,en;q=0.7',
      },
      signal: AbortSignal.timeout(6000),
      redirect: 'follow',
    });
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      throw new FetchRateLimitError();
    }
    const html = await response.text();
    if (isChallengeResponse(response, html)) throw new FetchChallengeError();
    console.info('[fetchArticleHtml]', {
      host: hostname,
      totalMs: Date.now() - startedAt,
      result: response.ok ? (html ? 'html' : 'empty') : 'http-error',
      status: response.status,
    });
    if (!response.ok || !html) {
      throw new FetchTransportError(`ต้นทางตอบกลับ HTTP ${response.status || 'empty'}`);
    }
    return html;
  } catch (error) {
    if (error instanceof FetchRateLimitError || error instanceof FetchChallengeError || error instanceof FetchTransportError) throw error;
    console.info('[fetchArticleHtml]', {
      host: hostname,
      totalMs: Date.now() - startedAt,
      result: 'fetch-error',
      error: error instanceof Error ? error.message : String(error),
    });
    throw new FetchTransportError(error instanceof Error ? error.message : String(error));
  }
}
