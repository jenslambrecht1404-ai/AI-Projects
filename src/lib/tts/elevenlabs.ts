/**
 * ElevenLabs TTS / Voice Cloning Integration
 *
 * Generates MP3 audio for each chapter using ElevenLabs API.
 * Supports Voice Cloning via a pre-cloned Voice ID set in .env.
 */

export interface TTSRequest {
  text: string;
  chapterTitle: string;
  chapterNumber: number;
}

export interface TTSResult {
  audioBuffer: Buffer;
  filename: string;
  durationEstimateSec: number;
}

const ELEVENLABS_BASE = "https://api.elevenlabs.io/v1";

// Words per minute estimate for audio duration calculation
const WORDS_PER_MINUTE = 140;

// ElevenLabs rejects requests over ~5000 characters on most plans. A single
// 600-word German chapter can exceed that (German averages ~7 chars/word
// plus markdown), so long chapters must be split into multiple TTS calls
// and the resulting audio concatenated.
const MAX_CHARS_PER_REQUEST = 4000;

const FETCH_TIMEOUT_MS = 60_000;

export async function generateChapterAudio(req: TTSRequest): Promise<TTSResult> {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  const voiceId = process.env.ELEVENLABS_VOICE_ID || "21m00Tcm4TlvDq8ikWAM"; // Default: Rachel

  if (!apiKey) {
    console.warn("[ElevenLabs] No API key — returning silent placeholder audio");
    return buildSilentPlaceholder(req);
  }

  // Markdown artifacts (###, **bold**, bullet •) read badly out loud —
  // strip them before synthesis so the audiobook doesn't narrate symbols.
  const spokenText = stripMarkdownForSpeech(req.text);
  const chunks = splitForTts(spokenText, MAX_CHARS_PER_REQUEST);

  const audioParts: Buffer[] = [];
  for (const chunk of chunks) {
    audioParts.push(await synthesizeChunk(chunk, apiKey, voiceId));
  }

  const audioBuffer = Buffer.concat(audioParts);
  const wordCount = spokenText.split(/\s+/).filter(Boolean).length;
  const durationEstimateSec = Math.ceil((wordCount / WORDS_PER_MINUTE) * 60);

  return {
    audioBuffer,
    filename: `kapitel-${req.chapterNumber}-${slugify(req.chapterTitle)}.mp3`,
    durationEstimateSec,
  };
}

async function synthesizeChunk(text: string, apiKey: string, voiceId: string, retries = 2): Promise<Buffer> {
  const modelId = process.env.ELEVENLABS_MODEL_ID || "eleven_multilingual_v2";

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(`${ELEVENLABS_BASE}/text-to-speech/${voiceId}`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "xi-api-key": apiKey,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text,
          model_id: modelId,
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75,
            style: 0.0,
            use_speaker_boost: true,
          },
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        const isRetryable = response.status === 429 || response.status >= 500;
        if (isRetryable && attempt < retries) {
          const delayMs = Math.min(1000 * 2 ** attempt, 8000);
          console.warn(
            `[ElevenLabs] API error ${response.status} (Versuch ${attempt + 1}/${retries + 1}), retry in ${delayMs}ms`
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw new Error(`ElevenLabs API error ${response.status}: ${errorText}`);
      }

      const arrayBuffer = await response.arrayBuffer();
      return Buffer.from(arrayBuffer);
    } catch (error) {
      const isAbort = error instanceof Error && error.name === "AbortError";
      if (isAbort && attempt < retries) {
        console.warn(`[ElevenLabs] Request timed out (Versuch ${attempt + 1}/${retries + 1}), retrying`);
        continue;
      }
      if (isAbort) throw new Error("ElevenLabs API: Zeitüberschreitung bei der Audio-Generierung.");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  throw new Error("ElevenLabs API: Audio-Generierung nach mehreren Versuchen fehlgeschlagen.");
}

/**
 * Lists available voices on the account (useful for the UI voice selector).
 */
export async function listAvailableVoices(): Promise<Array<{ voice_id: string; name: string }>> {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) return [];

  const response = await fetch(`${ELEVENLABS_BASE}/voices`, {
    headers: { "xi-api-key": apiKey },
  });

  if (!response.ok) return [];
  const data = (await response.json()) as { voices: Array<{ voice_id: string; name: string }> };
  return data.voices ?? [];
}

function buildSilentPlaceholder(req: TTSRequest): TTSResult {
  // Minimal valid MP3 header (silent, 1 sec) as placeholder when no API key
  const silentMp3 = Buffer.from([
    0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);

  return {
    audioBuffer: silentMp3,
    filename: `kapitel-${req.chapterNumber}-${slugify(req.chapterTitle)}-placeholder.mp3`,
    durationEstimateSec: 0,
  };
}

/**
 * Removes markdown syntax the chapter text was written with (###
 * headings, **bold**, • bullets) so a TTS engine doesn't speak the raw
 * symbols. This only affects what's sent to ElevenLabs — the .docx keeps
 * the original formatted text.
 */
function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, "") // heading markers
    .replace(/\*\*([^*]+)\*\*/g, "$1") // bold
    .replace(/\*([^*]+)\*/g, "$1") // italics
    .replace(/^[•\-*]\s+/gm, "") // bullet markers
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Splits text into chunks under `maxChars`, breaking on paragraph and
 * sentence boundaries so each chunk still sounds natural when the
 * resulting MP3 buffers are concatenated.
 */
function splitForTts(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const paragraphs = text.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";

  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };

  for (const paragraph of paragraphs) {
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }

    // Paragraph alone doesn't fit with what's accumulated — flush, then
    // split the paragraph itself on sentence boundaries if needed.
    flush();
    if (paragraph.length <= maxChars) {
      current = paragraph;
      continue;
    }

    const sentences = paragraph.split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      const sentenceCandidate = current ? `${current} ${sentence}` : sentence;
      if (sentenceCandidate.length <= maxChars) {
        current = sentenceCandidate;
      } else {
        flush();
        // A single sentence longer than maxChars (rare) — hard-split it.
        current = sentence.length > maxChars ? sentence.slice(0, maxChars) : sentence;
      }
    }
  }
  flush();

  return chunks.length > 0 ? chunks : [text.slice(0, maxChars)];
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[äöüÄÖÜ]/g, (c) => ({ ä: "ae", ö: "oe", ü: "ue", Ä: "ae", Ö: "oe", Ü: "ue" }[c] ?? c))
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .substring(0, 50);
}
