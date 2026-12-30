/**
 * /api/generate  — Main Generation Endpoint (Server-Sent Events)
 *
 * Flow:
 * 1. Receive transcript + metadata
 * 2. Generate book outline (Claude)
 * 3. Stream each chapter (Claude streaming)
 * 4. Generate diagrams (Napkin adapter → Mermaid.js)
 * 5. Generate infographics (Nano Banana adapter → Chart.js)
 * 6. Generate audio (ElevenLabs) — parallel to text generation
 * 7. Build & save .docx
 * 8. Save audio files
 * 9. Return download URLs via SSE event
 */

import { NextRequest } from "next/server";
import { writeFile, mkdir, readdir, rm, stat } from "fs/promises";
import { join } from "path";
import { v4 as uuidv4 } from "uuid";
import {
  generateBookOutline,
  streamChapterContent,
  generateChapterVisualMetadata,
  type BookOutline,
  type GeneratedChapter,
} from "@/lib/claude";
import { generateDiagram } from "@/lib/adapters/napkin-adapter";
import { generateInfographic } from "@/lib/adapters/nano-banana-adapter";
import { generateChapterAudio } from "@/lib/tts/elevenlabs";
import { generateDocx } from "@/lib/docx/generator";
import type { AIModel, AudienceLevel } from "@/lib/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Only meaningful on serverless platforms (Vercel). On a persistent `next
// start` process (Railway, self-hosted) this export has no effect — the
// request simply runs until it finishes.
export const maxDuration = 300;

const VALID_MODELS: AIModel[] = ["claude-opus-4-6", "claude-sonnet-4-6"];
const VALID_AUDIENCES: AudienceLevel[] = ["Einsteiger", "Fortgeschrittene", "Gemischt"];
const VALID_TRANSCRIPT_EXTENSIONS = [".txt", ".md", ".vtt", ".srt"];
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024; // 2MB — generous for a text transcript
const OUTPUT_RETENTION_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Deletes job output folders older than the retention window. Without
 * this, every generation leaves its .docx + .mp3 files on disk forever —
 * harmless for occasional manual use, but a guaranteed slow disk-fill when
 * the API is called repeatedly by external automation.
 */
async function cleanupOldOutputs(outputRoot: string): Promise<void> {
  try {
    const entries = await readdir(outputRoot, { withFileTypes: true });
    const now = Date.now();
    await Promise.all(
      entries
        .filter((e) => e.isDirectory())
        .map(async (e) => {
          const dirPath = join(/* turbopackIgnore: true */ outputRoot, e.name);
          try {
            const info = await stat(dirPath);
            if (now - info.mtimeMs > OUTPUT_RETENTION_MS) {
              await rm(dirPath, { recursive: true, force: true });
            }
          } catch {
            // ignore races (dir removed concurrently, etc.)
          }
        })
    );
  } catch {
    // output root doesn't exist yet — nothing to clean up
  }
}

// Helper: send an SSE event. Swallows enqueue errors so a client that
// disconnected mid-generation doesn't crash the server-side run.
function sseEvent(
  controller: ReadableStreamDefaultController,
  event: string,
  data: unknown
) {
  try {
    const encoder = new TextEncoder();
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    controller.enqueue(encoder.encode(payload));
  } catch {
    // stream already closed (client disconnected) — nothing to send to
  }
}

export async function POST(req: NextRequest) {
  if (!process.env.ANTHROPIC_API_KEY) {
    return new Response(
      JSON.stringify({
        error:
          "ANTHROPIC_API_KEY fehlt. Bitte in .env.local eintragen und den Server neu starten. Status prüfen unter /api/health",
      }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }

  const formData = await req.formData();

  const transcriptFile = formData.get("transcript") as File | null;
  const bookTitle = (formData.get("bookTitle") as string) || "Mein Buch";
  const subtitle = (formData.get("subtitle") as string) || "";

  // Both values can come from an external caller (not just the browser
  // dropdown), so validate rather than trust them — an unrecognized
  // audience used to resolve to `undefined` and get embedded verbatim as
  // the literal word "undefined" into every chapter prompt sent to Claude.
  const audienceRaw = formData.get("audience") as string | null;
  const audience: AudienceLevel = VALID_AUDIENCES.includes(audienceRaw as AudienceLevel)
    ? (audienceRaw as AudienceLevel)
    : "Gemischt";

  const modelRaw = formData.get("model") as string | null;
  const model: AIModel = VALID_MODELS.includes(modelRaw as AIModel)
    ? (modelRaw as AIModel)
    : "claude-sonnet-4-6";

  if (!transcriptFile) {
    return new Response(JSON.stringify({ error: "Kein Transkript hochgeladen" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (transcriptFile.size === 0) {
    return new Response(JSON.stringify({ error: "Die hochgeladene Datei ist leer." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (transcriptFile.size > MAX_TRANSCRIPT_BYTES) {
    return new Response(
      JSON.stringify({
        error: `Die Datei ist zu groß (max. ${MAX_TRANSCRIPT_BYTES / 1024 / 1024}MB). Bitte das Transkript kürzen oder aufteilen.`,
      }),
      { status: 413, headers: { "Content-Type": "application/json" } }
    );
  }

  const hasValidExtension = VALID_TRANSCRIPT_EXTENSIONS.some((ext) =>
    transcriptFile.name.toLowerCase().endsWith(ext)
  );
  if (!hasValidExtension) {
    return new Response(
      JSON.stringify({
        error: `Nicht unterstützter Dateityp. Erlaubt: ${VALID_TRANSCRIPT_EXTENSIONS.join(", ")}`,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const transcript = await transcriptFile.text();

  // A null byte strongly indicates binary content that slipped past the
  // extension check (e.g. a renamed .docx/.pdf) — decoding it as text would
  // just feed garbage to Claude and burn tokens on a request that can
  // never produce a sensible book.
  if (transcript.includes("\u0000")) {
    return new Response(
      JSON.stringify({ error: "Die Datei scheint keine reine Textdatei zu sein (Binärdaten erkannt)." }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  if (transcript.trim().length === 0) {
    return new Response(JSON.stringify({ error: "Das Transkript enthält keinen lesbaren Text." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // All OUTPUT_DIR-based paths below are runtime-only (never part of the
  // app's source tree), so every join() against them is annotated with
  // turbopackIgnore — otherwise Next's bundler conservatively traces and
  // bundles the entire project for each one (see the repeated instances
  // of this below and in api/download/route.ts).
  const outputRoot = join(/* turbopackIgnore: true */ process.cwd(), process.env.OUTPUT_DIR || "output");
  await cleanupOldOutputs(outputRoot);

  const stream = new ReadableStream({
    async start(controller) {
      const jobId = uuidv4();
      const outputDir = join(/* turbopackIgnore: true */ outputRoot, jobId);
      await mkdir(outputDir, { recursive: true });

      try {
        // ── Step 1: Generate outline ──────────────────────────────────────
        sseEvent(controller, "status", {
          step: "outline",
          message: "Analysiere Transkript und erstelle Buchstruktur…",
          progress: 5,
        });

        const outline: BookOutline = await generateBookOutline({
          transcript,
          bookTitle,
          subtitle,
          audience,
          model,
        });

        sseEvent(controller, "outline", {
          outline,
          message: `Buchstruktur erstellt: ${outline.chapters.length} Kapitel`,
          progress: 15,
        });

        // ── Step 2: Generate chapters (streaming) ─────────────────────────
        const generatedChapters: GeneratedChapter[] = [];
        const diagrams = new Map<number, Buffer>();
        const infographics = new Map<number, Buffer>();
        const audioFiles: Array<{ filename: string; path: string; duration: number }> = [];

        const totalChapters = outline.chapters.length;

        for (let i = 0; i < totalChapters; i++) {
          const chapterOutline = outline.chapters[i];
          const chapterProgress = 15 + Math.round(((i + 1) / totalChapters) * 55);

          sseEvent(controller, "status", {
            step: "chapter",
            chapterNumber: chapterOutline.number,
            message: `Schreibe Kapitel ${chapterOutline.number}: "${chapterOutline.title}"…`,
            progress: chapterProgress,
          });

          // Stream chapter content. Retries for transient failures already
          // happen inside streamChapterContent — if it still throws here,
          // the failure is persistent (e.g. sustained rate limiting). In
          // that case, skip this one chapter with a visible placeholder
          // instead of discarding every chapter already completed (and
          // already paid for) in this run.
          let fullContent = "";
          let chapterFailed = false;
          try {
            const chapterStream = streamChapterContent({
              outline: chapterOutline,
              bookTitle,
              transcript,
              audience,
              model,
              chapterIndex: i,
              totalChapters,
            });

            for await (const chunk of chapterStream) {
              fullContent += chunk;
              sseEvent(controller, "chapterChunk", {
                chapterNumber: chapterOutline.number,
                chapterTitle: chapterOutline.title,
                chunk,
              });
            }
          } catch (err) {
            console.error(`[Generate] Kapitel ${chapterOutline.number} endgültig fehlgeschlagen:`, err);
            chapterFailed = true;
            fullContent =
              "**Hinweis:** Dieses Kapitel konnte aufgrund eines technischen Fehlers nicht automatisch generiert werden. Bitte diesen Abschnitt manuell nachtragen oder die Generierung erneut starten.";
          }

          sseEvent(controller, chapterFailed ? "chapterFailed" : "chapterComplete", {
            chapterNumber: chapterOutline.number,
            chapterTitle: chapterOutline.title,
            wordCount: fullContent.split(/\s+/).filter(Boolean).length,
          });

          // Generate visual metadata (already falls back internally on failure)
          const visualMeta = await generateChapterVisualMetadata({
            chapterContent: fullContent,
            outline: chapterOutline,
            model,
          });

          // Skip diagram/infographic/audio for a chapter that failed to
          // generate — there's no real content to visualize or narrate,
          // and it would just burn more API calls on a placeholder.
          if (!chapterFailed) {
            // ── Diagram generation ───────────────────────────────────────
            sseEvent(controller, "status", {
              step: "diagram",
              chapterNumber: chapterOutline.number,
              message: `Generiere Diagramm für Kapitel ${chapterOutline.number}…`,
              progress: chapterProgress,
            });

            try {
              const diagramResult = await generateDiagram({
                title: chapterOutline.title,
                description: visualMeta.diagramPrompt,
                type: chapterOutline.diagramType,
              });
              diagrams.set(chapterOutline.number, diagramResult.imageBuffer);
            } catch (err) {
              console.error(`Diagram generation failed for chapter ${chapterOutline.number}:`, err);
            }

            // ── Infographic generation ───────────────────────────────────
            if (chapterOutline.needsInfographic) {
              try {
                const infographicResult = await generateInfographic({
                  title: chapterOutline.title,
                  keyPoints: visualMeta.infographicKeyPoints,
                  type: "highlights",
                  chapterNumber: chapterOutline.number,
                });
                infographics.set(chapterOutline.number, infographicResult.imageBuffer);
              } catch (err) {
                console.error(`Infographic generation failed for chapter ${chapterOutline.number}:`, err);
              }
            }

            // ── Audio generation ─────────────────────────────────────────
            sseEvent(controller, "status", {
              step: "audio",
              chapterNumber: chapterOutline.number,
              message: `Generiere Hörbuch-Audio für Kapitel ${chapterOutline.number}…`,
              progress: chapterProgress,
            });

            try {
              const audioResult = await generateChapterAudio({
                text: fullContent,
                chapterTitle: chapterOutline.title,
                chapterNumber: chapterOutline.number,
              });
              // turbopackIgnore: the output dir is runtime-dynamic (job ID +
              // optional OUTPUT_DIR env var) and will never resolve to a path
              // under the project source — without this hint Next's bundler
              // conservatively traces (and bundles) the entire project.
              const audioPath = join(/* turbopackIgnore: true */ outputDir, audioResult.filename);
              await writeFile(audioPath, audioResult.audioBuffer);
              audioFiles.push({
                filename: audioResult.filename,
                path: `/output/${jobId}/${audioResult.filename}`,
                duration: audioResult.durationEstimateSec,
              });
            } catch (err) {
              console.error(`Audio generation failed for chapter ${chapterOutline.number}:`, err);
            }
          }

          generatedChapters.push({
            outline: chapterOutline,
            content: fullContent,
            diagramPrompt: visualMeta.diagramPrompt,
            infographicKeyPoints: visualMeta.infographicKeyPoints,
          });
        }

        // ── Step 3: Build DOCX ────────────────────────────────────────────
        sseEvent(controller, "status", {
          step: "docx",
          message: "Erstelle Word-Dokument mit Corporate Design…",
          progress: 80,
        });

        const docxBuffer = await generateDocx({
          outline,
          chapters: generatedChapters,
          diagrams,
          infographics,
        });

        const safeTitle =
          bookTitle.replace(/[^a-zA-Z0-9üöäßÜÖÄ\s-]/g, "").trim().replace(/\s+/g, "-") ||
          "Workbook";
        const docxFilename = `${safeTitle}.docx`;
        const docxPath = join(/* turbopackIgnore: true */ outputDir, docxFilename);
        await writeFile(docxPath, docxBuffer);

        // ── Step 4: Done ──────────────────────────────────────────────────
        sseEvent(controller, "status", {
          step: "done",
          message: "Fertig! Alle Dateien wurden erfolgreich generiert.",
          progress: 100,
        });

        sseEvent(controller, "complete", {
          jobId,
          docx: {
            filename: docxFilename,
            downloadUrl: `/api/download?jobId=${jobId}&file=${encodeURIComponent(docxFilename)}`,
          },
          audio: audioFiles.map((a) => ({
            ...a,
            downloadUrl: `/api/download?jobId=${jobId}&file=${encodeURIComponent(a.filename)}`,
          })),
          outline,
          totalChapters,
        });
      } catch (error) {
        console.error("[Generate] Fatal error:", error);
        sseEvent(controller, "error", {
          message: error instanceof Error ? error.message : "Unbekannter Fehler",
        });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
