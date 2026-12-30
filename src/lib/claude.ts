/**
 * Claude AI Integration
 * Handles transcript analysis, chapter generation, and streaming.
 */

import Anthropic from "@anthropic-ai/sdk";
import { AIModel, AudienceLevel, AUDIENCE_TONE_PROMPTS, CORPORATE_CONFIG } from "@/lib/config";

let anthropicClient: Anthropic | null = null;

function getClient(): Anthropic {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error(
      "ANTHROPIC_API_KEY fehlt. Bitte in der Datei .env.local eintragen und den Server neu starten (npm run dev)."
    );
  }
  if (!anthropicClient) {
    anthropicClient = new Anthropic({ apiKey });
  }
  return anthropicClient;
}

/**
 * Extracts the first JSON object from a model response, tolerating
 * markdown fences and surrounding prose.
 */
function extractJson(text: string): string {
  const cleaned = text.replace(/```json\n?|\n?```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error("Die KI-Antwort enthielt kein gültiges JSON.");
  }
  return cleaned.slice(start, end + 1);
}

/**
 * Retries a Claude API call on transient failures (rate limits, overload,
 * network errors) with exponential backoff. Without this, a single blip
 * mid-generation discards every chapter already completed (and already paid
 * for) in that run.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  options: { retries?: number; label: string }
): Promise<T> {
  const retries = options.retries ?? 3;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status =
        error instanceof Anthropic.APIError ? error.status : undefined;
      const isRetryable =
        status === 429 || status === 529 || (typeof status === "number" && status >= 500) ||
        error instanceof Anthropic.APIConnectionError;

      if (!isRetryable || attempt === retries) break;

      const delayMs = Math.min(1000 * 2 ** attempt, 8000);
      console.warn(
        `[Claude] ${options.label} fehlgeschlagen (Versuch ${attempt + 1}/${retries + 1}), retry in ${delayMs}ms:`,
        error instanceof Error ? error.message : error
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}

const VALID_DIAGRAM_TYPES = ["flowchart", "sequence", "mindmap", "process"] as const;

/**
 * Normalizes and validates the outline Claude returned. Claude's JSON is
 * only ever type-asserted, never checked — a missing field here used to
 * surface as a crash deep in the DOCX generator or, worse, on the final
 * success screen after the user already paid for the whole run.
 */
function normalizeOutline(raw: unknown, fallbackTitle: string, fallbackSubtitle: string): BookOutline {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Claude hat keine gültige Buchstruktur zurückgegeben.");
  }
  const obj = raw as Record<string, unknown>;

  const chaptersRaw = Array.isArray(obj.chapters) ? obj.chapters : [];
  if (chaptersRaw.length === 0) {
    throw new Error("Claude hat eine Buchstruktur ohne Kapitel zurückgegeben.");
  }

  const chapters: ChapterOutline[] = chaptersRaw.map((c, i) => {
    const ch = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
    const diagramType = VALID_DIAGRAM_TYPES.includes(ch.diagramType as typeof VALID_DIAGRAM_TYPES[number])
      ? (ch.diagramType as ChapterOutline["diagramType"])
      : "flowchart";
    const keyPoints = Array.isArray(ch.keyPoints)
      ? ch.keyPoints.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
      : [];

    return {
      number: typeof ch.number === "number" ? ch.number : i + 1,
      title: typeof ch.title === "string" && ch.title.trim() ? ch.title.trim() : `Kapitel ${i + 1}`,
      summary: typeof ch.summary === "string" && ch.summary.trim() ? ch.summary.trim() : "",
      keyPoints: keyPoints.length > 0 ? keyPoints : ["Kernpunkt dieses Kapitels"],
      diagramType,
      needsInfographic: typeof ch.needsInfographic === "boolean" ? ch.needsInfographic : true,
    };
  });

  return {
    bookTitle: typeof obj.bookTitle === "string" && obj.bookTitle.trim() ? obj.bookTitle.trim() : fallbackTitle,
    subtitle: typeof obj.subtitle === "string" ? obj.subtitle.trim() : fallbackSubtitle,
    introduction: typeof obj.introduction === "string" ? obj.introduction.trim() : "",
    chapters,
    conclusion: typeof obj.conclusion === "string" ? obj.conclusion.trim() : "",
  };
}

export interface BookOutline {
  bookTitle: string;
  subtitle: string;
  introduction: string;
  chapters: ChapterOutline[];
  conclusion: string;
}

export interface ChapterOutline {
  number: number;
  title: string;
  summary: string;
  keyPoints: string[];
  diagramType: "flowchart" | "sequence" | "mindmap" | "process";
  needsInfographic: boolean;
}

export interface GeneratedChapter {
  outline: ChapterOutline;
  content: string;
  diagramPrompt: string;
  infographicKeyPoints: string[];
}

/**
 * Step 1: Analyze the transcript and generate a structured book outline.
 */
export async function generateBookOutline(params: {
  transcript: string;
  bookTitle: string;
  subtitle: string;
  audience: AudienceLevel;
  model: AIModel;
}): Promise<BookOutline> {
  const { transcript, bookTitle, subtitle, audience, model } = params;
  const tonePrompt = AUDIENCE_TONE_PROMPTS[audience];
  const chapterCount = CORPORATE_CONFIG.generation.chapterCount;

  const systemPrompt = `Du bist ein professioneller Buchautor und Inhaltsstrategist.
Deine Aufgabe ist es, aus einem unstrukturierten Transkript ein professionelles Buch-Inhaltsverzeichnis zu erstellen.
Antworte ausschließlich mit validem JSON. Kein Markdown, keine Erklärungen.`;

  const userPrompt = `Analysiere das folgende Transkript und erstelle ein strukturiertes Buch-Outline.

Buchtitel: "${bookTitle}"
Untertitel: "${subtitle}"
Zielgruppe & Ton: ${tonePrompt}

TRANSKRIPT:
---
${transcript.substring(0, 12000)}
---

Erstelle ein JSON-Objekt mit dieser exakten Struktur:
{
  "bookTitle": "${bookTitle}",
  "subtitle": "${subtitle}",
  "introduction": "2-3 Sätze Einleitungstext",
  "chapters": [
    {
      "number": 1,
      "title": "Kapiteltitel",
      "summary": "2-3 Sätze Zusammenfassung",
      "keyPoints": ["Kernpunkt 1", "Kernpunkt 2", "Kernpunkt 3", "Kernpunkt 4"],
      "diagramType": "flowchart",
      "needsInfographic": true
    }
  ],
  "conclusion": "2-3 Sätze Fazit-Text"
}

Erstelle genau ${chapterCount} Kapitel. diagramType muss eines von: flowchart, sequence, mindmap, process sein.`;

  const message = await withRetry(
    () =>
      getClient().messages.create({
        model,
        max_tokens: 8000,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      }),
    { label: "Buchstruktur erstellen" }
  );

  if (message.stop_reason === "max_tokens") {
    throw new Error(
      "Claudes Antwort beim Erstellen der Buchstruktur wurde abgeschnitten (max_tokens erreicht). Bitte mit weniger Kapiteln erneut versuchen."
    );
  }

  const rawContent = message.content[0];
  if (!rawContent || rawContent.type !== "text") {
    throw new Error("Unerwartete Antwort von Claude beim Erstellen der Buchstruktur.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(rawContent.text));
  } catch {
    throw new Error(
      "Claudes Antwort beim Erstellen der Buchstruktur war kein gültiges JSON. Bitte erneut versuchen."
    );
  }

  return normalizeOutline(parsed, bookTitle, subtitle);
}

/**
 * Step 2: Generate full chapter content with streaming support.
 * Returns an AsyncIterable of text chunks.
 */
export async function* streamChapterContent(params: {
  outline: ChapterOutline;
  bookTitle: string;
  transcript: string;
  audience: AudienceLevel;
  model: AIModel;
  chapterIndex: number;
  totalChapters: number;
}): AsyncGenerator<string> {
  const { outline, bookTitle, transcript, audience, model } = params;
  const tonePrompt = AUDIENCE_TONE_PROMPTS[audience];
  const targetWords = CORPORATE_CONFIG.generation.wordsPerChapter;

  const systemPrompt = `Du bist ein professioneller Buchautor.
Schreibe präzise, ansprechende Kapitelinhalte auf Basis von Transkripten.
${tonePrompt}
Schreibe fließenden, gut strukturierten Prosa-Text. Keine Markdown-Formatierung außer **fett** für Schlüsselbegriffe.`;

  const userPrompt = `Schreibe das vollständige Kapitel für das Buch "${bookTitle}".

Kapitel ${outline.number}: "${outline.title}"
Zusammenfassung: ${outline.summary}
Kernpunkte die behandelt werden müssen: ${outline.keyPoints.join(", ")}

Kontext aus dem Transkript:
---
${extractRelevantContext(transcript, outline.summary, 3000)}
---

Anforderungen:
- Genau ca. ${targetWords} Wörter
- Beginne direkt mit dem Kapitelinhalt (kein "Kapitel X:" als Überschrift)
- Strukturiere mit 3-4 Unterabschnitten (verwende ### für Unterüberschriften)
- Füge am Ende einen "Kernaussagen"-Block mit 3 prägnanten Bullet-Points ein (formatiert als • Punkt)
- Schreibe flüssig und professionell`;

  // Retries only cover connection/rate-limit failures before any text has
  // streamed. Once output has started, we commit to it rather than restart
  // and double-bill a chapter that was 90% done.
  const maxAttempts = 3;
  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    let yieldedAny = false;
    try {
      const stream = getClient().messages.stream({
        model,
        max_tokens: 2000,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      });

      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yieldedAny = true;
          yield event.delta.text;
        }
      }
      return;
    } catch (error) {
      const status = error instanceof Anthropic.APIError ? error.status : undefined;
      const isRetryable =
        !yieldedAny &&
        attempt < maxAttempts &&
        (status === 429 || status === 529 || (typeof status === "number" && status >= 500) ||
          error instanceof Anthropic.APIConnectionError);

      if (!isRetryable) throw error;

      const delayMs = Math.min(1000 * 2 ** attempt, 8000);
      console.warn(
        `[Claude] Kapitel-Streaming fehlgeschlagen (Versuch ${attempt + 1}/${maxAttempts + 1}), retry in ${delayMs}ms:`,
        error instanceof Error ? error.message : error
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * Extracts a relevant context window from the transcript for a given chapter.
 */
function extractRelevantContext(transcript: string, summary: string, maxChars: number): string {
  if (transcript.length <= maxChars) return transcript;

  // Simple keyword-based extraction: find the most relevant section
  const keywords = summary.split(/\s+/).filter((w) => w.length > 4);
  const paragraphs = transcript.split(/\n{2,}/);

  const scored = paragraphs.map((p) => ({
    text: p,
    score: keywords.filter((kw) => p.toLowerCase().includes(kw.toLowerCase())).length,
  }));

  scored.sort((a, b) => b.score - a.score);

  let result = "";
  for (const { text } of scored) {
    if (result.length + text.length > maxChars) break;
    result += text + "\n\n";
  }

  return result || transcript.substring(0, maxChars);
}

/**
 * Generates diagram prompt and infographic key points for a chapter.
 */
export async function generateChapterVisualMetadata(params: {
  chapterContent: string;
  outline: ChapterOutline;
  model: AIModel;
}): Promise<{ diagramPrompt: string; infographicKeyPoints: string[] }> {
  const { chapterContent, outline, model } = params;

  // Fallback values from the outline — used whenever the AI response is unusable,
  // so a bad metadata response never aborts the whole generation run.
  const fallback = {
    diagramPrompt: outline.summary,
    infographicKeyPoints: outline.keyPoints,
  };

  try {
    const message = await withRetry(
      () =>
        getClient().messages.create({
          model,
          max_tokens: 500,
          messages: [
            {
              role: "user",
              content: `Aus dem folgenden Kapitelinhalt, extrahiere:
1. Eine kurze Beschreibung für ein "${outline.diagramType}"-Diagramm (max. 1 Satz)
2. Genau 4-5 prägnante Kernaussagen für eine Infografik (jeweils max. 8 Wörter)

Antworte NUR als JSON: {"diagramPrompt": "...", "infographicKeyPoints": ["...", "...", "...", "..."]}

Kapitelinhalt:
${chapterContent.substring(0, 1500)}`,
            },
          ],
        }),
      { label: "Diagramm-Metadaten extrahieren", retries: 1 }
    );

    const first = message.content[0];
    if (!first || first.type !== "text") return fallback;

    const parsed = JSON.parse(extractJson(first.text));
    return {
      diagramPrompt: typeof parsed.diagramPrompt === "string" && parsed.diagramPrompt.trim()
        ? parsed.diagramPrompt.trim()
        : fallback.diagramPrompt,
      infographicKeyPoints:
        Array.isArray(parsed.infographicKeyPoints) &&
        parsed.infographicKeyPoints.every((p: unknown) => typeof p === "string") &&
        parsed.infographicKeyPoints.length > 0
          ? parsed.infographicKeyPoints
          : fallback.infographicKeyPoints,
    };
  } catch (error) {
    console.error("[Claude] Visual metadata generation failed, using outline fallback:", error);
    return fallback;
  }
}
