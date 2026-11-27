import { prisma } from '../config/prisma';

export interface TTSRequest {
  text: string;
  voice?: string;
  speed?: number;
  bookId?: string;
  chapterId?: string;
  userId?: string;
}

export interface TTSResult {
  audioUrl: string;
  duration?: number;
  provider: string;
}

export interface ITTSProvider {
  name: string;
  isConfigured(): boolean;
  synthesize(req: TTSRequest): Promise<TTSResult>;
}

/**
 * No generic server TTS provider is configured. (The former placeholder returned a
 * made-up audio URL and stored it as if audio had been generated.) Generated book
 * audio is the summary narration: POST /api/ai/narration/book/:bookId.
 */
export class UnconfiguredTTSProvider implements ITTSProvider {
  name = 'none';

  isConfigured(): boolean {
    return false;
  }

  async synthesize(): Promise<TTSResult> {
    throw new Error('No generic text-to-speech provider is configured.');
  }
}

export class TTSService {
  private provider: ITTSProvider;

  constructor(provider?: ITTSProvider) {
    this.provider = provider || new UnconfiguredTTSProvider();
  }

  setProvider(provider: ITTSProvider) {
    this.provider = provider;
  }

  async generateSpeech(req: TTSRequest): Promise<TTSResult> {
    if (!req.text || req.text.trim().length === 0) {
      throw new Error('Text to synthesize is required and cannot be empty');
    }

    if (!this.provider.isConfigured()) {
      throw new Error(
        'Free-text speech synthesis is not available on this server. Book audio is generated from the AI summary: POST /api/ai/narration/book/:bookId.'
      );
    }

    const result = await this.provider.synthesize(req);

    // Save generated audio record if bookId is provided
    if (req.bookId) {
      await prisma.audioTrack.create({
        data: {
          userId: req.userId || null,
          bookId: req.bookId,
          chapterId: req.chapterId || null,
          audioUrl: result.audioUrl,
          duration: result.duration || 0
        }
      });
    }

    return result;
  }
}

export const ttsService = new TTSService();
