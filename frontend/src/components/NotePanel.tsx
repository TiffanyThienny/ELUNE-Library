import React, { useEffect, useRef, useState } from 'react';
import { useReader } from '../context/ReaderContext';
import { FileText, Trash2, ArrowUpRight, Pencil } from 'lucide-react';
import { EmptyState } from './EmptyState';

/**
 * Notes for the open book. New notes are attached to the PDF page currently
 * shown; every change goes to the backend first and only then to the list, so
 * the UI never shows a note that was not saved.
 */
export const NotePanel: React.FC = () => {
  const { book, notes, currentPage, addPageNote, editNote, deleteNote, canAddNotes, requestPdfPage } = useReader();

  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // synchronous guard against double submits
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');

  // Another book: drop drafts and messages of the previous one.
  useEffect(() => {
    setDraft('');
    setMessage(null);
    setEditingId(null);
  }, [book?.id]);

  const run = async (action: () => Promise<void>, okText: string) => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setMessage(null);
    try {
      await action();
      setMessage({ kind: 'ok', text: okText });
      return true;
    } catch (err: any) {
      setMessage({ kind: 'error', text: err?.message || 'The note could not be saved. Please try again.' });
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const submitNew = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = draft.trim();
    if (!content) return;
    if (await run(() => addPageNote(currentPage, content), `Note saved on page ${currentPage}.`)) setDraft('');
  };

  const submitEdit = async (noteId: string) => {
    const content = editText.trim();
    if (!content) return;
    if (await run(() => editNote(noteId, content), 'Note updated.')) setEditingId(null);
  };

  return (
    <div className="space-y-3">
      {canAddNotes ? (
        <form onSubmit={submitNew} className="space-y-2">
          <label htmlFor="new-note" className="block text-[11px] font-semibold text-[#8C7355]">
            Add a note for page {currentPage}
          </label>
          <textarea
            id="new-note"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={5000}
            rows={3}
            placeholder="Write a thought, question or quote..."
            className="w-full px-3 py-2 text-xs rounded-xl border border-[#E8DFD3] bg-[#FAF7F2] focus:outline-hidden focus:border-[#8C7355] resize-y"
          />
          <button
            type="submit"
            disabled={saving || !draft.trim()}
            className="w-full px-4 py-2 rounded-xl text-xs font-semibold bg-[#2C2421] text-white hover:bg-[#433832] disabled:opacity-50"
          >
            {saving && !editingId ? 'Saving...' : 'Save note'}
          </button>
        </form>
      ) : (
        <p className="p-3 text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-xl">
          Notes are linked to the book's text. This PDF has no recognized text yet, so notes can be added after text
          recognition (OCR) has run.
        </p>
      )}

      {message && (
        <p
          role={message.kind === 'error' ? 'alert' : 'status'}
          className={`text-[11px] font-medium ${message.kind === 'error' ? 'text-red-700' : 'text-emerald-700'}`}
        >
          {message.text}
        </p>
      )}

      {notes.length === 0 ? (
        <EmptyState
          title="No notes yet"
          subtitle={canAddNotes ? 'Notes you save for this book appear here.' : 'Saved notes will appear here.'}
          icon={<FileText className="w-6 h-6" />}
        />
      ) : (
        notes.map((note) => (
          <div
            key={note.id}
            className="p-3.5 bg-white border border-[#E8DFD3] rounded-2xl shadow-2xs hover:border-[#8C7355] transition-all"
          >
            <div className="flex items-center justify-between text-[11px] text-[#8C7355] font-medium mb-1.5">
              <span>Page {note.pageNumber}</span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => requestPdfPage(note.pageNumber)}
                  className="flex items-center gap-0.5 text-[#2C2421] hover:text-[#8C7355] font-semibold"
                  title={`Go to page ${note.pageNumber}`}
                >
                  Jump <ArrowUpRight className="w-3 h-3" />
                </button>
                <button
                  onClick={() => {
                    setEditingId(note.id);
                    setEditText(note.content);
                    setMessage(null);
                  }}
                  className="text-stone-400 hover:text-[#2C2421] transition-colors"
                  title="Edit note"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => setConfirmDeleteId(note.id)}
                  disabled={saving}
                  className="text-stone-400 hover:text-red-600 transition-colors"
                  title="Delete note"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            {confirmDeleteId === note.id && (
              <div role="alertdialog" aria-label="Confirm note deletion" className="mb-2 p-2 rounded-xl bg-red-50 border border-red-200 text-[11px] text-red-900 flex items-center justify-between gap-2">
                <span>Delete this note permanently?</span>
                <span className="flex gap-1.5">
                  <button
                    onClick={async () => { setConfirmDeleteId(null); await run(() => deleteNote(note.id), 'Note deleted.'); }}
                    disabled={saving}
                    className="px-2 py-1 rounded-lg bg-red-700 text-white font-semibold"
                  >
                    Delete
                  </button>
                  <button onClick={() => setConfirmDeleteId(null)} className="px-2 py-1 rounded-lg border border-red-200 font-semibold">
                    Cancel
                  </button>
                </span>
              </div>
            )}
            {editingId === note.id ? (
              <div className="space-y-2">
                <textarea
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  maxLength={5000}
                  rows={3}
                  aria-label="Edit note text"
                  className="w-full px-3 py-2 text-xs rounded-xl border border-[#E8DFD3] bg-[#FAF7F2] focus:outline-hidden focus:border-[#8C7355]"
                />
                <div className="flex gap-2">
                  <button
                    onClick={() => submitEdit(note.id)}
                    disabled={saving || !editText.trim()}
                    className="px-3 py-1.5 rounded-lg text-[11px] font-semibold bg-[#2C2421] text-white disabled:opacity-50"
                  >
                    Save changes
                  </button>
                  <button
                    onClick={() => setEditingId(null)}
                    className="px-3 py-1.5 rounded-lg text-[11px] font-semibold border border-[#E8DFD3]"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <p className="text-xs text-[#2C2421] font-medium whitespace-pre-wrap leading-relaxed">{note.content}</p>
            )}
            <div className="mt-2 text-[10px] text-[#A69888]">
              {new Date(note.updatedAt || note.createdAt).toLocaleDateString(undefined, {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </div>
          </div>
        ))
      )}
    </div>
  );
};
