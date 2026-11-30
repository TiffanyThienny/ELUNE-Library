import React, { useState } from 'react';
import { useReader } from '../context/ReaderContext';
import { HighlightColor } from '../types';
import { Highlighter, Trash2 } from 'lucide-react';

const COLOR_DOT: Record<HighlightColor, string> = {
  amber: 'bg-amber-300 border-amber-500',
  sage: 'bg-emerald-300 border-emerald-500',
  rose: 'bg-rose-300 border-rose-500',
  sky: 'bg-sky-300 border-sky-500',
};

const COLOR_BG: Record<HighlightColor, string> = {
  amber: 'bg-amber-50/70 border-amber-200',
  sage: 'bg-emerald-50/70 border-emerald-200',
  rose: 'bg-rose-50/70 border-rose-200',
  sky: 'bg-sky-50/70 border-sky-200',
};

export const HighlightPanel: React.FC = () => {
  const { highlights, removeHighlight, requestPdfPage, canAddNotes } = useReader();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleDelete = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await removeHighlight(id);
    } catch (err: any) {
      setError(err?.message || 'Could not remove highlight.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-[#FAF7F2] border border-[#E8DFD3] rounded-2xl p-3.5 text-xs text-[#665A4F] leading-relaxed">
        <div className="flex items-center gap-1.5 font-semibold text-[#2C2421] mb-1">
          <Highlighter className="w-3.5 h-3.5 text-[#8C7355]" />
          Text Highlights
        </div>
        {canAddNotes ? (
          <p className="text-[11px]">
            Select any sentence directly on the PDF page to highlight it with your chosen color.
          </p>
        ) : (
          <p className="text-[11px] text-amber-800">
            Highlights require recognized text in this book. Run OCR from the Summary tab first for scanned PDFs.
          </p>
        )}
      </div>

      {error && (
        <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
          {error}
        </p>
      )}

      <div className="space-y-2.5 max-h-[400px] overflow-y-auto pr-1">
        {highlights.length > 0 ? (
          highlights.map((hl) => {
            const color: HighlightColor = hl.color in COLOR_DOT ? hl.color : 'amber';
            return (
              <div
                key={hl.id}
                className={`border rounded-2xl p-3.5 space-y-2 transition-colors ${COLOR_BG[color]}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => requestPdfPage(hl.pageNumber || 1)}
                    className="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold text-[#2C2421] bg-white/80 hover:bg-white border border-[#E8DFD3] px-2 py-0.5 rounded-lg cursor-pointer"
                    title={`Jump to page ${hl.pageNumber || 1}`}
                  >
                    <span className={`w-2.5 h-2.5 rounded-full border ${COLOR_DOT[color]}`} />
                    Page {hl.pageNumber || 1}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleDelete(hl.id)}
                    disabled={busyId === hl.id}
                    className="p-1 text-[#8C7355] hover:text-red-600 transition-colors disabled:opacity-40 cursor-pointer"
                    title="Delete highlight"
                    aria-label="Delete highlight"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <p
                  onClick={() => requestPdfPage(hl.pageNumber || 1)}
                  className="font-serif-literata text-xs text-[#2C2421] leading-relaxed cursor-pointer line-clamp-4"
                >
                  “{hl.text}”
                </p>
              </div>
            );
          })
        ) : (
          <div className="text-center py-8 bg-[#FAF7F2]/60 rounded-2xl border border-dashed border-[#E8DFD3] text-xs text-[#8C7355]">
            No highlights saved for this book yet.
          </div>
        )}
      </div>
    </div>
  );
};
