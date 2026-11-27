import React, { useState, useEffect, useRef } from 'react';
import { useReader } from '../context/ReaderContext';
import { aiService } from '../services/api';
import { Play, Pause, Square, Volume2, VolumeX, Gauge, Headphones, Loader2, Wand2 } from 'lucide-react';

/**
 * Summary narration.
 *
 *  1. Generated audio (primary): the server synthesizes the book's AI summary with
 *     Gemini TTS into an audio FILE, cached per summary, served access-checked.
 *     Real <audio> playback: play, pause, resume, stop, seek.
 *  2. Browser voice (fallback): the browser's own speech synthesis reads the same
 *     summary text. This is NOT a generated audio file and is labelled as such; the
 *     available voices (e.g. Indonesian) depend on the reader's device.
 *
 * Both read exactly the summary shown in the Summary panel and stop when the book
 * or the summary changes.
 */

const speechSupported = typeof window !== 'undefined' && 'speechSynthesis' in window;

function chunkSummary(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) || [clean];
  const chunks: string[] = [];
  let buf = '';
  for (const s of sentences) {
    if ((buf + s).length > 220 && buf) { chunks.push(buf.trim()); buf = ''; }
    buf += s;
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks;
}

/** Rough language guess for picking a browser voice (Indonesian vs English). */
export function guessLanguage(text: string): 'id-ID' | 'en-US' {
  const words = (text.toLowerCase().match(/\p{L}+/gu) || []).slice(0, 400);
  const id = new Set(['yang', 'dan', 'di', 'ini', 'itu', 'dengan', 'untuk', 'dari', 'pada', 'adalah', 'tidak', 'dalam', 'akan', 'oleh', 'karena', 'buku']);
  const en = new Set(['the', 'and', 'of', 'to', 'is', 'in', 'that', 'with', 'for', 'this', 'are', 'was', 'book', 'by']);
  let i = 0, e = 0;
  for (const w of words) { if (id.has(w)) i++; if (en.has(w)) e++; }
  return i > e ? 'id-ID' : 'en-US';
}

const fmt = (s: number) => (Number.isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '0:00');

export const AudioPlayer: React.FC = () => {
  const { book, summaryText, playbackSpeed, setSpeed } = useReader();
  const hasSummary = Boolean(summaryText && summaryText.trim().length > 0);
  const speedOptions = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);

  // ---- generated audio file ----
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const requestRef = useRef(0); // late responses for a previous book/summary are ignored
  const [audioState, setAudioState] = useState<'none' | 'generating' | 'ready' | 'error'>('none');
  const [audioError, setAudioError] = useState<string | null>(null);
  const [audioInfo, setAudioInfo] = useState<{ cached: boolean; voice: string } | null>(null);
  const [ttsProgress, setTtsProgress] = useState<{ done: number; total: number } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState({ current: 0, duration: 0 });

  // ---- browser voice ----
  const [speaking, setSpeaking] = useState(false);
  const [paused, setPaused] = useState(false);
  const [chunkIndex, setChunkIndex] = useState(0);
  const [chunkCount, setChunkCount] = useState(0);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const chunksRef = useRef<string[]>([]);

  const releaseAudio = () => {
    const a = audioRef.current;
    if (a) { a.pause(); a.removeAttribute('src'); a.load(); }
    if (objectUrlRef.current) { URL.revokeObjectURL(objectUrlRef.current); objectUrlRef.current = null; }
    setPlaying(false);
    setTime({ current: 0, duration: 0 });
  };
  const stopSpeech = () => {
    if (speechSupported) window.speechSynthesis.cancel();
    setSpeaking(false); setPaused(false); setChunkIndex(0); setChunkCount(0);
  };

  // A different book or summary: stop everything and forget the previous audio.
  useEffect(() => {
    requestRef.current++;
    stopSpeech();
    releaseAudio();
    setAudioState('none'); setAudioError(null); setAudioInfo(null); setVoiceNote(null);
    return () => { if (speechSupported) window.speechSynthesis.cancel(); };
  }, [book?.id, summaryText]);
  useEffect(() => () => releaseAudio(), []);

  // A summary is shown: load its narration automatically. The server starts the audio as
  // soon as a summary job completes, so this joins that work (or gets the cached file).
  // It does not start playing by itself. Narration needs a signed-in user.
  useEffect(() => {
    if (book && hasSummary && localStorage.getItem('elune_token')) void generateAudio(true);
  }, [book?.id, summaryText]);

  const generateAudio = async (auto = false) => {
    if (!book || !hasSummary || (!auto && audioState === 'generating')) return;
    const req = ++requestRef.current;
    stopSpeech();
    setAudioState('generating'); setAudioError(null); setTtsProgress(null);
    try {
      const res = await aiService.narrateSummary(
        book.id,
        (done, total) => { if (req === requestRef.current) setTtsProgress({ done, total }); },
        () => req !== requestRef.current
      );
      const blob = await aiService.fetchNarrationAudio(res.data.audioUrl);
      if (req !== requestRef.current) return;
      if (!blob.size || !/audio/.test(blob.type)) throw new Error('The server did not return audio.');
      releaseAudio();
      objectUrlRef.current = URL.createObjectURL(blob);
      const a = audioRef.current!;
      a.src = objectUrlRef.current;
      a.defaultPlaybackRate = playbackSpeed || 1; // loading a new src resets playbackRate to this
      a.playbackRate = playbackSpeed || 1;
      setAudioInfo({ cached: res.data.cached, voice: res.data.voice });
      setAudioState('ready');
      if (!auto) await a.play().catch(() => {}); // autoplay may be blocked; the Play button still works
    } catch (err: any) {
      if (req !== requestRef.current) return;
      setAudioState('error');
      setAudioError(err?.message || 'The audio could not be generated.');
    }
  };

  const togglePlay = async () => {
    const a = audioRef.current;
    if (!a || audioState !== 'ready') return;
    if (a.paused) await a.play().catch((e) => setAudioError(e?.message || 'Playback failed.'));
    else a.pause();
  };
  const stopAudio = () => {
    const a = audioRef.current;
    if (!a) return;
    a.pause();
    a.currentTime = 0;
  };

  // Browser speech (fallback)
  const speakFrom = (index: number) => {
    if (!speechSupported) return;
    const chunks = chunksRef.current;
    if (index < 0 || index >= chunks.length) { setSpeaking(false); setChunkIndex(0); return; }
    window.speechSynthesis.cancel();
    setChunkIndex(index);
    const utter = new SpeechSynthesisUtterance(chunks[index]);
    const lang = guessLanguage(summaryText || '');
    utter.lang = lang;
    const voice = window.speechSynthesis.getVoices().find((v) => v.lang.toLowerCase().startsWith(lang.slice(0, 2)));
    if (voice) utter.voice = voice;
    setVoiceNote(voice ? null : `No ${lang === 'id-ID' ? 'Indonesian' : 'English'} voice is installed on this device; the browser uses its default voice.`);
    utter.rate = playbackSpeed || 1;
    utter.onend = () => { if (index + 1 < chunks.length) speakFrom(index + 1); else { setSpeaking(false); setChunkIndex(0); } };
    utter.onerror = () => setSpeaking(false);
    window.speechSynthesis.speak(utter);
    setSpeaking(true); setPaused(false);
  };
  const handleSpeech = () => {
    if (!speechSupported || !summaryText) return;
    if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
    if (speaking && !paused) { window.speechSynthesis.pause(); setPaused(true); return; }
    if (speaking && paused) { window.speechSynthesis.resume(); setPaused(false); return; }
    chunksRef.current = chunkSummary(summaryText);
    setChunkCount(chunksRef.current.length);
    if (chunksRef.current.length) speakFrom(0);
  };

  const applySpeed = (speed: number) => {
    setSpeed(speed);
    setShowSpeedMenu(false);
    if (audioRef.current) {
      audioRef.current.defaultPlaybackRate = speed;
      audioRef.current.playbackRate = speed;
    }
    if (speaking) speakFrom(chunkIndex);
  };

  const progress =
    audioState === 'ready' && time.duration > 0
      ? (time.current / time.duration) * 100
      : chunkCount > 0 ? ((chunkIndex + 1) / chunkCount) * 100 : 0;

  return (
    <div className="bg-white border border-[#E8DFD3] rounded-2xl p-4 shadow-sm space-y-3" data-audio-state={audioState}>
      <audio
        ref={audioRef}
        preload="auto"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(e) => setTime({ current: e.currentTarget.currentTime, duration: e.currentTarget.duration })}
        onLoadedMetadata={(e) => { e.currentTarget.playbackRate = playbackSpeed || 1; setTime({ current: 0, duration: e.currentTarget.duration }); }}
        onError={() => { if (objectUrlRef.current) { setAudioState('error'); setAudioError('The audio file could not be played.'); } }}
      />
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-[#FAF7F2] border border-[#E8DFD3] text-[#8C7355] flex items-center justify-center shadow-2xs">
            <Headphones className="w-4 h-4" />
          </div>
          <div>
            <p className="text-xs font-bold text-[#2C2421] flex items-center gap-1.5">
              <span>Summary Narration</span>
              {(playing || (speaking && !paused)) && <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />}
            </p>
            <p className="text-[11px] text-[#8C7355]" data-audio-status>
              {!hasSummary
                ? 'Generate a summary first to enable audio'
                : audioState === 'generating'
                  ? `Generating the audio file${ttsProgress?.total ? ` (part ${Math.min(ttsProgress.done + 1, ttsProgress.total)} of ${ttsProgress.total})` : ''}...`
                  : audioState === 'ready'
                    ? `Generated audio${audioInfo?.cached ? ' (reused)' : ''} · ${fmt(time.current)} / ${fmt(time.duration)}`
                    : speaking
                      ? `Browser voice · part ${chunkIndex + 1} of ${chunkCount || 1}${paused ? ' (paused)' : ''}`
                      : 'Reads the AI summary aloud'}
            </p>
          </div>
        </div>
        <div className="relative">
          <button
            onClick={() => setShowSpeedMenu(!showSpeedMenu)}
            disabled={!hasSummary}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-[#665A4F] hover:bg-[#F2ECE1] transition-colors border border-[#E8DFD3] disabled:opacity-40"
          >
            <Gauge className="w-3 h-3" />
            <span>{playbackSpeed}x</span>
          </button>
          {showSpeedMenu && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setShowSpeedMenu(false)} />
              <div className="absolute right-0 top-full mt-1.5 bg-white rounded-xl shadow-xl border border-[#E8DFD3] p-1.5 z-50 min-w-[70px] flex flex-col gap-0.5">
                {speedOptions.map((speed) => (
                  <button
                    key={speed}
                    onClick={() => applySpeed(speed)}
                    className={`px-3 py-1.5 text-xs rounded-lg text-left font-medium transition-colors ${playbackSpeed === speed ? 'bg-[#2C2421] text-white' : 'text-[#2C2421] hover:bg-[#FAF7F2]'}`}
                  >
                    {speed}x
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="w-full bg-[#E8DFD3] h-1.5 rounded-full overflow-hidden">
        <div className="bg-[#8C7355] h-full transition-all duration-300" style={{ width: `${progress}%` }} />
      </div>

      {audioError && (
        <p role="alert" className="text-[11px] text-red-700">{audioError}</p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {audioState === 'ready' ? (
          <>
            <button onClick={stopAudio} title="Stop" className="p-2 text-[#665A4F] hover:text-[#2C2421] hover:bg-[#F2ECE1] rounded-full transition-colors">
              <Square className="w-4 h-4" />
            </button>
            <button
              onClick={togglePlay}
              className="px-4 py-2 rounded-xl bg-[#2C2421] hover:bg-[#433832] text-white text-xs font-semibold flex items-center gap-1.5"
            >
              {playing ? <><Pause className="w-3.5 h-3.5" /><span>Pause</span></> : <><Play className="w-3.5 h-3.5" /><span>{time.current > 0 ? 'Resume' : 'Play'}</span></>}
            </button>
          </>
        ) : (
          <button
            onClick={() => void generateAudio()}
            disabled={!hasSummary || audioState === 'generating'}
            className="px-4 py-2 rounded-xl bg-[#2C2421] hover:bg-[#433832] text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {audioState === 'generating' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />}
            <span>{audioState === 'generating' ? 'Generating...' : 'Generate audio'}</span>
          </button>
        )}
      </div>

      {/* Fallback: device speech, explicitly not a generated file */}
      <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#F2ECE1]">
        <span className="text-[10px] text-[#A69888]">
          {speechSupported ? 'Browser voice: device speech, not an audio file' : 'Browser voice not supported here'}
        </span>
        <div className="flex items-center gap-1">
          {speaking && (
            <button onClick={stopSpeech} title="Stop browser voice" className="p-1.5 text-[#665A4F] hover:bg-[#F2ECE1] rounded-full">
              <Square className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            onClick={handleSpeech}
            disabled={!hasSummary || !speechSupported}
            className="px-2.5 py-1 rounded-lg border border-[#E8DFD3] text-[11px] font-semibold text-[#2C2421] flex items-center gap-1 disabled:opacity-40"
          >
            {speechSupported ? <Volume2 className="w-3 h-3" /> : <VolumeX className="w-3 h-3" />}
            <span>{speaking && !paused ? 'Pause voice' : paused ? 'Resume voice' : 'Listen (browser voice)'}</span>
          </button>
        </div>
      </div>
      {voiceNote && <p className="text-[10px] text-amber-800">{voiceNote}</p>}
    </div>
  );
};
