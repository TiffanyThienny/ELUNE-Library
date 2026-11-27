import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { noteService } from '../services/api';
import { Note } from '../types';
import { LoadingState } from '../components/LoadingState';
import { EmptyState } from '../components/EmptyState';
import { FileText, Trash2, ArrowUpRight, BookOpen } from 'lucide-react';

export const NotesPage: React.FC = () => {
  const [notes, setNotes] = useState<Note[]>([]);
  const [loading, setLoading] = useState(true);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    noteService
      .getAllNotes()
      .then((res) => {
        if (!res.success || !Array.isArray(res.data?.notes)) throw new Error('Unexpected response from the server.');
        setNotes(res.data.notes);
      })
      .catch((err) => setLoadError(err?.message || 'Your notes could not be loaded.'))
      .finally(() => setLoading(false));
  }, []);

  const handleDelete = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDeleteId(null);
    setDeleteError(null);
    try {
      await noteService.deleteNote(id);
      // Removed from the list only after the server confirmed the delete.
      setNotes((prev) => prev.filter((x) => x.id !== id));
    } catch (err: any) {
      console.error('Failed to delete note', err);
      setDeleteError(err?.message || 'The note could not be deleted. Please try again.');
    }
  };

  const handleOpenNote = (note: Note) => {
    navigate(
      `/read/${note.bookId}?chapterId=${note.chapterId}&contentBlockId=${note.contentBlockId}&page=${note.pageNumber}`
    );
  };

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-8">
      {/* Header */}
      <div className="border-b border-[#E8DFD3] pb-6">
        <div className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-[#8C7355] mb-1">
          <FileText className="w-3.5 h-3.5" />
          Annotation Ledger
        </div>
        <h1 className="font-serif-literata text-3xl font-bold text-[#2C2421]">
          Reading Notes
        </h1>
        <p className="text-xs sm:text-sm text-[#665A4F] mt-1">
          Your personal thoughts and margin annotations anchored to specific paragraphs.
        </p>
      </div>

      {deleteError && (
        <p role="alert" className="mb-4 text-xs text-red-700">{deleteError}</p>
      )}

      {loading ? (
        <LoadingState message="Retrieving notes..." />
      ) : loadError ? (
        <div role="alert" className="p-4 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800">
          Your notes could not be loaded: {loadError}
        </div>
      ) : notes.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {notes.map((note) => (
            <div
              key={note.id}
              onClick={() => handleOpenNote(note)}
              className="group cursor-pointer bg-white border border-[#E8DFD3] hover:border-[#8C7355] rounded-2xl p-5 shadow-2xs hover:shadow-xs transition-all flex flex-col justify-between"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="font-serif-literata font-bold text-base text-[#2C2421] group-hover:text-[#8C7355] transition-colors line-clamp-1">
                      {((note as any).bookTitle ?? note.book?.title) || 'Untitled book'}
                    </h3>
                    <p className="text-xs text-[#665A4F]">
                      {((note as any).chapterTitle ?? note.chapter?.title) ? `Chapter ${(note as any).chapterNumber ?? note.chapter?.chapterNumber}: ${(note as any).chapterTitle ?? note.chapter?.title}` : `Page ${note.pageNumber}`}
                    </p>
                  </div>
                  <span className="text-[10px] font-mono font-semibold text-[#8C7355] bg-[#FAF7F2] border border-[#E8DFD3] px-2 py-0.5 rounded-lg shrink-0">
                    Page {note.pageNumber}
                  </span>
                </div>

                {/* Personal Note Content */}
                <div className="p-3 bg-[#FAF7F2] rounded-xl border border-[#F2ECE1]">
                  <p className="text-xs text-[#2C2421] font-medium whitespace-pre-wrap leading-relaxed">
                    {note.content}
                  </p>
                </div>

                {/* Paragraph anchor preview */}
                {((note as any).paragraphPreview || note.contentBlock?.text) && (
                  <p className="text-[11px] text-[#8C7355] line-clamp-2 italic">
                    Referencing: "{(note as any).paragraphPreview || note.contentBlock?.text}"
                  </p>
                )}
              </div>

              <div className="mt-4 pt-3 border-t border-[#F2ECE1] flex items-center justify-between text-xs">
                <span className="text-[10px] text-[#A69888]">
                  Annotated {new Date(note.createdAt).toLocaleDateString()}
                </span>

                <div className="flex items-center gap-2">
                  {confirmDeleteId === note.id ? (
                    <span role="alertdialog" aria-label="Confirm note deletion" className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <span className="text-[11px] text-red-800">Delete this note?</span>
                      <button onClick={(e) => handleDelete(note.id, e)} className="px-2 py-0.5 rounded-lg bg-red-700 text-white text-[11px] font-semibold">Delete</button>
                      <button onClick={(e) => { e.stopPropagation(); setConfirmDeleteId(null); }} className="px-2 py-0.5 rounded-lg border border-[#E8DFD3] text-[11px] font-semibold">Cancel</button>
                    </span>
                  ) : (
                    <button
                      onClick={(e) => { e.stopPropagation(); setConfirmDeleteId(note.id); }}
                      className="p-1 text-stone-400 hover:text-red-600 transition-colors"
                      title="Delete note"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <span className="inline-flex items-center gap-1 font-semibold text-[#2C2421] group-hover:text-[#8C7355]">
                    Open Paragraph <ArrowUpRight className="w-3.5 h-3.5" />
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          title="Your reading notes will appear here."
          subtitle="Whenever inspiration strikes while reading, add an annotation to any paragraph."
          actionText="Explore Library"
          actionOnClick={() => navigate('/explore')}
          icon={<FileText className="w-7 h-7" />}
        />
      )}
    </div>
  );
};
