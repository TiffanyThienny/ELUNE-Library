import React, { useEffect, useRef, useState } from 'react';
import { useReader } from '../context/ReaderContext';
import { aiService } from '../services/api';
import { ListTree, Loader2, AlertTriangle } from 'lucide-react';

/** OCR batches are stored as chapters named "Pages X–Y"; they are page ranges, not real chapters. */
const isPageRange = (title: string) => /^Pages \d+\s*[–-]\s*\d+$/.test(title.trim());

/**
 * Summary of one chapter (or, for a scanned PDF without a chapter outline, one
 * page-range section). Uses the whole text of that chapter on the server.
 */
export const ChapterSummaryPanel: React.FC = () => {
  const { book } = useReader();
  const chapters = (book?.chapters || []).filter((c) => c.contentBlocks === undefined || c.contentBlocks.length > 0);
  const [chapterId, setChapterId] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<{ summary: string; keyPoints: string[]; coverage?: { fromPage: number; toPage: number } } | null>(null);
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  const reqRef = useRef(0);

  useEffect(() => {
    reqRef.current++;
    setChapterId('');
    setResult(null);
    setError(null);
    setLoading(false);
  }, [book?.id]);

  if (!book || chapters.length === 0) return null;
  const sectionsOnly = chapters.every((c) => isPageRange(c.title));
  const noun = sectionsOnly ? 'section' : 'chapter';

  const run = async (refresh = false) => {
    if (!chapterId || loading) return;
    const seq = ++reqRef.current;
    setLoading(true);
    setError(null);
    if (!refresh) setResult(null);
    try {
      const res = await aiService.summarizeChapter(chapterId, refresh);
      if (seq !== reqRef.current) return;
      if (!res.success || typeof res.data?.summary !== 'string' || !res.data.summary.trim()) {
        setError({ message: `The server returned an empty ${noun} summary.` });
        return;
      }
      setResult({ summary: res.data.summary, keyPoints: Array.isArray(res.data.keyPoints) ? res.data.keyPoints : [], coverage: res.data.coverage });
    } catch (err: any) {
      if (seq !== reqRef.current) return;
      setError({ message: err?.message || `The ${noun} summary could not be generated.`, code: err?.code });
    } finally {
      if (seq === reqRef.current) setLoading(false);
    }
  };

  return (
    <div className="p-4 bg-white border border-[#E8DFD3] rounded-2xl space-y-2" data-chapter-summary>
      <p className="text-xs font-bold text-[#8C7355] uppercase tracking-wider flex items-center gap-1.5">
        <ListTree className="w-3.5 h-3.5" /> {sectionsOnly ? 'Section summary' : 'Chapter summary'}
      </p>
      {sectionsOnly && (
        <p className="text-[10px] text-[#665A4F]">
          This PDF has no chapter outline, so it is divided into page-range sections.
        </p>
      )}
      <div className="flex gap-2">
        <select
          aria-label={`Choose a ${noun}`}
          value={chapterId}
          onChange={(e) => { setChapterId(e.target.value); setResult(null); setError(null); }}
          className="flex-1 min-w-0 px-2 py-2 rounded-xl border border-[#E8DFD3] bg-[#FAF7F2] text-[11px] text-[#2C2421]"
        >
          <option value="">Choose a {noun}...</option>
          {chapters.map((c) => (
            <option key={c.id} value={c.id}>{c.title}</option>
          ))}
        </select>
        <button
          onClick={() => run(false)}
          disabled={!chapterId || loading}
          className="px-3 py-2 rounded-xl bg-[#2C2421] text-white text-[11px] font-semibold disabled:opacity-50"
        >
          Summarize
        </button>
      </div>
      {loading && (
        <p className="text-[11px] text-[#665A4F] flex items-center gap-1.5" role="status">
          <Loader2 className="w-3.5 h-3.5 animate-spin" /> Reading this {noun} and writing a summary...
        </p>
      )}
      {error && !loading && (
        <p role="alert" className="text-[11px] text-amber-900 flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {error.message}
        </p>
      )}
      {result && !loading && (
        <div className="space-y-1.5 text-xs text-[#2C2421] font-serif-literata" data-chapter-summary-result>
          <p className="text-[10px] font-sans font-semibold text-emerald-800 bg-emerald-50 px-2 py-1 rounded-lg">
            AI-generated{result.coverage ? `, based on pages ${result.coverage.fromPage}–${result.coverage.toPage}` : ''}.
          </p>
          <p className="leading-relaxed">{result.summary}</p>
          {result.keyPoints.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5">
              {result.keyPoints.map((k, i) => <li key={i}>{k}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};
