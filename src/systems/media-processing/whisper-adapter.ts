import type { TranscriptionEngine, TranscriptionResult } from './contracts.ts';

export class WhisperAdapter implements TranscriptionEngine {
  async transcribe(audioPath: string): Promise<TranscriptionResult> {
    console.log(`[Whisper] Transcribing ${audioPath}...`);
    // Real implementation would call whisper CLI or faster-whisper via python
    return {
      text: "This is a mock transcription.",
      segments: [
        { start: 0, end: 2, text: "This is a" },
        { start: 2, end: 4, text: "mock transcription." },
      ],
    };
  }
}
