# Workbook & Buch Generator

Verwandelt unstrukturierte Transkripte automatisiert in professionell
formatierte Word-Dokumente (.docx) — inklusive Diagrammen, Infografiken und
kapitelweise generiertem Hörbuch-Audio, alles im konfigurierbaren Corporate
Design.

## Funktionsweise

1. Transkript hochladen (`.txt`, `.md`, `.vtt`, `.srt`, max. 2MB)
2. Claude analysiert das Transkript und erstellt eine Buchstruktur (Kapitel,
   Kernpunkte, Diagrammtyp pro Kapitel)
3. Jedes Kapitel wird gestreamt als Fließtext geschrieben
4. Parallel dazu: ein Diagramm und optional eine Infografik pro Kapitel
   (gerendert direkt via `node-canvas`, siehe unten) sowie ein Hörbuch-MP3
   via ElevenLabs
5. Alles wird zu einem `.docx` mit klickbarem Inhaltsverzeichnis,
   Kapitel-Bookmarks und fester Fußzeile zusammengebaut

Der Fortschritt wird live per Server-Sent Events an die UI gestreamt.

## Setup

```bash
cp .env.example .env.local
# .env.local ausfüllen — mindestens ANTHROPIC_API_KEY ist Pflicht
npm install
npm run dev
```

Dann `http://localhost:3000` öffnen.

### Umgebungsvariablen

| Variable | Pflicht | Zweck |
|---|---|---|
| `ANTHROPIC_API_KEY` | Ja | Textgenerierung (Claude) |
| `ELEVENLABS_API_KEY` | Nein | Hörbuch-Audio. Ohne Key: stiller Platzhalter |
| `ELEVENLABS_VOICE_ID` | Nein | Geklonte Stimme. Ohne Angabe: Standardstimme |
| `ELEVENLABS_MODEL_ID` | Nein | TTS-Modell, Default: `eleven_multilingual_v2` |
| `NAPKIN_API_KEY` | Nein | Noch ohne Wirkung — siehe unten |
| `NANO_BANANA_API_KEY` | Nein | Noch ohne Wirkung — siehe unten |
| `OUTPUT_DIR` | Nein | Ablageort generierter Dateien, Default `output` |

Siehe `/api/health` für einen schnellen Status-Check, welche Keys erkannt
wurden.

### Diagramme & Infografiken: aktueller Stand

Napkin AI und Google Nano Banana 2 haben (Stand jetzt) keine öffentliche
API. Diagramme und Infografiken werden deshalb direkt serverseitig über
`node-canvas` gerendert — Diagramm-Inhalte werden aus der von Claude
generierten Kapitel-Beschreibung abgeleitet, nicht aus festen Vorlagen.
Sobald eine echte API verfügbar ist, ersetzt ein HTTP-Call in
`src/lib/adapters/napkin-adapter.ts` bzw. `nano-banana-adapter.ts` die
Canvas-Logik — der Rest der App bleibt unverändert.

## Corporate Design anpassen

Alles Branding-Relevante liegt zentral in `src/lib/config.ts`:
Farben, Schriftarten, Firmenname/Website (für Deckblatt & Fußzeile),
Seitenränder im `.docx`.

## Deployment

Vorbereitet für **Railway** (`railway.json`, `nixpacks.toml` — Letzteres
installiert die Systembibliotheken, die `canvas` zum Bauen braucht).
Railway läuft als dauerhafter `next start`-Prozess ohne Timeout-Limit, was
für mehrminütige Generierungsläufe wichtig ist.

```bash
# Health-Check nach Deployment:
curl https://<deine-domain>/api/health
```

## Technik

Next.js 16 (App Router) · TypeScript · Tailwind CSS · `docx` (Word-Export)
· `node-canvas` (Diagramme/Infografiken) · Anthropic SDK · ElevenLabs API

Keine Authentifizierung eingebaut — als internes Tool für eine Person
gedacht. Bei Anbindung an externe Systeme (Automatisierungen, andere
Services) sollte vor dem Deployment ein Zugriffsschutz ergänzt werden.
