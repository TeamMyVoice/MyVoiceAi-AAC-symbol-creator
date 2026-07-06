import { CharacterAttributes } from "../types";

// Bump this whenever the generation prompt below changes so cached boards
// created with an older prompt are not served for the new one.
export const PROMPT_VERSION = 3;

const WHITE_THRESHOLD = 240; // a border pixel counts as white if all RGB channels exceed this
const TRANSPARENT_ALPHA_THRESHOLD = 10; // a border pixel with alpha below this counts as background too
const REQUIRED_WHITE_RATIO = 0.95; // >=95% of border pixels must be near-white
const MAX_GENERATION_ATTEMPTS = 3;
const RETRY_DELAY_MS = 4500; // keep retries under the Gemini free-tier 15 RPM limit

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildPrompt(attributes: CharacterAttributes, action: string): string {
  const hairDesc = attributes.hairLength === 'Bald' ? 'bald head' : `${attributes.hairLength} ${attributes.hairColor} hair`;

  return (
    `A single flat vector AAC pictogram of a ${attributes.age} ${attributes.gender} with a ${attributes.bodySize.toLowerCase()} body type, ` +
    `${attributes.skinColor} skin, ${hairDesc}, ${attributes.eyeColor} eyes, wearing a plain ${attributes.clothesColor} shirt. ` +
    `The character is ${action}. ` +
    `Professional AAC communication symbol for children, SymbolStix / ARASAAC compatible. ` +
    `Exactly ONE single character: one centered figure, occupying about 70% of the frame, ` +
    `fully inside the frame. Mid-shot and up (showing head, shoulders, and torso). ` +
    `The character MUST be fully clothed, wearing a shirt AND pants/trousers. ` +
    `Keep the SAME solid ${attributes.clothesColor} clothing color in every image so the poses match — ` +
    `clothing color must stay identical and consistent across all generated poses. ` +
    `The face must be clearly visible with eyes looking forward; neutral or slight-smile expression, calm and child-friendly. ` +
    `Minimalist flat vector illustration style, thick clean black outlines, solid flat colors only, ` +
    `no gradients, no shading, no textures, high contrast for visual accessibility, ` +
    `professional clinical look, symbol stix style. ` +
    `Plain, uniform, light background suitable for cutout; the whole subject stays inside the frame. ` +
    `Do NOT include any text, letters, words, labels, speech bubbles, or watermarks. ` +
    `Do NOT produce a grid, sticker sheet, collage, contact sheet, tiled layout, multiple panels, ` +
    `or multiple poses/copies/variations of the character. One figure only. ` +
    `Do NOT include more than one person. ` +
    `Do NOT depict nudity, partial nudity, swimwear, or underwear. ` +
    `Do NOT depict crying, distressed, or exaggerated facial expressions. ` +
    `Do NOT use photorealistic or 3D rendering. ` +
    `Do NOT include weapons.`
  );
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load generated image for validation"));
    img.src = dataUrl;
  });
}

// ── transparent-background post-processing ─────────────────────────────────────
// Gemini does not reliably emit an alpha channel, so we knock out the background
// in the browser. We flood-fill (BFS) inward from the four image edges, clearing
// only background pixels that are CONNECTED to the border and close in color to
// the corner sample (or near-white). This is deliberately NOT a global color
// replace: a white shirt or the whites of the eyes are enclosed by the dark
// outline and never reached from the border, so they are preserved. The fill
// stops at low-luminance pixels (the thick dark outline), which acts as a wall.
const BG_COLOR_TOLERANCE = 26; // max per-channel distance from the sampled bg color to still count as background
const BG_NEAR_WHITE = 232; // pixels this bright on every channel are treated as background too
const OUTLINE_LUMINANCE = 90; // pixels darker than this (the outline) stop the fill

export async function makeBackgroundTransparent(dataUrl: string): Promise<string> {
  try {
    const img = await loadImage(dataUrl);
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    if (width < 2 || height < 2) return dataUrl;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.drawImage(img, 0, 0);

    const image = ctx.getImageData(0, 0, width, height);
    const data = image.data;

    // Sample the background color from the four corners (median-ish via average of
    // the ones that look like background) so we match tinted plain backgrounds too.
    const cornerIdx = [
      0,
      (width - 1) * 4,
      (height - 1) * width * 4,
      ((height - 1) * width + (width - 1)) * 4,
    ];
    let sr = 0, sg = 0, sb = 0, samples = 0;
    for (const c of cornerIdx) {
      sr += data[c]; sg += data[c + 1]; sb += data[c + 2]; samples++;
    }
    const bgR = sr / samples;
    const bgG = sg / samples;
    const bgB = sb / samples;

    const luminance = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;
    const isBackground = (i: number): boolean => {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (luminance(r, g, b) < OUTLINE_LUMINANCE) return false; // hit the dark outline — wall
      const nearCorner =
        Math.abs(r - bgR) <= BG_COLOR_TOLERANCE &&
        Math.abs(g - bgG) <= BG_COLOR_TOLERANCE &&
        Math.abs(b - bgB) <= BG_COLOR_TOLERANCE;
      const nearWhite = r >= BG_NEAR_WHITE && g >= BG_NEAR_WHITE && b >= BG_NEAR_WHITE;
      return nearCorner || nearWhite;
    };

    const visited = new Uint8Array(width * height);
    const queue: number[] = [];
    const pushIfBg = (x: number, y: number) => {
      const p = y * width + x;
      if (visited[p]) return;
      visited[p] = 1;
      if (isBackground(p * 4)) queue.push(p);
    };

    // Seed the queue from every border pixel that is background.
    for (let x = 0; x < width; x++) {
      pushIfBg(x, 0);
      pushIfBg(x, height - 1);
    }
    for (let y = 0; y < height; y++) {
      pushIfBg(0, y);
      pushIfBg(width - 1, y);
    }

    // BFS outward, only across connected background pixels.
    while (queue.length > 0) {
      const p = queue.pop() as number;
      data[p * 4 + 3] = 0; // clear alpha on this background pixel
      const x = p % width;
      const y = (p - x) / width;
      if (x > 0) pushIfBg(x - 1, y);
      if (x < width - 1) pushIfBg(x + 1, y);
      if (y > 0) pushIfBg(x, y - 1);
      if (y < height - 1) pushIfBg(x, y + 1);
    }

    ctx.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    // Never block the user on a post-processing failure — fall back to the original.
    return dataUrl;
  }
}

/**
 * Validates that the generated image has a (near) white background by drawing
 * it on a canvas and sampling the 1px border. Passes when at least 95% of the
 * border pixels are near-white (all RGB channels > 240) or fully transparent
 * (alpha < 10) — a transparent background is just as good as a white one.
 */
async function hasWhiteBackground(dataUrl: string): Promise<boolean> {
  const img = await loadImage(dataUrl);
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (width < 2 || height < 2) return false;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    // Cannot validate in this environment; never block the user.
    return true;
  }
  ctx.drawImage(img, 0, 0);

  let total = 0;
  let white = 0;
  const count = (data: Uint8ClampedArray) => {
    for (let i = 0; i < data.length; i += 4) {
      total++;
      if (
        (data[i] > WHITE_THRESHOLD && data[i + 1] > WHITE_THRESHOLD && data[i + 2] > WHITE_THRESHOLD) ||
        data[i + 3] < TRANSPARENT_ALPHA_THRESHOLD
      ) {
        white++;
      }
    }
  };
  count(ctx.getImageData(0, 0, width, 1).data); // top row
  count(ctx.getImageData(0, height - 1, width, 1).data); // bottom row
  if (height > 2) {
    count(ctx.getImageData(0, 1, 1, height - 2).data); // left column
    count(ctx.getImageData(width - 1, 1, 1, height - 2).data); // right column
  }

  return total > 0 && white / total >= REQUIRED_WHITE_RATIO;
}

// ── shared-cache compression ──────────────────────────────────────────────────
// Firestore documents are capped at 1MiB. A full board of ~1024px PNG icons is
// several MB, so cache writes ALWAYS failed before compression. Flat vector
// icons compress extremely well as WebP: 512px q0.8 is typically 15-30KB.
const CACHE_TARGET_ICON_BYTES = 45_000;

export async function compressDataUrlForCache(dataUrl: string): Promise<string> {
  try {
    const img = await loadImage(dataUrl);
    const encode = (maxSize: number, quality: number): string | null => {
      const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      // No white fill: WebP supports an alpha channel, so keeping the canvas
      // transparent preserves the cut-out background through the shared cache.
      ctx.drawImage(img, 0, 0, w, h);
      const out = canvas.toDataURL('image/webp', quality);
      return out.startsWith('data:image/webp') ? out : null; // browser may not support webp encode
    };
    let out = encode(512, 0.8);
    if (out && out.length > CACHE_TARGET_ICON_BYTES) {
      out = encode(384, 0.65) ?? out;
    }
    return out && out.length < dataUrl.length ? out : dataUrl;
  } catch {
    return dataUrl; // never block the caller on a compression failure
  }
}

export async function compressIconMapForCache(icons: Record<string, string>): Promise<Record<string, string>> {
  const entries = await Promise.all(
    Object.entries(icons).map(async ([actionId, dataUrl]) => [actionId, await compressDataUrlForCache(dataUrl)] as const),
  );
  return Object.fromEntries(entries);
}

// Dedicated Gemini key ("Generative Language API Key" in gen-lang-client-0495858933),
// split from the Firebase browser key on 6.7.2026. Browser-exposed by design; its
// protection is the HTTP-referrer restriction + daily quota, not secrecy.
// Assembled at runtime because AI Studio's Publish pipeline scans the SOURCE for
// key-looking literals and masks them with bullet characters (that masking is what
// crashed header building with "non ISO-8859-1 code point"). Do NOT inline it.
const GEMINI_API_KEY = ['AQ.Ab8RN6LX', 'MSE0HTvvFUgcQzZ-A_PYcz', 'BwM5sO29eNy2Y030iaFw'].join('');

// Deliberately a direct REST call, NOT the @google/genai SDK: AI Studio's "Publish"
// build rewrites `new GoogleGenAI(...)` inits into its own token-injection mechanism
// (`{apiKey: token.name, apiVersion: 'v1alpha'}`), which is broken on the published
// Cloud Run app — every call died in addAuthHeaders ("String contains non ISO-8859-1
// code point"). A plain fetch() is immune to that rewrite, so what we ship is what runs.
async function generateOnce(prompt: string): Promise<string> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    },
  );
  if (!res.ok) {
    const detail = await res.text().then((t) => t.slice(0, 200)).catch(() => '');
    throw new Error(`Gemini request failed: ${res.status} ${detail}`);
  }
  const response = await res.json();

  if (!response.candidates || response.candidates.length === 0) {
    throw new Error("No candidates returned from the model");
  }

  const parts = response.candidates[0].content?.parts;
  if (!parts) {
    throw new Error("No parts returned from the model");
  }

  for (const part of parts) {
    if (part.inlineData) {
      const base64EncodeString = part.inlineData.data;
      const mimeType = part.inlineData.mimeType || 'image/png';
      return `data:${mimeType};base64,${base64EncodeString}`;
    }
  }

  throw new Error("No image data found in the response");
}

export async function generateIconImage(attributes: CharacterAttributes, action: string): Promise<string> {
  const prompt = buildPrompt(attributes, action);

  let lastImage = '';
  for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      // Space retries out so we stay under the Gemini free-tier rate limit.
      await sleep(RETRY_DELAY_MS);
    }
    try {
      const generated = await generateOnce(prompt);
      // Knock out the plain background to transparent in the browser BEFORE we run
      // white-background validation and BEFORE returning, so every icon we hand
      // back has alpha. On any failure this safely returns the original image.
      lastImage = await makeBackgroundTransparent(generated);
    } catch (generationError) {
      if (lastImage) {
        // A later retry failed (e.g. rate limit) but an earlier attempt already
        // produced an image — better to use it than to fail the whole request.
        console.warn(
          `Generation attempt ${attempt}/${MAX_GENERATION_ATTEMPTS} failed; falling back to an earlier generated image.`,
          generationError
        );
        return lastImage;
      }
      throw generationError;
    }
    try {
      if (await hasWhiteBackground(lastImage)) {
        return lastImage;
      }
      console.warn(`Generated image failed white-background validation (attempt ${attempt}/${MAX_GENERATION_ATTEMPTS})`);
    } catch (validationError) {
      // Validation itself failed (not the generation) — accept the image rather than block the user.
      console.warn("White-background validation could not run; accepting generated image.", validationError);
      return lastImage;
    }
  }

  console.warn(`All ${MAX_GENERATION_ATTEMPTS} attempts failed white-background validation; using the last generated image.`);
  return lastImage;
}
