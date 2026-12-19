# PPTX Board — technical spec (source of truth for implementers)

Minimal real-time whiteboard over PPTX slides for 1 teacher + 1 student. No accounts.
Runs as Docker container on the teacher's Windows PC (Docker Desktop); student reaches it
through a Cloudflare quick tunnel. UI language: **Ukrainian**. Keep everything light:
server deps = `ws` only; client = plain HTML/CSS/JS, no frameworks, no build step, no CDN.

## Files

```
server.js            HTTP + WebSocket server (Node 22, CommonJS, only dep: ws)
lib/convert.js       PPTX -> PNG slides (LibreOffice + pdftoppm)
lib/store.js         session persistence + expiry
public/index.html    landing: upload PPTX -> create session
public/board.html    the board page (served for GET /s/:id)
public/board.js      board client logic
public/pdf.js        tiny PDF writer (JPEG pages), exposes window.makePdf
public/style.css     shared styles
Dockerfile, docker-compose.yml, README.md (Ukrainian)
```

## Config (env)
- `PORT` default 8080
- `DATA_DIR` default `./data`
- `TUNNEL_METRICS_URL` default empty; in compose `http://tunnel:2000/quicktunnel`
- `SESSION_TTL_HOURS` default 24

## Data model

Session id: 16 random bytes base64url (22 chars). Teacher key: 16 random bytes base64url.
Deck id: 8 random bytes hex.

`DATA_DIR/sessions/<id>/session.json`:
```json
{
  "id": "...", "teacherKey": "...",
  "createdAt": 1734600000000, "expiresAt": 1734686400000,
  "decks": [{"id":"a1b2c3d4e5f60718","name":"lesson1.pptx","slideCount":12,"width":1600,"height":900}],
  "currentDeck": "a1b2c3d4e5f60718", "currentSlide": 0,
  "strokes": { "<deckId>:<slideIndex>": [Stroke, ...] }
}
```
Slides: `DATA_DIR/sessions/<id>/<deckId>/<n>.png`, n = 0-based. Original pptx is deleted after conversion.

### Stroke
```json
{"id":"rand-string","author":"teacher"|"student","tool":"pen"|"eraser"|"line"|"arrow"|"rect"|"ellipse"|"triangle"|"rtriangle",
 "color":"#e53935","width":0.004,"points":[[x,y],...]}
```
- Coordinates normalized to slide: x in [0,1] of width, y in [0,1] of height.
- `width` = line width as fraction of slide **width**.
- pen/eraser: polyline points. Shapes: exactly 2 points [start, end] (bounding box / segment). Shift constraint is applied
  client-side before sending, so stored points are final geometry.
- `author` is set by the SERVER from the socket's role (never trust client).

### Rendering rule (client, and PDF export)
Each author has its own transparent layer. For a slide, for each author layer draw that author's strokes in order;
`eraser` strokes are drawn with `globalCompositeOperation='destination-out'` so they erase only that author's layer.
Compose: slide image, then teacher layer, then student layer. => the eraser only erases your own notes.

Shapes (in normalized box from p0 to p1, scaled to pixels):
- line: segment p0->p1. arrow: segment + filled head at p1 (head length ~ max(4*lineWidthPx, 12px)).
- rect: rectangle with corners p0,p1. ellipse: inscribed in box.
- triangle: isosceles — apex at (midX, top), base corners at bottom-left/bottom-right of box
  (top/bottom chosen so that if p1.y < p0.y the triangle points down... keep simple: apex at p0.y side's middle, base at p1.y).
- rtriangle: right triangle with vertices p0, (p0.x, p1.y), p1.
All shapes are outlines (no fill), round line caps/joins.

Shift (while dragging a shape), computed in PIXEL space then normalized:
- rect -> square, ellipse -> circle, triangle -> equilateral (height = side*sqrt(3)/2), rtriangle -> isosceles right (equal legs)
- line/arrow -> angle snapped to multiples of 45°.

## HTTP API
- `GET /` -> public/index.html. `GET /static/*` -> files in public/ (correct content types, no directory traversal).
- `POST /api/sessions` body = raw pptx bytes (`Content-Type: application/octet-stream`), header `X-Filename` (URI-encoded).
  Limit 50 MB (413 otherwise). Rate limit: 20 creations/hour per IP (IP from `CF-Connecting-IP` header, else socket).
  Converts synchronously (await), then responds `200 {"id","teacherKey"}`. Errors -> `4xx/5xx {"error":"<Ukrainian message>"}`.
- `POST /api/sessions/:id/decks?key=<teacherKey>` same body -> converts, appends deck, sets currentDeck=new, currentSlide=0,
  broadcasts `deck` message to all sockets of the session, responds `{"deckId"}`. 403 if key wrong.
- `GET /s/:id` -> public/board.html if session exists & not expired, else a small Ukrainian "Сесія завершилась або не існує" page (410/404).
- `GET /slides/:id/:deckId/:n.png` -> image (Cache-Control: private, max-age=86400). 404 if session gone.
- `GET /api/public-url` -> `{"url": "https://xxx.trycloudflare.com" | null}`. Fetch `TUNNEL_METRICS_URL` (JSON `{"hostname":"xxx.trycloudflare.com"}`),
  timeout 2s, cache 30s. null if not configured/unavailable.
- Links: teacher = `<origin>/s/<id>#k=<teacherKey>`, student = `<publicOrigin or origin>/s/<id>`. The key lives in the URL hash so it never hits server logs.

## Conversion (lib/convert.js)
`convert(pptxPath, outDir) -> {slideCount,width,height}`:
1. `soffice --headless -env:UserInstallation=file:///tmp/lo-<rand> --convert-to pdf --outdir <tmp> <pptx>` (timeout 120s), remove profile dir after.
2. `pdftoppm -png -r 0 -scale-to-x 1600 -scale-to-y -1 <pdf> <outDir>/p` then rename outputs to `0.png..N-1.png` (pdftoppm zero-pads names; sort numerically).
3. Read width/height from first PNG IHDR. Reject > 200 slides.
Run conversions one at a time (simple promise queue). Use `child_process.execFile` (no shell).

## Store / expiry (lib/store.js)
In-memory map of sessions, loaded from disk on startup (skip & delete expired / corrupt).
`save(session)` debounced 1s per session (write to tmp file then rename).
Every 10 min and at startup: delete expired sessions (memory + `rm -rf` dir) and close their sockets with `{t:"expired"}`.
Any access to an expired session behaves as not found.

## WebSocket (path `/ws`)
Client connects to `/ws?s=<sessionId>&k=<teacherKey-or-empty>`. Role = teacher if k matches, else student.
Unknown/expired session -> send `{t:"expired"}` and close.
All messages JSON. Ignore malformed messages. Max message size 256 KB. Server relays to OTHER sockets of the session
unless noted. Each socket also gets `clientId` (random) — only for logging.

Server -> client on connect:
`{t:"init", role, session:{id, expiresAt, decks, currentDeck, currentSlide}, strokes:{...all keys...}}`
plus everybody gets `{t:"presence", teacher:<count>, student:<count>}` on any connect/disconnect.

Client -> server (server validates: deck exists, 0<=slide<slideCount, tool in list, points array of [num,num] with values clamped to [-0.5,1.5], color /^#[0-9a-f]{6}$/i, 0<width<=0.1, max 5000 points/stroke):
- `{t:"begin", deck, slide, stroke:{id,tool,color,width,points}}` -> server stores stroke (author set) and relays `{t:"begin", deck, slide, stroke}`.
- `{t:"append", deck, slide, id, points:[[x,y],...]}` (pen/eraser) -> append to stored stroke (only if same author), relay.
- `{t:"replace", deck, slide, id, points:[p0,p1]}` (shapes, live preview) -> replace points, relay.
- `{t:"end", deck, slide, id}` -> relay (marks complete; triggers save).
- `{t:"undo", deck, slide}` -> server removes the last stroke on that slide whose author == sender role; broadcast to ALL `{t:"remove", deck, slide, id}`.
- `{t:"clear", deck, slide}` -> remove all strokes of sender's role on that slide; broadcast to ALL `{t:"clear", deck, slide, author}`.
- `{t:"goto", deck, slide}` TEACHER ONLY -> set current; broadcast to ALL `{t:"nav", deck, slide}`.
Server -> client additionally: `{t:"deck", deck:{...}, decks:[...], currentDeck, currentSlide}` (new presentation uploaded).

## Client behaviour (board)
Layout: top bar (tools), center = slide stage (image + one canvas overlay sized to the displayed slide, letterboxed, keeps aspect,
re-render on resize, devicePixelRatio aware), bottom bar (navigation).

Toolbar: pen, eraser, line, arrow, rect, ellipse, triangle, rtriangle (icons as inline SVG or unicode), 8 color swatches
(black #000000, red #e53935, blue #1e88e5, green #43a047, orange #fb8c00, purple #8e24aa, yellow #fdd835, white #ffffff) + `<input type=color>`,
3 widths (thin 0.002, medium 0.004, thick 0.008; eraser uses 4x), Undo (Ctrl+Z), "Очистити мої нотатки" (current slide), "Експорт PDF".
Keyboard: arrows/PageUp/PageDown navigate; P,E,L,A,R,O,T keys pick tools (optional nice-to-have).

Drawing: Pointer Events (mouse, touch, pen), `touch-action:none` on canvas. Pen strokes: send `begin` immediately, batch `append`
every ~30ms (requestAnimationFrame) with new points. Shapes: `begin` with [p0,p0], then `replace` throttled ~30ms, `end` on pointerup.
Shift state read from the pointer event's `shiftKey`.
Render incoming strokes incrementally; full redraw of a slide = clear layers & replay strokes. Store strokes locally by key like server.

Teacher: prev/next + "Слайд N / M", arrow keys; each change sends `goto`. Shows "Посилання для учня" box with copy button:
fetch `/api/public-url`; if url present use it as origin, else `location.origin` plus a hint "Тунель не знайдено — учень не зможе підключитися ззовні".
Teacher also has "Завантажити іншу презентацію" (file input -> POST decks?key=...; show spinner "Конвертація…").
Shows student presence dot ("Учень онлайн"/"Учень не підключений").

Student: `follow` = true by default. On `nav`: if follow -> show that slide. Always remember teacherDeck/teacherSlide.
Toggle button "Слідувати за вчителем" (on/off). When off, prev/next work locally within the current deck, and an indicator
"Вчитель на слайді N" + button "До вчителя" (re-enables follow & jumps). If student uses prev/next while following -> automatically switch follow off.
On `deck` message: everyone (teacher & student) switches to the new deck slide 0 and student follow is forced back on.

Connection: auto-reconnect with backoff (1s..5s); on reconnect, `init` fully replaces local state. Show small "Перепідключення…" badge.
On `expired`: replace page with "Сесія завершилась".

PDF export (both roles): for every deck (in order) and every slide: draw slide image + composed layers on an offscreen canvas at
slide's native size (1600 wide), `toDataURL('image/jpeg', 0.85)`, add a page sized to the image aspect (width 842pt landscape-ish:
page width = 842pt, height = 842*h/w). Use `window.makePdf(pages:[{jpegBytes:Uint8Array,width,height,pageW,pageH}]) -> Blob`.
Download as `notes-<date>.pdf`. Show progress "Експорт… N/M".

## public/pdf.js
Minimal PDF 1.4 writer: one XObject /Image /DCTDecode per page, content stream `q W 0 0 H 0 0 cm /Im0 Do Q`,
correct xref byte offsets. Pure JS, no deps.

## Landing (index.html)
Title "Дошка для уроку", short text, file input accept=".pptx", button "Створити сесію", spinner "Конвертуємо слайди… це може зайняти до хвилини",
on success redirect to `/s/<id>#k=<teacherKey>`. Show error message from server.

## Docker
- Dockerfile: `node:22-bookworm-slim`; apt install `libreoffice-impress poppler-utils fonts-dejavu fonts-liberation fonts-crosextra-carlito fonts-crosextra-caladea fonts-noto-core`
  with `--no-install-recommends`, clean apt lists. `npm ci --omit=dev`. Run as non-root `node` user. `ENV DATA_DIR=/data`. EXPOSE 8080.
- docker-compose.yml: service `app` (build ., ports `"8080:8080"`, volume `./data:/data`, env TUNNEL_METRICS_URL, restart unless-stopped);
  service `tunnel` (image `cloudflare/cloudflared:latest`, command `tunnel --no-autoupdate --metrics 0.0.0.0:2000 --url http://app:8080`, depends_on app, restart unless-stopped).

## Changes after v1 (current behaviour; where this differs from the text above, this section wins)

- **Authors:** a stroke's `author` is `"teacher"` or `"s-<10 hex>"`, one per student. The id is derived on the server from a random per-browser id sent as `c=` in the WebSocket URL, so reloads keep a student's notes and the raw id is never shared. Legacy `"student"` strokes are still rendered.
- **Eraser:** a student's eraser only cuts their own layer. The teacher's eraser cuts every layer (the client replays teacher eraser strokes into all layers at their place in the stroke order). `undo` and `clear` act on the sender's own strokes only.
- **`init`** also carries `author` and `colorIdx` (join order of the student, used to pick a default colour from an 8-colour palette; the teacher defaults to red).
- **Session list / deletion:** `POST /api/my-sessions` with `[{id,k}]` returns the still-valid sessions for those keys. `DELETE /api/sessions/:id?key=<teacherKey>` removes the session and its files and sends `{t:"expired"}` to connected sockets.
- **Conversion output** is copied (not renamed) into the data directory because `/tmp` and the data volume are different filesystems in Docker.
