export interface MediaProbeResult {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  codec: string;
}

export interface MediaProcessor {
  probe(filePath: string): Promise<MediaProbeResult>;
  extractAudio(videoPath: string, audioPath: string): Promise<void>;
  generateThumbnail(videoPath: string, thumbPath: string, timeSec: number): Promise<void>;
}

export interface TranscriptionResult {
  text: string;
  segments: Array<{
    start: number;
    end: number;
    text: string;
  }>;
}

export interface TranscriptionEngine {
  transcribe(audioPath: string): Promise<TranscriptionResult>;
}
