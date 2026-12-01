import { handleFallbackRequest } from './mockFallback';
import { clearLocalPdfCache } from '../utils/localBookStorage';

export const API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';

/**
 * Whether the offline/mock fallback is allowed. The mock returns fake data and
 * writes to localStorage, which must NEVER masquerade as real persistence when
 * a real backend is configured. We disable it whenever an explicit VITE_API_URL
 * is provided, or when VITE_DISABLE_MOCK is set. This keeps the database as the
 * single source of truth and surfaces real errors instead of silent fake success.
 */
const MOCK_FALLBACK_ENABLED =
  import.meta.env.VITE_DISABLE_MOCK !== 'true' && !import.meta.env.VITE_API_URL;

/** True only in the explicit offline demo mode (no VITE_API_URL). Real-backend mode never uses mock data. */
export const IS_DEMO_MOCK_MODE = MOCK_FALLBACK_ENABLED;

/**
 * False when a page served over HTTPS (e.g. Vercel) would have to call an
 * http://localhost API: that is never this deployment's backend, only whatever
 * happens to run on the visitor's own machine.
 */
export const isApiReachableFromPage = (): boolean => {
  const isHttpsOrigin = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const isLocalApi = API_BASE_URL.startsWith('http://localhost') || API_BASE_URL.startsWith('http://127.0.0.1');
  return !(isHttpsOrigin && isLocalApi);
};

/**
 * Resolve a possibly-relative asset path (e.g. "/uploads/book-123.pdf")
 * returned by the backend into an absolute URL against the API origin.
 * Already-absolute URLs (http/https/blob/data) are returned unchanged.
 */
export const resolveAssetUrl = (url?: string | null): string | null => {
  if (!url) return null;
  if (/^(https?:|blob:|data:)/i.test(url)) return url;
  return `${API_BASE_URL}${url.startsWith('/') ? '' : '/'}${url}`;
};

class ApiClient {
  private getHeaders(customHeaders: Record<string, string> = {}): HeadersInit {
    const token = localStorage.getItem('elune_token');
    const headers: Record<string, string> = {
      ...customHeaders,
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
  }

  async request<T>(endpoint: string, options: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    // If running on HTTPS (e.g. Vercel) and API URL is HTTP localhost, that
    // "server" is at best an unrelated process on the visitor's machine.
    // Use the demo store immediately instead of calling it:
    if (!isApiReachableFromPage() && MOCK_FALLBACK_ENABLED) {
      return handleFallbackRequest<T>(endpoint, options);
    }

    const url = `${API_BASE_URL}${endpoint}`;
    const headers = this.getHeaders(options.headers as Record<string, string>);

    // Add AbortController timeout to prevent hanging connections
    const controller = new AbortController();
    const isUpload = options.body instanceof FormData;
    const { timeoutMs: requestedTimeoutMs, ...fetchOptions } = options;
    // Uploads pass a size-aware timeout (see utils/uploadReliability.ts).
    const timeoutMs = requestedTimeoutMs ?? (isUpload ? 60000 : 6000);
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        ...fetchOptions,
        signal: controller.signal,
        headers: {
          ...headers,
          ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        },
      });

      clearTimeout(timeoutId);

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        if (response.status === 401) {
          localStorage.removeItem('elune_token');
          localStorage.removeItem('elune_user');
          // Session invalidated: drop cached private PDFs too.
          void clearLocalPdfCache();
        }
        // Keep the HTTP status and server error code so callers can react precisely.
        throw Object.assign(new Error(data.message || data.error || `HTTP ${response.status}`), {
          status: response.status,
          code: typeof data.error === 'string' ? data.error : undefined,
        });
      }

      return data;
    } catch (err: any) {
      clearTimeout(timeoutId);

      // If error was returned by an active server (e.g. validation error, 401), rethrow it
      if (
        err.message &&
        !err.message.includes('Failed to fetch') &&
        !err.message.includes('NetworkError') &&
        !err.message.includes('Load failed') &&
        !err.message.includes('aborted') &&
        err.name !== 'AbortError'
      ) {
        throw err;
      }

      // Network unreachable or timed out.
      // Only fall back to local mock storage when it is explicitly allowed
      // (no real backend configured). Otherwise surface the real error so the
      // UI never shows fake success or silently substitutes hardcoded data.
      if (!MOCK_FALLBACK_ENABLED) {
        const isTimeout = err.name === 'AbortError' || (err.message || '').includes('aborted');
        throw Object.assign(
          new Error(
            isTimeout
              ? 'The server took too long to respond. Please check your connection and try again.'
              : 'Unable to reach the server. Please check your connection and try again.'
          ),
          { code: isTimeout ? 'CLIENT_TIMEOUT' : 'NETWORK_ERROR' }
        );
      }
      console.warn(`API unreachable or timed out (${url}), utilizing client sanctuary storage.`);
      return handleFallbackRequest<T>(endpoint, options);
    }
  }

  get<T>(endpoint: string) {
    return this.request<T>(endpoint, { method: 'GET' });
  }

  post<T>(endpoint: string, body?: any) {
    return this.request<T>(endpoint, {
      method: 'POST',
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
  }

  put<T>(endpoint: string, body?: any) {
    return this.request<T>(endpoint, {
      method: 'PUT',
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
  }

  delete<T>(endpoint: string) {
    return this.request<T>(endpoint, { method: 'DELETE' });
  }
}

export const api = new ApiClient();

// Auth Service
export const authService = {
  login: (data: { email: string; password: string }) =>
    api.post<{ success: boolean; data: { user: any; token: string } }>('/api/auth/login', data),

  register: (data: { name: string; email: string; password: string }) =>
    api.post<{ success: boolean; data: { user: any; token: string } }>('/api/auth/register', data),

  me: () =>
    api.get<{ success: boolean; data: { user: any } }>('/api/auth/me'),

  logout: () =>
    api.post<{ success: boolean; message: string }>('/api/auth/logout'),
};

// Book Service
export const bookService = {
  getExplore: (params: { search?: string; categoryId?: string; page?: number; limit?: number }) => {
    const query = new URLSearchParams();
    if (params.search) query.append('search', params.search);
    if (params.categoryId) query.append('categoryId', params.categoryId);
    if (params.page) query.append('page', params.page.toString());
    if (params.limit) query.append('limit', params.limit.toString());
    return api.get<{ success: boolean; data: { books: any[]; pagination: any } }>(`/api/books?${query.toString()}`);
  },

  getById: (bookId: string) =>
    api.get<{ success: boolean; data: { book: any } }>(`/api/books/${bookId}`),

  upload: (formData: FormData, opts: { timeoutMs?: number } = {}) =>
    api.request<{ success: boolean; data: { book: any; deduplicated?: boolean }; message: string }>('/api/books/upload', {
      method: 'POST',
      body: formData,
      timeoutMs: opts.timeoutMs,
    }),

  /** Server-side state of an upload attempt (owner-scoped); used to reconcile after a timeout. */
  getUploadStatus: (clientUploadId: string) =>
    api.get<{ success: boolean; data: { status: 'completed' | 'processing' | 'failed' | 'unknown'; book?: any } }>(
      `/api/books/upload-status/${encodeURIComponent(clientUploadId)}`
    ),

  /** Small, access-checked status poll (used while a book is being processed, e.g. OCR). */
  getProcessingStatus: (bookId: string) =>
    api.get<{ success: boolean; data: { bookId: string; processingStatus: string; processingError: string | null } }>(
      `/api/books/${encodeURIComponent(bookId)}/processing-status`
    ),

  /** Page-level OCR status (counts by status / source) for a book the user may read. */
  getOcrStatus: (bookId: string) =>
    api.get<{ success: boolean; data: { supported: boolean; processingStatus: string; processingError: string | null; totalPages: number; job: any } }>(
      `/api/books/${encodeURIComponent(bookId)}/ocr`
    ),

  /** Start / resume OCR (owner or admin). Only pages without readable text are processed. */
  startOcr: (bookId: string, range: { fromPage?: number; toPage?: number } = {}) =>
    api.post<{ success: boolean; data: { ocr: any }; message: string }>(`/api/books/${encodeURIComponent(bookId)}/ocr`, range),

  getMyUploads: () =>
    api.get<{ success: boolean; data: { books: any[] } }>('/api/books/my-uploads'),
};

// Library Service
export const libraryService = {
  getMyLibrary: () =>
    api.get<{ success: boolean; data: { library: any[] } }>('/api/library'),

  addToLibrary: (bookId: string) =>
    api.post<{ success: boolean; message: string }>(`/api/library/${bookId}`),

  removeFromLibrary: (bookId: string) =>
    api.delete<{ success: boolean; message: string }>(`/api/library/${bookId}`),

  toggleFavorite: (bookId: string) =>
    api.post<{ success: boolean; data: { bookId: string; isFavorite: boolean }; message: string }>(
      `/api/library/favorite/${encodeURIComponent(bookId)}`
    ),
};

// Reader Service
export const readerService = {
  getReaderData: (bookId: string) =>
    api.get<{
      success: boolean;
      data: {
        book: any;
        chapters?: any[];
        readingProgress: any;
        bookmarks?: any[];
        notes?: any[];
        userBookmarks?: any[];
        userNotes?: any[];
        audioSegments?: any[];
      };
    }>(`/api/reader/${bookId}`),

  getBookContent: (bookId: string) =>
    api.get<{
      success: boolean;
      data: {
        book: any;
        chapters: any[];
        pages: number;
        totalBlocks: number;
      };
    }>(`/api/books/${bookId}/content`),

  saveProgress: (
    bookId: string,
    data: {
      chapterId?: string;
      contentBlockId?: string;
      pageNumber: number;
      progressPercentage: number;
    }
  ) =>
    api.post<{ success: boolean; data: { progress: any } }>(`/api/reader/${bookId}/progress`, data),
};

// Bookmark Service
export const bookmarkService = {
  getBookmarksByBook: (bookId: string) =>
    api.get<{ success: boolean; data: { bookmarks: any[] } }>(`/api/books/${bookId}/bookmarks`),

  getAllBookmarks: () =>
    api.get<{ success: boolean; data: { bookmarks: any[] } }>('/api/bookmarks'),

  createBookmark: (
    bookId: string,
    data: {
      chapterId: string;
      contentBlockId: string;
      pageNumber: number;
      note?: string;
    }
  ) =>
    api.post<{ success: boolean; data: { bookmark: any } }>(`/api/books/${bookId}/bookmarks`, data),

  deleteBookmark: (bookmarkId: string) =>
    api.delete<{ success: boolean; message: string }>(`/api/bookmarks/${bookmarkId}`),
};

// Note Service
export const noteService = {
  getNotesByBook: (bookId: string) =>
    api.get<{ success: boolean; data: { notes: any[] } }>(`/api/books/${bookId}/notes`),

  getAllNotes: () =>
    api.get<{ success: boolean; data: { notes: any[] } }>('/api/notes'),

  createNote: (
    bookId: string,
    data: {
      chapterId: string;
      contentBlockId: string;
      pageNumber: number;
      content: string;
    }
  ) =>
    api.post<{ success: boolean; data: { note: any } }>(`/api/books/${bookId}/notes`, data),

  updateNote: (noteId: string, content: string) =>
    api.put<{ success: boolean; data: { note: any } }>(`/api/notes/${noteId}`, { content }),

  deleteNote: (noteId: string) =>
    api.delete<{ success: boolean; message: string }>(`/api/notes/${noteId}`),
};

// Highlight Service (uses existing /api/highlights endpoints)
export const highlightService = {
  getHighlights: (bookId?: string) =>
    api.get<{ success: boolean; data: { highlights: any[] } }>(
      bookId ? `/api/highlights?bookId=${encodeURIComponent(bookId)}` : '/api/highlights'
    ),

  createHighlight: (data: {
    bookId: string;
    text: string;
    color?: 'amber' | 'sage' | 'rose' | 'sky';
    pageNumber?: number;
    chapterId?: string;
    contentBlockId?: string;
    startOffset?: number;
    endOffset?: number;
  }) => api.post<{ success: boolean; data: { highlight: any } }>('/api/highlights', data),

  deleteHighlight: (highlightId: string) =>
    api.delete<{ success: boolean; message: string }>(`/api/highlights/${encodeURIComponent(highlightId)}`),
};

// Audio Service
export const audioService = {
  getAudioForChapter: (bookId: string, chapterId: string) =>
    api.get<{
      success: boolean;
      data: {
        audioTrack: any;
        segments: any[];
      };
    }>(`/api/audio/${bookId}/${chapterId}`),
};

/** Public status of a full-book summary job (GET /api/ai/summary/book/:id). */
export interface SummaryJobStatus {
  id: string;
  status: 'QUEUED' | 'UPLOADING' | 'READING_PDF' | 'ANALYZING_CONTENT' | 'GENERATING_SUMMARY' | 'VALIDATING_SUMMARY' | 'SAVING_SUMMARY' | 'COMPLETED' | 'FAILED';
  input: 'pdf' | 'text' | null;
  model: string | null;
  partsDone: number;
  partsTotal: number;
  partsReused: number;
  errorCode: string | null;
  errorMessage: string | null;
  summaryId: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

// AI Service
export const aiService = {
  // AI calls take far longer than ordinary requests (the default client timeout is
  // 6 s): real Gemini answers need tens of seconds.
  /** One request. A long book answers 202 { state: 'running', progress } while the server keeps working. */
  summarizeBook: (bookId: string, refresh = false) =>
    api.request<{ success: boolean; data: any }>(`/api/ai/summarize/book/${bookId}${refresh ? '?refresh=true' : ''}`, { method: 'POST', timeoutMs: 60000 }),

  /** Saved AI summary (or null) and the latest summary job's status. Makes no AI request. */
  getBookSummary: (bookId: string) =>
    api.request<{ success: boolean; data: { summary: any | null; job: SummaryJobStatus | null } }>(`/api/ai/summary/book/${encodeURIComponent(bookId)}`, { method: 'GET', timeoutMs: 15000 }),

  /**
   * Polls the job status (GET, no AI request) until the job finishes. Resolves with the
   * saved summary when it COMPLETED; rejects with the job's error code/message when it FAILED.
   * The job runs on the server: stopping the poll (isCancelled) does not stop it.
   */
  waitForSummaryJob: async (
    bookId: string,
    onJob?: (job: SummaryJobStatus) => void,
    isCancelled?: () => boolean,
    sinceJobId?: string
  ): Promise<{ success: boolean; data: any }> => {
    let networkFailures = 0;
    for (;;) {
      if (isCancelled?.()) throw Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' });
      let res;
      try {
        res = await aiService.getBookSummary(bookId);
        networkFailures = 0;
      } catch (err: any) {
        // A short backend hiccup is tolerated; a backend that stays away is reported.
        if ((err?.code === 'NETWORK_ERROR' || err?.code === 'CLIENT_TIMEOUT') && ++networkFailures < 4) {
          await new Promise((r) => setTimeout(r, 4000));
          continue;
        }
        throw err;
      }
      // The latest job is the one this poll follows (sinceJobId only documents which one was started).
      const job = res.data?.job;
      void sinceJobId;
      if (job) onJob?.(job);
      if (!job || job.status === 'COMPLETED') {
        if (res.data?.summary) return { success: true, data: res.data.summary };
        throw Object.assign(new Error('The server reports no saved summary for this book.'), { code: 'SUMMARY_UNAVAILABLE' });
      }
      if (job.status === 'FAILED') {
        throw Object.assign(new Error(job.errorMessage || 'The summary could not be generated.'), { code: job.errorCode || 'SUMMARY_FAILED' });
      }
      await new Promise((r) => setTimeout(r, 4000));
    }
  },

  /** Starts (or joins) the server job, then follows it to the end. */
  summarizeBookComplete: async (
    bookId: string,
    refresh = false,
    onJob?: (job: SummaryJobStatus) => void,
    isCancelled?: () => boolean
  ): Promise<{ success: boolean; data: any }> => {
    // The start request waits on the server (up to ~20 s) before answering 202. Meanwhile the
    // status endpoint already shows the real stage, so it is polled alongside.
    let pending = true;
    const startedAt = Date.now() - 5000; // clock skew allowance: only jobs started by this request
    const sidePoll = (async () => {
      while (pending) {
        await new Promise((r) => setTimeout(r, 2000));
        if (!pending || isCancelled?.()) return;
        try {
          const st = await aiService.getBookSummary(bookId);
          const job = st.data?.job;
          if (pending && job && !['COMPLETED', 'FAILED'].includes(job.status) && new Date(job.startedAt).getTime() >= startedAt) onJob?.(job);
        } catch { /* the start request reports its own errors */ }
      }
    })();
    let res;
    try {
      res = await aiService.summarizeBook(bookId, refresh);
    } finally {
      pending = false;
      void sidePoll;
    }
    if (res?.data?.state !== 'running') return res;
    return aiService.waitForSummaryJob(bookId, onJob, isCancelled, res.data.jobId);
  },

  summarizeChapter: (chapterId: string, refresh = false) =>
    api.request<{ success: boolean; data: any }>(`/api/ai/summarize/chapter/${chapterId}${refresh ? '?refresh=true' : ''}`, { method: 'POST', timeoutMs: 180000 }),

  askQuestion: (bookId: string, question: string) =>
    api.request<{ success: boolean; data: { chat: any } }>(`/api/ai/ask/${bookId}`, { method: 'POST', body: JSON.stringify({ question }), timeoutMs: 120000 }),

  getFlashcards: (bookId: string) =>
    api.request<{ success: boolean; data: { flashcards: any[] } }>(`/api/ai/flashcards/${bookId}`, { method: 'POST', timeoutMs: 120000 }),

  getQuiz: (bookId: string) =>
    api.request<{ success: boolean; data: { quiz?: any[]; quizzes?: any[] } }>(`/api/ai/quiz/${bookId}`, { method: 'POST', timeoutMs: 120000 }),

  /** Generate (or reuse) the audio narration of the book's AI summary. */
  narrateSummary: async (
    bookId: string,
    onProgress?: (done: number, total: number) => void,
    isCancelled?: () => boolean
  ): Promise<{ success: boolean; data: { audioUrl: string; durationSeconds: number; cached: boolean; voice: string; model: string; kind: string; summaryId?: string } }> => {
    // Initial POST triggers synthesis (or joins an existing job).
    const initial = await api.request<{ success: boolean; data: any }>(`/api/ai/narration/book/${encodeURIComponent(bookId)}`, { method: 'POST', timeoutMs: 90000 });
    if (initial?.data?.state !== 'running') return initial;
    onProgress?.(initial.data.chunksDone, initial.data.chunksTotal);

    // Subsequent polls use GET (read-only status check; no AI trigger).
    for (;;) {
      await new Promise((r) => setTimeout(r, 4000));
      if (isCancelled?.()) throw Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' });
      const res = await api.request<{ success: boolean; data: any }>(`/api/ai/narration/book/${encodeURIComponent(bookId)}/status`, { method: 'GET', timeoutMs: 30000 });
      if (res?.data?.state !== 'running') {
        // If the status endpoint returns a completed result, return it.
        // If it only returns status, do a final POST to get the full result.
        if (res?.data?.audioUrl) return res;
        return api.request(`/api/ai/narration/book/${encodeURIComponent(bookId)}`, { method: 'POST', timeoutMs: 90000 });
      }
      onProgress?.(res.data.chunksDone, res.data.chunksTotal);
    }
  },

  /** Download a generated narration with the user's token (an <audio> tag cannot send it). */
  fetchNarrationAudio: async (audioUrl: string): Promise<Blob> => {
    const token = localStorage.getItem('elune_token');
    const res = await fetch(resolveAssetUrl(audioUrl)!, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw Object.assign(new Error(j.message || `Audio could not be loaded (HTTP ${res.status}).`), { status: res.status, code: j.error });
    }
    return res.blob();
  },

  getMindMap: (bookId: string) =>
    api.request<{ success: boolean; data: { mindmap: any } }>(`/api/ai/mindmap/${bookId}`, { method: 'POST', timeoutMs: 120000 }),
};

// Admin Service
export const adminService = {
  getStatistics: async () => {
    const res = await api.request<{ success: boolean; data: any }>('/api/admin/statistics', {
      method: 'GET',
      timeoutMs: 25000,
    });
    if (res.success && res.data) {
      const raw = res.data.statistics ?? res.data;
      return {
        ...res,
        data: {
          statistics: {
            ...raw,
            totalAIRequests: raw.totalAIRequests ?? raw.totalAiRequests ?? 0,
          },
        },
      };
    }
    return res as { success: boolean; data: { statistics: any } };
  },

  getUsers: () =>
    api.request<{ success: boolean; data: { users: any[] } }>('/api/admin/users', {
      method: 'GET',
      timeoutMs: 25000,
    }),

  getAllBooks: () =>
    api.get<{ success: boolean; data: { books: any[] } }>('/api/admin/books'),

  getPendingBooks: () =>
    api.get<{ success: boolean; data: { books?: any[]; pendingBooks?: any[] } }>('/api/admin/books/pending'),

  approveBook: (bookId: string, notes?: string) =>
    api.put<{ success: boolean; data: { book: any }; message: string }>(`/api/admin/books/${bookId}/approve`, { notes }),

  rejectBook: (bookId: string, reason: string) =>
    api.put<{ success: boolean; data: { book: any }; message: string }>(`/api/admin/books/${bookId}/reject`, { reason }),

  reviewBook: (bookId: string, data: { action: 'APPROVE' | 'REJECT'; rejectionReason?: string }) =>
    api.post<{ success: boolean; data: { book: any }; message: string }>(`/api/admin/books/${bookId}/review`, data),

  toggleVisibility: (bookId: string) =>
    api.post<{ success: boolean; data: { book: any }; message: string }>(`/api/admin/books/${bookId}/toggle-visibility`),
};

// Category Service
export const categoryService = {
  getAll: () =>
    api.get<{ success: boolean; data: { categories: any[] } }>('/api/categories'),

  create: (name: string, description?: string) =>
    api.post<{ success: boolean; data: { category: any } }>('/api/categories', { name, description }),

  update: (id: string, data: { name?: string; description?: string | null }) =>
    api.put<{ success: boolean; data: { category: any } }>(`/api/categories/${encodeURIComponent(id)}`, data),

  /** Delete; a category still used by books needs `reassignTo` (another category id). */
  remove: (id: string, reassignTo?: string) =>
    api.delete<{ success: boolean; data: { id: string; movedBooks: number } }>(
      `/api/categories/${encodeURIComponent(id)}${reassignTo ? `?reassignTo=${encodeURIComponent(reassignTo)}` : ''}`
    ),
};

// User Service
export const userService = {
  getDashboard: () =>
    api.get<{ success: boolean; data: any }>('/api/user/dashboard'),
};
