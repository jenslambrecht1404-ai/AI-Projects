/**
 * Napkin AI Adapter
 *
 * Napkin AI has no public API yet, so this renders a simple branded
 * box-and-arrow diagram directly via node-canvas. Step labels are derived
 * from the chapter-specific `description` Claude generated — NOT from a
 * generic template — so the diagram actually reflects the chapter.
 *
 * When Napkin AI releases a public API, replace `generateDiagram`'s body
 * with an HTTP call to the Napkin API — the rest of the app stays untouched.
 */

import { CORPORATE_CONFIG } from "@/lib/config";

export interface DiagramRequest {
  title: string;
  description: string;
  type: "flowchart" | "sequence" | "mindmap" | "process";
}

export interface DiagramResult {
  imageBuffer: Buffer;
  mimeType: "image/png";
  altText: string;
}

const TYPE_FALLBACK_STEPS: Record<DiagramRequest["type"], string[]> = {
  flowchart: ["Start", "Analyse", "Verarbeitung", "Ergebnis"],
  sequence: ["Anfrage", "Verarbeiten", "Antwort", "Abschluss"],
  mindmap: ["Konzept A", "Konzept B", "Konzept C", "Konzept D"],
  process: ["Start", "Entscheidung", "Aktion", "Ende"],
};

/**
 * Splits the chapter-specific diagram description into up to 4 short step
 * labels. Falls back to generic, type-appropriate labels only when the
 * description is empty or can't be split into distinct parts.
 */
function deriveSteps(req: DiagramRequest): string[] {
  const cleaned = req.description.replace(/\s+/g, " ").trim();
  if (cleaned.length > 0) {
    const parts = cleaned
      .split(/,|;|\.(?!\d)| und | dann | sowie | danach | anschließend /i)
      .map((p) => p.trim())
      .filter((p) => p.length > 1)
      .slice(0, 4);

    if (parts.length >= 2) return parts;
  }
  return TYPE_FALLBACK_STEPS[req.type];
}

export async function generateDiagram(req: DiagramRequest): Promise<DiagramResult> {
  // TODO: Replace with Napkin AI API call when available:
  // const response = await fetch("https://api.napkin.ai/v1/diagram", {
  //   method: "POST",
  //   headers: { Authorization: `Bearer ${process.env.NAPKIN_API_KEY}` },
  //   body: JSON.stringify({ prompt: req.description, style: "corporate" }),
  // });

  try {
    const steps = deriveSteps(req);
    const imageBuffer = await renderStepDiagram(req.title, steps);
    return {
      imageBuffer,
      mimeType: "image/png",
      altText: `Diagramm: ${req.title}`,
    };
  } catch (error) {
    console.error("[NapkinAdapter] Diagram render failed, skipping image:", error);
    // Empty buffer signals "no image" — the DOCX generator only embeds
    // buffers longer than 100 bytes, so the chapter renders without a diagram
    // instead of embedding non-PNG bytes that corrupt the document.
    return {
      imageBuffer: Buffer.alloc(0),
      mimeType: "image/png",
      altText: `Diagramm: ${req.title}`,
    };
  }
}

async function renderStepDiagram(title: string, steps: string[]): Promise<Buffer> {
  const { createCanvas } = await import("canvas");
  const width = 800;
  const height = 400;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");

  // Background
  ctx.fillStyle = CORPORATE_CONFIG.colors.white;
  ctx.fillRect(0, 0, width, height);

  // Header bar
  ctx.fillStyle = CORPORATE_CONFIG.colors.primary;
  ctx.fillRect(0, 0, width, 50);

  // Title text
  ctx.fillStyle = CORPORATE_CONFIG.colors.white;
  ctx.font = "bold 20px Arial";
  ctx.textAlign = "center";
  const truncTitle = title.length > 60 ? title.substring(0, 58) + "…" : title;
  ctx.fillText(truncTitle, width / 2, 33);

  drawStepChain(ctx, width, height, steps);

  // Footer
  ctx.fillStyle = CORPORATE_CONFIG.colors.secondary;
  ctx.fillRect(0, height - 8, width, 8);

  return canvas.toBuffer("image/png");
}

function drawStepChain(
  ctx: ReturnType<ReturnType<typeof import("canvas").createCanvas>["getContext"]>,
  width: number,
  height: number,
  steps: string[]
) {
  const colors = CORPORATE_CONFIG.colors;
  const count = steps.length;
  const gap = 24;
  const startX = 40;
  const boxWidth = Math.min(160, (width - startX * 2 - gap * (count - 1)) / count);
  const boxHeight = 60;
  const centerY = (height + 50) / 2;

  steps.forEach((step, i) => {
    const x = startX + i * (boxWidth + gap);
    const y = centerY - boxHeight / 2;

    // Box
    ctx.fillStyle = i === 0 ? colors.primary : i === count - 1 ? colors.secondary : colors.accent;
    roundedRect(ctx, x, y, boxWidth, boxHeight, 8);

    // Arrow to next box
    if (i < count - 1) {
      ctx.strokeStyle = colors.primary;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x + boxWidth, centerY);
      ctx.lineTo(x + boxWidth + gap, centerY);
      ctx.stroke();

      ctx.fillStyle = colors.primary;
      ctx.beginPath();
      ctx.moveTo(x + boxWidth + gap - 10, centerY - 6);
      ctx.lineTo(x + boxWidth + gap - 10, centerY + 6);
      ctx.lineTo(x + boxWidth + gap, centerY);
      ctx.fill();
    }

    // Label — wrapped onto up to 2 lines so longer phrases stay legible
    ctx.fillStyle = colors.white;
    ctx.font = "bold 12px Arial";
    ctx.textAlign = "center";
    const lines = wrapLabel(ctx, step, boxWidth - 16);
    const lineHeight = 14;
    const totalHeight = lines.length * lineHeight;
    lines.forEach((line, li) => {
      ctx.fillText(line, x + boxWidth / 2, centerY - totalHeight / 2 + lineHeight * (li + 1) - 3);
    });
  });
}

function wrapLabel(
  ctx: ReturnType<ReturnType<typeof import("canvas").createCanvas>["getContext"]>,
  text: string,
  maxWidth: number
): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
    if (lines.length === 2) break;
  }
  if (current && lines.length < 2) lines.push(current);

  // Truncate an overlong final line/word with an ellipsis rather than
  // letting it visually overflow the box (common with long German words).
  const last = lines[lines.length - 1];
  if (last && ctx.measureText(last).width > maxWidth) {
    let truncated = last;
    while (truncated.length > 1 && ctx.measureText(truncated + "…").width > maxWidth) {
      truncated = truncated.slice(0, -1);
    }
    lines[lines.length - 1] = truncated + "…";
  }

  return lines.length > 0 ? lines : [text.slice(0, 12)];
}

function roundedRect(
  ctx: ReturnType<ReturnType<typeof import("canvas").createCanvas>["getContext"]>,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
  ctx.fill();
}
