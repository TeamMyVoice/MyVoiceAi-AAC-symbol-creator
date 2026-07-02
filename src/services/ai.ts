import { GoogleGenAI } from "@google/genai";
import { CharacterAttributes } from "../types";

// Bump this whenever the generation prompt below changes so cached boards
// created with an older prompt are not served for the new one.
export const PROMPT_VERSION = 2;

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
    `Professional AAC communication symbol for children. ` +
    `Exactly ONE single character: one centered figure. Mid-shot and up (showing head, shoulders, and torso). ` +
    `The character MUST be fully clothed, wearing a shirt AND pants/trousers. ` +
    `Neutral or gently positive facial expression, calm and child-friendly. ` +
    `Minimalistic flat vector illustration style, thick clean outlines, simple solid colors, ` +
    `no shading or gradients, high contrast, professional clinical look, symbol stix style. ` +
    `Pure white background, isolated. ` +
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

async function generateOnce(ai: GoogleGenAI, prompt: string): Promise<string> {
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash-image',
    contents: {
      parts: [
        {
          text: prompt,
        },
      ],
    },
  });

  if (!response.candidates || response.candidates.length === 0) {
    throw new Error("No candidates returned from the model");
  }

  const parts = response.candidates[0].content.parts;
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
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY environment variable is required");
  }

  // Create a new instance right before making an API call to ensure it uses the most up-to-date key
  const ai = new GoogleGenAI({ apiKey });
  const prompt = buildPrompt(attributes, action);

  let lastImage = '';
  for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      // Space retries out so we stay under the Gemini free-tier rate limit.
      await sleep(RETRY_DELAY_MS);
    }
    try {
      lastImage = await generateOnce(ai, prompt);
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
