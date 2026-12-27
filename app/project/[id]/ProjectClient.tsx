'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ChevronLeft, ChevronRight, ChevronDown, Loader2, Play, Square, Trash2,
  ExternalLink, Search, ArrowUpDown, AlertTriangle, CheckCircle2, Circle,
  Sparkles, Globe, BookOpen, Download, FolderOpen, Pencil, Check, X,
  BookMarked, Plus, History, MoreVertical,
} from 'lucide-react';
import { getStore, NovelChapter, NovelProject, TranslationProfile } from '@/lib/storage';
import {
  detectNamedTerms, hasAiKey, loadAiSettings, saveAiSettings, translateNovelText,
} from '@/lib/ai';
import { loadCloudAiSettings, saveCloudAiSettings } from '@/lib/cloudPreferences';
import DetectedGlossaryModal, { DetectedGlossaryItem } from '@/components/DetectedGlossaryModal';
import NovelCover from '@/components/NovelCover';
import { runShubaQueue } from '@/lib/shubaQueue';
import { shubaPage } from '@/lib/shuba';
import { fetchWithNativeBrowser, rememberNativeBrowser } from '@/lib/nativeBrowserFetch';
import { isCloudflareChallengeMarkup } from '@/lib/readerIntegrity.mjs';
import { fetchChapterContent } from '@/lib/chapterFetch';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ค่าปริยายช่องว่างระหว่างดึงแต่ละบท (กันเว็บต้นทาง rate-limit)
// ภายหลังจะยอมรับการตั้งค่าเฉพาะเว็บต้นทางแทนค่าคงที่นี้
const FETCH_DELAY_MS = 700;

function htmlToPlainText(html: string): string {
  if (typeof DOMParser === 'undefined') return html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').trim();
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  return (parsed.body.textContent ?? '').split(String.fromCharCode(160)).join(' ').trim();
}

function StatusBadge({ status }: { status: NovelChapter['status'] }) {
  const label = status === 'translated' ? 'แปลแล้ว' : status === 'fetched' ? 'ดึงแล้ว' : 'ยังไม่ดึง';
  return <span className="shrink-0 whitespace-nowrap text-[11px] text-muted">{label}</span>;
}

export default function ProjectClient({ id }: { id: string }) {
  const [project, setProject] = useState<NovelProject | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [sortDesc, setSortDesc] = useState(false);
  const [autoLimit, setAutoLimit] = useState(10);
  const [autoRunning, setAutoRunning] = useState(false);
  const [autoNotice, setAutoNotice] = useState('');
  const autoJob = useRef<AbortController | null>(null);
  useEffect(() => () => {
    autoJob.current?.abort();
    autoJob.current = null;
  }, [id]);
  const [addingChapter, setAddingChapter] = useState(false);
  const [addNotice, setAddNotice] = useState('');
  const [filter, setFilter] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [chapterMenuId, setChapterMenuId] = useState<string | null>(null);
  const [editingChapterId, setEditingChapterId] = useState<string | null>(null);
  const [chapterTitleDraft, setChapterTitleDraft] = useState('');
  const [bulkDeleteMode, setBulkDeleteMode] = useState(false);
  const [selectedChapterIds, setSelectedChapterIds] = useState<string[]>([]);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [queue, setQueue] = useState({ running: false, done: 0, total: 0 });
  const abortRef = useRef(false);
  const [queueError, setQueueError] = useState('');
  useEffect(() => () => { abortRef.current = true; }, [id]);

  // เปลี่ยนชื่อโปรเจกต์
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');

  // แผงศัพท์เฉพาะ (glossary)
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const [glossaryNotice, setGlossaryNotice] = useState('');
  const [detectedGlossary, setDetectedGlossary] = useState<{ items: DetectedGlossaryItem[]; sourceLabel?: string } | null>(null);
  const [detecBusyIds, setDetecBusyIds] = useState<Set<string>>(new Set());
  const [translateBusyIds, setTranslateBusyIds] = useState<Set<string>>(new Set());
  const [chapterNotice, setChapterNotice] = useState('');
  const [addZh, setAddZh] = useState('');
  const [addTh, setAddTh] = useState('');
  const [addTermType, setAddTermType] = useState<'character' | 'term'>('term');
  const [selectedGlossaryTerms, setSelectedGlossaryTerms] = useState<string[]>([]);
  const [aiReady, setAiReady] = useState(false);
  const [profileSaving, setProfileSaving] = useState(false);

  const refresh = useCallback(async () => {
    setLoaded(false);
    setLoadError('');
    setNotFound(false);
    try {
      const p = await getStore().getProject(id);
      setProject(p);
      setNotFound(!p);
    } catch (err) {
      if (err instanceof Error && err.message.includes('กรุณาเข้าสู่ระบบ')) {
        window.location.href = '/login';
        return;
      }
      setLoadError(err instanceof Error ? err.message : 'โหลดโปรเจกต์ไม่สำเร็จ');
    } finally {
      setLoaded(true);
    }
  }, [id]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Sync non-secret AI configuration across devices; API keys stay in this browser.
  useEffect(() => {
    void (async () => {
      const local = loadAiSettings();
      try {
        const cloud = await loadCloudAiSettings();
        if (cloud && (cloud.baseUrl || cloud.model)) {
          const merged = {
            ...local,
            baseUrl: cloud.baseUrl || local.baseUrl,
            model: cloud.model || local.model,
          };
          saveAiSettings(merged);
          setAiReady(hasAiKey(merged));
        } else {
          await saveCloudAiSettings(local);
          setAiReady(hasAiKey(local));
        }
      } catch (syncError) {
        console.warn('Could not sync AI settings:', syncError);
        setAiReady(hasAiKey(local));
      }
    })();
  }, []);

  const applyChapter = (updated: NovelChapter) => {
    setProject((prev) =>
      prev
        ? { ...prev, chapters: prev.chapters.map((c) => (c.id === updated.id || c.url === updated.url ? updated : c)) }
        : prev
    );
  };

  // โหลดเนื้อหาเฉพาะบทที่ผู้ใช้เปิด เพื่อลดการดาวน์โหลดนิยายทั้งเรื่องจาก Storage
  const loadChapterContent = async (chapter: NovelChapter) => {
    if (chapter.originalText !== undefined) return chapter;
    const loadedChapter = await getStore().getChapterContent(id, chapter.id);
    if (!loadedChapter) return chapter;
    if (loadedChapter.originalText === undefined && loadedChapter.readerContent) {
      loadedChapter.originalText = htmlToPlainText(loadedChapter.readerContent);
    }
    applyChapter(loadedChapter);
    return loadedChapter;
  };

  const toggleExpanded = async (chapter: NovelChapter) => {
    if (expandedId === chapter.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(chapter.id);
    try {
      await loadChapterContent(chapter);
    } catch (err) {
      setGlossaryNotice(`โหลดเนื้อหาบทไม่สำเร็จ: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const fetchChapter = async (chapter: NovelChapter, forceRender = false): Promise<boolean> => {
    setBusyIds((prev) => new Set(prev).add(chapter.id));
    try {
      const data = await fetchChapterContent(chapter.url, id, 'queue', forceRender, () => !abortRef.current);
      if (abortRef.current) return false;

      const updated = await getStore().updateChapter(id, chapter.id, {
        url: chapter.url,
        title: chapter.title,
        order: chapter.order,
        originalText: data.textContent,
        readerContent: data.content,
        status: 'fetched',
        error: undefined,
      });
      if (!updated) throw new Error('บันทึกบทไม่สำเร็จ');
      applyChapter(updated);
      // The queue has just loaded the project. Use the source we just saved,
      // without downloading the project and chapter from Storage again.
      if (project?.glossaryMode === 'auto' && hasAiKey()) {
        await runDetect(chapter.title, data.textContent);
      }
      return true;
    } catch (err) {
      if (!abortRef.current) {
        const message = err instanceof Error ? err.message : 'ดึงบทไม่สำเร็จ';
        setQueueError(chapter.title + ' — ' + message);
      }
      return false;
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(chapter.id);
        return next;
      });
    }
  };

  const fetchAllPending = async () => {
    if (!project || autoJob.current) return;
    const pending = project.chapters.filter((c) => c.status === 'pending');
    if (pending.length === 0) return;
    abortRef.current = false;
    setQueueError('');
    setQueue({ running: true, done: 0, total: pending.length });
    try {
      for (let i = 0; i < pending.length && !abortRef.current; i++) {
        const latest = await getStore().getProject(id);
        if (abortRef.current) break;
        const ch = latest?.chapters.find((c) => c.id === pending[i].id);
        if (ch?.status === 'pending') {
          // Stop on failure or cancellation instead of reopening the same prompt for every chapter.
          if (!await fetchChapter(ch)) break;
          if (i < pending.length - 1 && !abortRef.current) await sleep(FETCH_DELAY_MS);
        }
        setQueue((q) => ({ ...q, done: i + 1 }));
      }
    } catch (err) {
      setQueueError(err instanceof Error ? err.message : 'โหลดคิวไม่สำเร็จ');
    } finally {
      setQueue((q) => ({ ...q, running: false }));
    }
  };

  const handleDelete = async () => {
    if (!project) return;
    if (!window.confirm(`ลบโปรเจกต์ "${project.title}" (รวมทุกบทและเนื้อหาที่ดึงมา)?`)) return;
    abortRef.current = true;
    await getStore().deleteProject(id);
    window.location.href = '/';
  };

  // ---------- เปลี่ยนชื่อโปรเจกต์ ----------
  const startRename = () => {
    if (!project) return;
    setRenameDraft(project.title);
    setRenaming(true);
  };

  const saveRename = async () => {
    if (!renameDraft.trim()) return;
    const updated = await getStore().updateProject(id, { title: renameDraft.trim() });
    if (updated) setProject(updated);
    setRenaming(false);
  };

  // ---------- ศัพท์เฉพาะ (glossary) ----------
  /** เพิ่มคู่ศัพท์ใหม่เข้า glossary ของโปรเจกต์ — ข้ามคำที่มีอยู่แล้วเสมอ (dedupe) */
  const mergeDetected = async (pairs: { zh: string; th: string; type: 'character' | 'term' }[], sourceLabel?: string) => {
    const latest = await getStore().getProject(id);
    if (!latest) throw new Error('ไม่พบโปรเจกต์สำหรับบันทึกคลังศัพท์');
    const glossary = { ...latest.glossary };
    const glossaryTypes = { ...latest.glossaryTypes };
    const added: typeof pairs = [];
    for (const pair of pairs) {
      const zh = pair.zh.trim();
      const th = pair.th.trim();
      if (!zh || !th || glossary[zh] !== undefined) continue;
      glossary[zh] = th;
      glossaryTypes[zh] = pair.type === 'character' ? 'character' : 'term';
      added.push({ ...pair, zh, th });
    }
    if (added.length === 0) {
      setGlossaryNotice(pairs.length
        ? 'ตรวจเสร็จแล้ว แต่ไม่พบคำใหม่ที่ยังไม่มีในคลัง (คำเดิมจะไม่ถูกเพิ่มซ้ำ)'
        : 'ตรวจเสร็จแล้ว — AI ไม่พบชื่อหรือศัพท์เฉพาะในบทนี้');
      return;
    }
    const updated = await getStore().updateProject(id, { glossary, glossaryTypes });
    const savedTerms = updated ? added.filter((pair) => updated.glossary[pair.zh] === pair.th) : [];
    if (!updated || savedTerms.length !== added.length) throw new Error('บันทึกศัพท์ไม่ครบ กรุณาลองใหม่');
    setProject(updated);
    const characters = savedTerms.filter((pair) => pair.type === 'character');
    const terms = savedTerms.filter((pair) => pair.type !== 'character');
    const details = [
      characters.length ? `ตัวละคร: ${characters.map((pair) => pair.zh + ' → ' + pair.th).join(', ')}` : '',
      terms.length ? `ศัพท์: ${terms.map((pair) => pair.zh + ' → ' + pair.th).join(', ')}` : '',
    ].filter(Boolean).join(' · ');
    setGlossaryNotice(`บันทึกสำเร็จ ${savedTerms.length} รายการ${sourceLabel ? ` จากบท “${sourceLabel}”` : ''} — ${details}`);
    setDetectedGlossary({ items: savedTerms.map((pair) => ({ zh: pair.zh, th: pair.th, type: pair.type })), sourceLabel });
  };

  const saveDetectedGlossaryEdits = async (items: DetectedGlossaryItem[]) => {
    const latest = await getStore().getProject(id);
    if (!latest) throw new Error('ไม่พบโปรเจกต์');
    const glossary = { ...latest.glossary };
    const glossaryTypes = { ...latest.glossaryTypes };
    const validItems = items.filter((item) => item.zh.trim() && item.th.trim());
    const retainedSources = new Set(validItems.map((item) => item.zh.trim()));
    for (const original of detectedGlossary?.items ?? []) {
      if (!retainedSources.has(original.zh)) {
        delete glossary[original.zh];
        delete glossaryTypes[original.zh];
      }
    }
    for (const item of validItems) {
      const zh = item.zh.trim(); const th = item.th.trim();
      glossary[zh] = th;
      glossaryTypes[zh] = item.type;
    }
    const updated = await getStore().updateProject(id, { glossary, glossaryTypes });
    if (!updated) throw new Error('บันทึกการแก้ไขคลังศัพท์ไม่สำเร็จ');
    setProject(updated);
    setGlossaryNotice(`บันทึกการแก้ไขศัพท์แล้ว ${items.filter((item) => item.zh.trim() && item.th.trim()).length} รายการ`);
    setDetectedGlossary(null);
  };

  const runDetect = async (chapterTitle: string, text: string) => {
    try {
      const pairs = await detectNamedTerms(text);
      await mergeDetected(pairs, chapterTitle);
    } catch (err: any) {
      if (err.message === 'AI_NOT_CONFIGURED') {
        setGlossaryNotice('ยังไม่ได้ตั้ง AI API key — กลับไปหน้าหลักแล้วเลือก “ตั้งค่า AI” เพื่อใส่คีย์/โมเดลที่ใช้');
      } else {
        setGlossaryNotice(`ตรวจศัพท์ล้มเหลว: ${err.message}`);
      }
    }
  };

  const detectChapter = async (c: NovelChapter) => {
    setDetecBusyIds((prev) => new Set(prev).add(c.id));
    setChapterNotice('');
    try {
      const chapter = await loadChapterContent(c);
      const sourceText = chapter.originalText ?? (chapter.readerContent ? htmlToPlainText(chapter.readerContent) : '');
      if (!sourceText.trim()) {
        setChapterNotice('ไม่พบเนื้อหาที่แคชไว้ในบท “' + c.title + '” กรุณาดึงเนื้อหาบทนี้ก่อน');
        return;
      }
      await runDetect(c.title, sourceText);
    } catch (err) {
      setChapterNotice('โหลดเนื้อหาสำหรับจับศัพท์ไม่สำเร็จ: ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setDetecBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(c.id);
        return next;
      });
    }
  };

  const translateChapter = async (c: NovelChapter) => {
    setTranslateBusyIds((prev) => new Set(prev).add(c.id));
    setChapterNotice('');
    try {
      const chapter = await loadChapterContent(c);
      const sourceText = chapter.originalText ?? (chapter.readerContent ? htmlToPlainText(chapter.readerContent) : '');
      if (!sourceText.trim()) {
        setChapterNotice('ไม่พบเนื้อหาที่แคชไว้ในบท “' + c.title + '” กรุณาดึงเนื้อหาบทนี้ก่อน');
        return;
      }
      const latest = await getStore().getProject(id);
      const translatedText = await translateNovelText(sourceText, loadAiSettings(), latest?.glossary ?? project?.glossary ?? {}, [], { translationProfile: latest?.translationProfile ?? project?.translationProfile ?? 'general' });
      const saved = await getStore().updateChapter(id, chapter.id, {
        url: chapter.url, title: chapter.title, order: chapter.order,
        translatedText, status: 'translated', error: undefined,
      });
      if (saved) applyChapter(saved);
      setChapterNotice('แปลบท “' + c.title + '” สำเร็จและบันทึกลงคลังแล้ว');
    } catch (err) {
      setChapterNotice('แปลบท “' + c.title + '” ไม่สำเร็จ: ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setTranslateBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(c.id);
        return next;
      });
    }
  };

  /** แก้/ลบคำแปลใน glossary (th ว่าง = ลบคำ) */
  const updateGlossaryTerm = async (zh: string, th: string, type?: 'character' | 'term') => {
    try {
      const latest = await getStore().getProject(id);
      if (!latest) throw new Error('ไม่พบโปรเจกต์');
      const glossary = { ...latest.glossary };
      const glossaryTypes = { ...latest.glossaryTypes };
      if (th.trim()) {
        glossary[zh] = th.trim();
        if (type) glossaryTypes[zh] = type;
      } else {
        delete glossary[zh];
        delete glossaryTypes[zh];
      }
      const updated = await getStore().updateProject(id, { glossary, glossaryTypes });
      if (!updated) throw new Error('บันทึกไม่สำเร็จ');
      setProject(updated);
      setGlossaryNotice(th.trim() ? `บันทึกคำแปลแล้ว: ${zh} → ${th.trim()}` : `ลบ ${zh} ออกจากคลังแล้ว`);
    } catch (err) {
      setGlossaryNotice(`บันทึกศัพท์ไม่สำเร็จ: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const addManualTerm = async () => {
    const zh = addZh.trim();
    const th = addTh.trim();
    if (!zh) return;
    try {
      const latest = await getStore().getProject(id);
      if (!latest) throw new Error('ไม่พบโปรเจกต์');
      const glossary = { ...latest.glossary, [zh]: th };
      const glossaryTypes = { ...latest.glossaryTypes, [zh]: addTermType };
      const updated = await getStore().updateProject(id, { glossary, glossaryTypes });
      if (!updated || updated.glossary[zh] !== th) throw new Error('บันทึกไม่สำเร็จ');
      setProject(updated);
      setGlossaryNotice(`เพิ่มและบันทึกแล้ว: ${zh}${th ? ' → ' + th : ' (ยังไม่ระบุคำแปล)'} (${addTermType === 'character' ? 'ตัวละคร' : 'ศัพท์เฉพาะ'})`);
      setAddZh('');
      setAddTh('');
      setAddTermType('term');
    } catch (err) {
      setGlossaryNotice(`เพิ่มศัพท์ไม่สำเร็จ: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const deleteGlossaryTerms = async (terms: string[]) => {
    if (!terms.length) return;
    const confirmed = window.confirm(`ลบรายการที่เลือก ${terms.length} รายการออกจากคลังศัพท์หรือไม่?`);
    if (!confirmed) return;
    try {
      const updated = await getStore().deleteGlossaryTerms(id, terms);
      if (!updated) throw new Error('ไม่พบโปรเจกต์');
      setProject(updated);
      setSelectedGlossaryTerms([]);
      setGlossaryNotice(`ลบศัพท์สำเร็จ ${terms.length} รายการ`);
    } catch (err) {
      setGlossaryNotice(`ลบศัพท์ไม่สำเร็จ: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const setTranslationProfile = async (profile: TranslationProfile) => {
    if (!project || profileSaving) return;
    setProfileSaving(true);
    try {
      const updated = await getStore().updateProject(id, { translationProfile: profile });
      if (updated) setProject(updated);
    } catch (error) {
      setChapterNotice('บันทึกโปรไฟล์การแปลไม่สำเร็จ: ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      setProfileSaving(false);
    }
  };

  const setGlossaryMode = async (mode: 'manual' | 'auto') => {
    const updated = await getStore().updateProject(id, { glossaryMode: mode });
    if (updated) setProject(updated);
  };

  if (loadError) {
    return (
      <div className="min-h-screen bg-bg text-fg flex flex-col items-center justify-center gap-3 px-6 text-center">
        <AlertTriangle className="w-10 h-10 text-danger-fg" />
        <p role="alert" className="text-sm text-muted max-w-sm leading-relaxed">โหลดโปรเจกต์ไม่สำเร็จ: {loadError}</p>
        <button onClick={() => void refresh()} className="h-9 px-4 rounded-lg bg-accent text-accent-fg text-sm font-medium">ลองอีกครั้ง</button>
        <Link href="/" className="text-sm text-muted hover:text-fg">กลับหน้าโปรเจกต์</Link>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="min-h-screen bg-bg text-fg flex flex-col items-center justify-center gap-3 px-6 text-center">
        <FolderOpen className="w-10 h-10 text-line" />
        <p className="text-sm text-muted max-w-xs leading-relaxed">
          ไม่พบโปรเจกต์นี้ (อาจถูกลบไปแล้วหรือเปิดบนเบราว์เซอร์เครื่องอื่น)
        </p>
        <Link href="/" className="inline-flex items-center gap-1.5 h-9 px-4 text-sm bg-accent text-accent-fg rounded-lg font-medium">
          <ChevronLeft className="w-4 h-4" /> กลับหน้าโปรเจกต์
        </Link>
      </div>
    );
  }

  if (!loaded || !project) {
    return (
      <div className="min-h-screen bg-bg text-fg flex items-center justify-center text-muted text-sm">
        <Loader2 className="animate-spin w-5 h-5 mr-2" /> กำลังโหลด...
      </div>
    );
  }

  const shuba = shubaPage(project.sourceUrl);
  const startAutoFetch = async () => {
    if (!shuba || autoJob.current || queue.running || addingChapter) return;
    const job = new AbortController();
    autoJob.current = job;
    const current = () => autoJob.current === job && !job.signal.aborted;
    setAutoRunning(true);
    setAutoNotice('กำลังตรวจตอนท้ายของโปรเจกต์…');
    let done = 0;
    try {
      rememberNativeBrowser(id);
      const reason = await runShubaQueue(getStore(), id, autoLimit, current, (chapter, count) => {
        done = count;
        setProject(prev => prev?.id === id ? {
          ...prev,
          chapters: [...prev.chapters.filter(c => c.id !== chapter.id && c.url !== chapter.url), chapter]
            .sort((a, b) => a.order - b.order),
        } : prev);
        setAutoNotice('เพิ่มแล้ว ' + count + (autoLimit ? ' / ' + autoLimit : '') + ' ตอน · ' + chapter.title);
      }, () => sleep(1500), reason => window.confirm(
        reason + '\n\nเปิดเว็บเพื่อไปต่อไหม? แตะ “下一章” (ตอนถัดไป) แล้วกด “ยืนยันและส่งเนื้อหาบท” เมื่อเห็นตอนใหม่ แอปจะบันทึกแล้วดึงต่อจากตอนนั้น'
      ));
      if (current()) setAutoNotice((reason || 'เสร็จแล้ว') + ' · เพิ่ม ' + done + ' ตอน');
    } catch (error) {
      if (current()) setAutoNotice('หยุดหลังเพิ่ม ' + done + ' ตอน · ' +
        (error instanceof Error ? error.message : 'ดึงตอนถัดไปไม่สำเร็จ'));
    } finally {
      if (autoJob.current === job) {
        if (job.signal.aborted) setAutoNotice('หยุดแล้ว · เพิ่ม ' + done + ' ตอน');
        autoJob.current = null;
        setAutoRunning(false);
      }
    }
  };

  const addShubaChapter = async () => {
    if (!shuba || addingChapter || queue.running) return;
    setAddingChapter(true);
    setAddNotice('');
    try {
      const page = await fetchWithNativeBrowser(shuba.index);
      if (page && isCloudflareChallengeMarkup({ html: page.html, url: page.url })) {
        throw new Error('กรุณายืนยันบนเว็บก่อนส่งตอน');
      }
      const value = page ? page.url : window.prompt('วางลิงก์ตอนของเรื่องนี้จาก 69書吧');
      if (!value) return;
      const target = shubaPage(value);
      if (!target?.chapter || target.book !== shuba.book) {
        throw new Error('ให้แตะชื่อตอนในสารบัญของเรื่องนี้ แล้วกดส่งเมื่อเห็นเนื้อหา');
      }
      const latest = await getStore().getProject(id);
      if (!latest) throw new Error('ไม่พบโปรเจกต์');
      if (latest.chapters.some(ch => shubaPage(ch.url)?.chapter === target.chapter)) {
        setAddNotice('ตอนนี้อยู่ในโปรเจกต์แล้ว');
        return;
      }
      const chapter = await getStore().ensureChapter(id, {
        url: target.url,
        title: page?.title?.trim().slice(0, 180) || 'ตอน ' + target.chapter,
        order: latest.chapters.reduce((max, ch) => Math.max(max, ch.order), -1) + 1,
      });
      if (!chapter) throw new Error('เพิ่มตอนไม่สำเร็จ');
      if (page) rememberNativeBrowser(id);
      setProject({ ...latest, chapters: [...latest.chapters, chapter] });
      setFilter('');
      setAddNotice('เพิ่มแล้ว · ' + chapter.title);
    } catch (err) {
      setAddNotice(err instanceof Error ? err.message : 'เพิ่มตอนไม่สำเร็จ');
    } finally {
      setAddingChapter(false);
    }
  };
  const total = project.chapters.length;
  const fetchedCount = project.chapters.filter((chapter) => chapter.status !== 'pending').length;
  const pendingCount = total - fetchedCount;
  const translatedCount = project.chapters.filter((chapter) => chapter.status === 'translated').length;
  const chapters = project.chapters
    .filter((chapter) => !filter || chapter.title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()))
    .sort((a, b) => (sortDesc ? b.order - a.order : a.order - b.order));
  const progressPct = total ? ((queue.running ? queue.done : fetchedCount) / total) * 100 : 0;
  const lastRead = project.lastReadChapterId
    ? project.chapters.find((chapter) => chapter.id === project.lastReadChapterId) ?? null
    : null;

  return (
    <div className="min-h-screen bg-bg text-fg transition-colors duration-200">
      <header className="sticky top-0 z-20 border-b border-line bg-surface/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-3 px-4 sm:px-6">
          <Link href="/" className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded-lg pr-2 text-sm font-medium text-muted hover:text-fg">
            <ChevronLeft className="h-4 w-4" /> ชั้นหนังสือ
          </Link>
          <div className="flex shrink-0 items-center gap-2">
            <a href="#manage-project" className="inline-flex min-h-10 items-center rounded-lg border border-line px-3 text-xs font-medium text-muted hover:bg-card hover:text-fg">จัดการเรื่อง</a>
            <a href={project.sourceUrl} target="_blank" rel="noreferrer" aria-label="เปิดหน้าสารบัญต้นฉบับ" title="เปิดหน้าสารบัญต้นฉบับ" className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-line text-muted hover:bg-card hover:text-fg">
              <ExternalLink className="h-4 w-4" />
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl space-y-4 px-4 py-5 sm:space-y-5 sm:px-6 sm:py-7">
        <section className="flex min-w-0 items-start gap-4">
          <NovelCover
            projectId={project.id}
            title={project.title}
            coverUrl={project.coverUrl}
            size="large"
          />
          <div className="min-w-0 flex-1">
            {renaming ? (
              <div className="flex flex-wrap items-center gap-2">
                <input autoFocus value={renameDraft} onChange={(event) => setRenameDraft(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Enter') void saveRename(); if (event.key === 'Escape') setRenaming(false); }}
                  className="h-10 min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 text-sm" />
                <button onClick={() => void saveRename()} className="inline-flex h-10 w-10 items-center justify-center rounded-lg bg-accent text-accent-fg" aria-label="บันทึกชื่อเรื่อง"><Check className="h-4 w-4" /></button>
                <button onClick={() => setRenaming(false)} className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-line text-muted" aria-label="ยกเลิก"><X className="h-4 w-4" /></button>
              </div>
            ) : (
              <div className="flex items-start gap-2">
                <h1 className="min-w-0 flex-1 break-words font-serif text-2xl font-bold leading-tight sm:text-3xl">{project.title}</h1>
                <button onClick={startRename} className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-card hover:text-fg" aria-label="เปลี่ยนชื่อเรื่อง"><Pencil className="h-4 w-4" /></button>
              </div>
            )}
            <p className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted"><Globe className="h-3.5 w-3.5" />{project.host}<span>·</span>{total.toLocaleString('th-TH')} ตอน</p>
            {lastRead ? (
              <Link href={`/read?projectId=${encodeURIComponent(project.id)}&url=${encodeURIComponent(lastRead.url)}`} className="mt-3 inline-flex min-h-10 max-w-full items-center gap-2 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-fg">
                <History className="h-4 w-4 shrink-0" /><span className="min-w-0 truncate">อ่านต่อ · {lastRead.title}</span><ChevronRight className="h-4 w-4 shrink-0" />
              </Link>
            ) : (
              <p className="mt-3 text-xs text-muted">ยังไม่มีประวัติการอ่าน เลือกตอนจากสารบัญด้านล่างได้เลย</p>
            )}
            <Link href={`/project/${project.id}/glossary`} className="mt-2 inline-flex min-h-9 items-center gap-1.5 text-xs font-medium text-accent-soft-fg hover:underline">
              <BookMarked className="h-4 w-4" /> ศัพท์ของเรื่องนี้
            </Link>
          </div>
        </section>

        {shuba && total > 0 && (
          <section aria-label="Auto Fetch" className="space-y-2 rounded-xl border border-line bg-card p-4">
            <h2 className="text-sm font-semibold">Auto Fetch · ดึงตอนถัดไปต่อเนื่อง</h2>
            <p className="text-xs leading-relaxed text-muted">เริ่มต่อจากตอนท้ายของโปรเจกต์ เปิดหน้านี้ไว้ระหว่างดึง หากมี CAPTCHA ให้ยืนยันในหน้าต่างเว็บแล้วกดส่ง</p>
            <div className="flex gap-2">
              <select aria-label="จำนวนตอนใหม่" value={autoLimit} disabled={autoRunning}
                onChange={e => setAutoLimit(Number(e.target.value))}
                className="h-11 min-w-0 flex-1 rounded-lg border border-line bg-bg px-2 text-sm">
                {[10, 50, 100, 0].map(n => <option key={n} value={n}>{n ? n + ' ตอน' : 'ถึงตอนล่าสุด'}</option>)}
              </select>
              {autoRunning ? (
                <button type="button" className="h-11 rounded-lg border border-line px-4 text-sm"
                  onClick={() => { autoJob.current?.abort(); setAutoNotice('กำลังหยุด…'); }}>หยุดดึง</button>
              ) : (
                <button type="button" disabled={queue.running || addingChapter || bulkDeleteMode}
                  className="h-11 rounded-lg bg-accent px-4 text-sm font-medium text-accent-fg disabled:opacity-40"
                  onClick={() => void startAutoFetch()}>เริ่ม Auto Fetch</button>
              )}
            </div>
            <p role="status" className="break-words text-xs leading-relaxed text-muted">{autoNotice}</p>
          </section>
        )}
        {shuba && (
          <div className="space-y-1.5">
            <button type="button" onClick={() => void addShubaChapter()} disabled={addingChapter || queue.running || autoRunning}
              className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-card px-3 text-sm disabled:opacity-50">
              <Plus className="h-4 w-4" /> {addingChapter ? 'กำลังเพิ่มตอน…' : 'เพิ่มตอนจากสารบัญ 69書吧'}
            </button>
            <p className="text-xs leading-relaxed text-muted" role="status">
              {addNotice || 'ในแอป ให้แตะชื่อตอนบนเว็บแล้วกดส่งเมื่อเห็นเนื้อหา ตอนใหม่จะต่อท้ายรายการ'}
            </p>
          </div>
        )}
        <section aria-label="ค้นหาสารบัญ" className="flex flex-col gap-2 sm:flex-row">
          <label className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
            <input aria-label="ค้นหาชื่อตอน" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="ค้นหาตอนในเรื่องนี้…" type="search"
              className="h-11 w-full rounded-xl border border-line bg-card pl-10 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-accent/40" />
          </label>
          <button onClick={() => setSortDesc((value) => !value)} className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl border border-line bg-card px-4 text-sm hover:bg-surface" aria-label={sortDesc ? 'เรียงตอนเก่าไปใหม่' : 'เรียงตอนใหม่ไปเก่า'}>
            <ArrowUpDown className="h-4 w-4" /> {sortDesc ? 'ใหม่ → เก่า' : 'เก่า → ใหม่'}
          </button>
        </section>

        <section className="overflow-hidden rounded-2xl border border-line bg-card">
          <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
            <h2 className="font-serif text-lg font-semibold">สารบัญ</h2>
            <span className="text-xs tabular-nums text-muted">{chapters.length.toLocaleString('th-TH')} / {total.toLocaleString('th-TH')} ตอน</span>
          </div>
          {chapters.length === 0 ? (
            <div className="px-5 py-10 text-center">
              <Search className="mx-auto h-7 w-7 text-muted" />
              <p className="mt-3 text-sm font-medium">{total === 0 ? 'เรื่องนี้ยังไม่มีรายการตอน' : 'ไม่พบตอนที่ตรงกับคำค้น'}</p>
              <p className="mt-1 text-xs text-muted">{total === 0 ? 'ตรวจสอบหน้าสารบัญต้นฉบับหรือเพิ่มเรื่องใหม่' : 'ลองใช้คำค้นอื่น หรือล้างคำค้นเพื่อดูทุกตอน'}</p>
              {filter && <button onClick={() => setFilter('')} className="mt-3 text-xs font-semibold text-accent-soft-fg hover:underline">ล้างคำค้น</button>}
            </div>
          ) : (
            <div className="divide-y divide-line">
          {chapters.map((c) => {
            const isLastRead = c.id === project.lastReadChapterId;
            const selected = selectedChapterIds.includes(c.id);
            return (
              <div key={c.id} className="flex items-center gap-3 px-3 py-3 hover:bg-surface/50 sm:px-4">
                {bulkDeleteMode && <input type="checkbox" checked={selected} onChange={(e) => setSelectedChapterIds(current => e.target.checked ? [...current, c.id] : current.filter(value => value !== c.id))} aria-label={`เลือกลบ ${c.title}`} className="h-4 w-4 shrink-0"/>}
                <span className="w-8 shrink-0 text-center text-xs tabular-nums text-muted">{c.order + 1}</span>
                <Link href={`/read?projectId=${encodeURIComponent(project.id)}&url=${encodeURIComponent(c.url)}`} className="min-w-0 flex-1 text-left">
                  <span className="line-clamp-2 block text-sm leading-snug">{c.title}</span>
                  {c.error && <span className="mt-0.5 block truncate text-xs text-danger-fg">{c.error}</span>}
                  {isLastRead && <span className="mt-1 inline-flex rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent-soft-fg">อ่านค้างไว้</span>}
                </Link>
                <StatusBadge status={c.status}/>
                <div className="relative shrink-0">
                  <button type="button" onClick={() => setChapterMenuId(chapterMenuId === c.id ? null : c.id)} aria-label="เมนูบท" className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-surface"><MoreVertical className="h-5 w-5"/></button>
                  {chapterMenuId === c.id && <div className="absolute right-0 top-10 z-30 w-44 rounded-xl border border-line bg-card p-1 shadow-xl">
                    <button disabled={autoRunning} onClick={() => {setEditingChapterId(c.id);setChapterTitleDraft(c.title);setChapterMenuId(null);}} className="block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-surface">แก้ไขชื่อตอน</button>
                    <button disabled={autoRunning} onClick={async()=>{if(!window.confirm('ลบตอนนี้พร้อมไฟล์เนื้อหาทั้งหมดถาวรหรือไม่?'))return;const updated=await getStore().deleteChapters(id,[c.id]);if(updated)setProject(updated);setChapterMenuId(null);}} className="block w-full rounded-lg px-3 py-2 text-left text-sm text-danger-fg hover:bg-surface">ลบตอน</button>
                  </div>}
                </div>
                {editingChapterId === c.id && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
                  <div className="w-full max-w-sm rounded-2xl border border-line bg-card p-5">
                    <h2 className="font-semibold">แก้ไขชื่อตอน</h2>
                    <input autoFocus value={chapterTitleDraft} onChange={e=>setChapterTitleDraft(e.target.value)} className="mt-3 h-11 w-full rounded-lg border border-line bg-bg px-3 text-sm"/>
                    <div className="mt-4 flex justify-end gap-2"><button onClick={()=>setEditingChapterId(null)} className="rounded-lg border border-line px-3 py-2 text-sm">ยกเลิก</button><button onClick={async()=>{const updated=await getStore().renameChapter(id,c.id,chapterTitleDraft.trim());if(updated)setProject(updated);setEditingChapterId(null);}} disabled={!chapterTitleDraft.trim()} className="rounded-lg bg-accent px-3 py-2 text-sm text-accent-fg disabled:opacity-40">บันทึก</button></div>
                  </div>
                </div>}
              </div>
            );
          })}

            </div>
          )}
        </section>

        <details id="manage-project" className="group rounded-2xl border border-line bg-card">
          <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 font-medium">
            <span>จัดการเรื่อง</span><ChevronDown className="h-4 w-4 text-muted transition-transform group-open:rotate-180" />
          </summary>
          <div className="space-y-5 border-t border-line p-4">
            <section className="space-y-3">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div><p className="text-xl font-semibold">{pendingCount}</p><p className="text-[11px] text-muted">ยังไม่ดึง</p></div>
                <div className="border-x border-line"><p className="text-xl font-semibold">{fetchedCount}</p><p className="text-[11px] text-muted">ดึงแล้ว</p></div>
                <div><p className="text-xl font-semibold">{translatedCount}</p><p className="text-[11px] text-muted">แปลแล้ว</p></div>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-surface"><div className="h-full bg-accent transition-all" style={{ width: `${progressPct}%` }} /></div>
              {queueError && <p role="alert" className="text-sm text-red-500">{queueError}</p>}
              {queue.running ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
                  <span><Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" />กำลังดึง {queue.done} / {queue.total} ตอน</span>
                  <button onClick={() => { abortRef.current = true; }} className="min-h-9 rounded-lg border border-line px-3">หยุดคิว</button>
                </div>
              ) : (
                <button onClick={() => void fetchAllPending()} disabled={pendingCount === 0 || autoRunning} className="inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-40">
                  <Download className="h-4 w-4" /> ดึงตอนที่เหลือ ({pendingCount})
                </button>
              )}
            </section>
            <section className="space-y-2 border-t border-line pt-4">
              <div><p className="text-sm font-semibold">โปรไฟล์การแปล</p><p className="mt-0.5 text-xs text-muted">กำหนดแนวภาษาให้ AI ใช้เฉพาะกับนิยายเรื่องนี้</p></div>
              <select aria-label="โปรไฟล์การแปล" value={project.translationProfile ?? 'general'} disabled={profileSaving} onChange={(event) => void setTranslationProfile(event.target.value as TranslationProfile)} className="h-11 w-full rounded-lg border border-line bg-bg px-3 text-sm">
                <option value="general">ทั่วไป — ไม่กำหนดยุคหรือแนวเรื่อง</option><option value="modern">นิยายปัจจุบัน</option><option value="xianxia">เทพเซียน</option><option value="wuxia">กำลังภายใน / ยุทธภพ</option><option value="fantasy">แฟนตาซี</option><option value="scifi">ไซไฟ</option>
              </select>
              {profileSaving && <p className="text-[11px] text-muted">กำลังบันทึก…</p>}
            </section>
            <section className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
              <div><p className="text-sm font-semibold">ศัพท์ของเรื่องนี้</p><p className="mt-0.5 text-xs text-muted">ตัวละครและศัพท์เฉพาะที่ใช้กับเรื่องนี้เท่านั้น</p></div>
              <Link href={`/project/${project.id}/glossary`} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-line px-3 text-sm hover:bg-surface"><BookMarked className="h-4 w-4" /> เปิดคลังศัพท์</Link>
            </section>
            <section className="space-y-3 border-t border-line pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div><p className="text-sm font-semibold">จัดการตอน</p><p className="text-xs text-muted">เลือกหลายตอนเพื่อลบ หรือยกเลิกได้ก่อนยืนยัน</p></div>
                <button disabled={autoRunning} onClick={() => { setBulkDeleteMode((value) => !value); setSelectedChapterIds([]); }} className="inline-flex min-h-10 items-center rounded-lg border border-line px-3 text-xs font-medium">
                  {bulkDeleteMode ? 'ยกเลิกเลือกหลายตอน' : 'เลือกหลายตอน'}
                </button>
              </div>
              {bulkDeleteMode && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface p-3">
                  <span className="text-xs">เลือกแล้ว {selectedChapterIds.length} ตอน</span>
                  <div className="flex gap-2">
                    <button onClick={() => setSelectedChapterIds([])} className="min-h-9 rounded-lg border border-line px-3 text-xs">ล้างที่เลือก</button>
                    <button disabled={!selectedChapterIds.length} onClick={async () => {
                      if (!window.confirm(`ลบ ${selectedChapterIds.length} ตอนพร้อมไฟล์เนื้อหาถาวรหรือไม่?`)) return;
                      const updated = await getStore().deleteChapters(id, selectedChapterIds);
                      if (updated) setProject(updated);
                      setSelectedChapterIds([]);
                      setBulkDeleteMode(false);
                    }} className="min-h-9 rounded-lg bg-danger-fg px-3 text-xs font-medium text-white disabled:opacity-40">ยืนยันลบ ({selectedChapterIds.length})</button>
                  </div>
                </div>
              )}
            </section>
            <section className="border-t border-line pt-4">
              <button disabled={autoRunning} onClick={handleDelete} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-danger-line px-3 text-sm text-danger-fg hover:bg-danger-bg">
                <Trash2 className="h-4 w-4" /> ลบทั้งเรื่อง
              </button>
            </section>
          </div>
        </details>
      </main>
      {detectedGlossary && <DetectedGlossaryModal items={detectedGlossary.items} sourceLabel={detectedGlossary.sourceLabel} onClose={() => setDetectedGlossary(null)} onSave={saveDetectedGlossaryEdits} />}
    </div>
  );
}
