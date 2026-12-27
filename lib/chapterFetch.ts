import { nextInBook, shubaPage } from './shuba';
import {
  fetchWithNativeBrowser, nextShubaPage, prefetchWithNativeBrowser, prefersNativeBrowser, rememberNativeBrowser,
  type NativeBrowserPage,
} from './nativeBrowserFetch';

export const FETCH_DELAY_MS = 700;

type Mode = 'read' | 'prefetch' | 'queue';
export interface Chapter {
  title: string;
  content: string;
  textContent: string;
  prevUrl: string | null;
  nextUrl: string | null;
  nextButton?: boolean;
}

class ParseError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

async function parse(url: string, forceRender: boolean, page?: NativeBrowserPage): Promise<Chapter> {
  if (page && !page.html.trim()) throw new Error('WebView ส่งหน้าว่าง');
  const started = performance.now();
  // Only bound the API request. Human verification happens outside this timer.
  const response = await fetch('/api/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(page ? { url, pageUrl: page.url, html: page.html } : { url, forceRender }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ParseError(data?.error || 'ดึงบทไม่สำเร็จ (HTTP ' + response.status + ')', response.status, data?.code);
  }
  if (typeof data?.content !== 'string' || !data.content.trim() ||
      typeof data.textContent !== 'string' || !data.textContent.trim()) {
    throw new Error('ไม่พบเนื้อหาบทที่อ่านได้');
  }
  console.info('[ReaderFetchTiming]', {
    source: page ? 'webview' : 'direct',
    webviewCaptureMs: page?.captureMs, htmlBytes: data.timings?.htmlBytes,
    serverRoundTripMs: Math.round(performance.now() - started),
    serverParseMs: data.timings?.totalParseMs,
  });
  return data;
}

// A failed background attempt should go straight to manual verification on open.
// Keep no HTML or cookies here. The WebView owns the actual session.
const lastMiss = new Map<string, number>();
const rateLimits = new Map<string, number>();

function remember(map: Map<string, number>, key: string, duration: number) {
  if (map.size >= 32) map.clear();
  map.set(key, Date.now() + duration);
}

function chapterMiss() {
  return Object.assign(new Error('ไม่พบตอนที่ URL นี้'), { code: 'CHAPTER_MISS' });
}

export async function fetchChapterContent(
  url: string, projectId: string | null, mode: Mode, forceRender = false,
  current: () => boolean = () => true,
  probe = false,
): Promise<Chapter> {
  const origin = new URL(url).origin;
  if ((rateLimits.get(origin) ?? 0) > Date.now()) {
    throw new Error('เว็บไซต์จำกัดการดึงข้อมูล กรุณารอสักครู่แล้วลองใหม่');
  }
  let native = Boolean(projectId && prefersNativeBrowser(projectId));
  let failure: unknown = new Error('ไม่สามารถเปิด WebView ได้');
  if (!native) {
    try {
      return await parse(url, forceRender);
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      if (error.status === 429) {
        remember(rateLimits, origin, 60_000);
        throw error;
      }
      if (probe && [404, 422].includes(error.status)) throw chapterMiss();
      const challenge = error.status === 428 || error.code === 'WEBVIEW_REQUIRED';
      if (!challenge && error.code !== 'DIRECT_FETCH_FAILED' && error.status !== 422) throw error;
      if (challenge && projectId) {
        rememberNativeBrowser(projectId);
        native = prefersNativeBrowser(projectId);
      }
      if (probe && !native) throw error;
      failure = error;
    }
  }

  // Reuse the Android session for reads and queued chapters. Background work never opens UI.
  const key = JSON.stringify([projectId, url]);
  const recentMiss = (lastMiss.get(key) ?? 0) > Date.now();
  if (recentMiss && mode === 'prefetch') throw new Error('รอการเปิดบทเพื่อยืนยัน');
  if (!forceRender && !recentMiss && (mode === 'prefetch' || native)) {
    if (!current()) throw failure;
    try {
      const started = performance.now();
      const page = await prefetchWithNativeBrowser(url);
      console.info('[ReaderWebViewTiming]', { mode, probe, elapsedMs: Math.round(performance.now() - started) });
      if (!page) throw failure;
      const data = await parse(url, false, page);
      lastMiss.delete(key);
      if (projectId) rememberNativeBrowser(projectId);
      return data;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'RATE_LIMITED' || (error instanceof ParseError && error.status === 429)) {
        remember(rateLimits, origin, 60_000);
        throw error;
      }
      // Android can time out on a short 404 body before the parser sees it.
      // Never open the interactive browser for a guessed missing chapter.
      if (probe && (code === 'SOURCE_TIMEOUT' || (error instanceof ParseError && [404, 422].includes(error.status))
        || (error instanceof Error && error.message === 'ไม่พบเนื้อหาบทที่สมบูรณ์'))) throw chapterMiss();
      if (probe && code !== 'WEBVIEW_REQUIRED' && !(error instanceof ParseError && error.status === 428)) throw error;
      if (error instanceof ParseError && ![422, 428].includes(error.status)) throw error;
      remember(lastMiss, key, 30_000);
      if (mode === 'prefetch') throw error;
      failure = error;
    }
  }

  if (!current()) throw failure;
  const page = await fetchWithNativeBrowser(url);
  if (!page) throw failure;
  const data = await parse(url, false, page);
  lastMiss.delete(key);
  if (projectId) rememberNativeBrowser(projectId);
  return data;
}

// Reserve a key before even the first storage read. Release on success or failure.
export function runOnce<T>(jobs: Map<string, Promise<T>>, key: string, work: () => Promise<T>) {
  const existing = jobs.get(key);
  if (existing) return existing;
  const job = Promise.resolve().then(work).finally(() => jobs.delete(key));
  jobs.set(key, job);
  return job;
}

// A JS-only Next button has no target URL until the site's own navigation finishes.
export async function followShubaButton(
  from: string, mode: 'queue' | 'prefetch', current: () => boolean,
  confirmAdvance?: (message: string) => boolean,
): Promise<{ url: string; data: Chapter } | null> {
  const origin = new URL(from).origin;
  if ((rateLimits.get(origin) ?? 0) > Date.now()) throw new Error('เว็บไซต์จำกัดการดึงข้อมูล กรุณารอสักครู่');
  if (!current()) return null;
  let page: NativeBrowserPage;
  try {
    page = await nextShubaPage(from);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    const missing = code === 'NO_NEXT' || code === 'NEXT_HIDDEN' || code === 'NEXT_DISABLED';
    if (missing && mode === 'prefetch') return null;
    if (code === 'RATE_LIMITED') remember(rateLimits, origin, 60_000);
    if (mode !== 'queue' || !current()) throw error;
    const reason = (error as { message?: string })?.message || '';
    // The first Auto Fetch APK reports only a message. Newer builds identify the phase.
    const timedOut = ['SOURCE_TIMEOUT', 'NEXT_TIMEOUT', 'CONTENT_TIMEOUT'].includes(code ?? '')
      || reason === 'หมดเวลารอดึงบทถัดไป';
    const manualNext = timedOut || missing;
    if (!manualNext && code !== 'WEBVIEW_REQUIRED') throw error;
    if (manualNext && (!confirmAdvance?.(reason || 'ไม่พบปุ่ม 下一章 ในหน้าที่โหลด') || !current())) {
      if (missing) return null;
      throw error;
    }
    const confirmed = await fetchWithNativeBrowser(from);
    if (!confirmed || !current()) throw error;
    const selected = shubaPage(confirmed.url);
    const original = shubaPage(from);
    if (selected?.chapter && selected.chapter === original?.chapter && selected.book === original.book) {
      if (manualNext) throw new Error('ยังอยู่ตอนเดิม ให้แตะ 下一章 ก่อนกดส่งเนื้อหาบท');
      await parse(from, false, confirmed);
      return followShubaButton(from, 'prefetch', current);
    }
    page = confirmed;
  }
  if (!current()) return null;
  const next = nextInBook(from, page.url);
  return { url: next.url, data: await parse(next.url, false, page) };
}
