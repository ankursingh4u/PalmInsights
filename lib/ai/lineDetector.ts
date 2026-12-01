import { config } from "../config";
import type { LineKey, Point } from "../types";

export interface CVLine {
  points: Point[];
  lengthClass: "long" | "short";
}

export type CVLines = Record<"heart" | "head" | "life", CVLine>;

/**
 * Hand-geometry ratios (finger-length / palm-aspect) from MediaPipe
 * landmarks. Ratios instead of raw coordinates — cancels out camera
 * distance/zoom, so the same physical hand photographed differently still
 * produces close-to-identical values, while still varying across genuinely
 * different hands' proportions.
 *
 * thumbRatio was dropped (measured across 4 real retakes of the same hand,
 * it swung as much as the typical difference between two different
 * people's hands — pure noise). ringRatio/aspectRatio round to a wider
 * step than index/pinky since the same real-retake data showed they're
 * noisier; see palm-line-detector/app/main.py's hand_shape_ratios for the
 * measurements this was picked from.
 */
export interface HandShape {
  indexRatio: number;
  ringRatio: number;
  pinkyRatio: number;
  aspectRatio: number;
}

export interface CVResult {
  lines: CVLines;
  shape: HandShape | null;
}

// The service itself answers in ~7-9s standalone, but /api/analyze fires this
// concurrently with the vision-model call (Promise.all), and under that
// concurrent load it was observed taking 20+s — exceeding the old 15s budget
// on a large fraction of real requests and silently discarding CV grounding
// (falling back to the static placeholder geometry) even though the service
// itself was still healthy and about to respond. Raised with headroom under
// the mobile client's 45s request timeout.
const DETECT_TIMEOUT_MS = 30_000;

/**
 * Calls the deterministic CV palm-line-detector service. Returns null on any
 * failure (timeout, no hand detected, service down) — callers must fall back
 * to the LLM-only path rather than blocking the reading on this. Failures are
 * logged (not thrown) so a silent drop in grounding is visible in `vercel logs`.
 */
export async function detectLinesCV(image: string): Promise<CVResult | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DETECT_TIMEOUT_MS);
  try {
    const res = await fetch(`${config.lineDetectorUrl}/detect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(`[lineDetector] HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    if (!data.ok) {
      console.warn(`[lineDetector] no grounding: ${data.reason ?? "unknown"}`);
      return null;
    }
    return { lines: data.lines as CVLines, shape: (data.shape as HandShape) ?? null };
  } catch (err) {
    console.error(`[lineDetector] call failed: ${(err as Error).message}`);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/** Plain-language facts to ground the LLM's narrative for these 3 lines. */
export function cvFactsPrompt(cv: CVLines | null): string {
  if (!cv) return "";
  const label = (k: keyof CVLines) =>
    ({ heart: "Heart", head: "Head", life: "Life" }[k]);
  const lines = (Object.keys(cv) as (keyof CVLines)[])
    .map((k) => `- ${label(k)} line: measured ${cv[k].lengthClass.toUpperCase()} (from the actual photo, not a guess).`)
    .join("\n");
  return `\n\nMEASURED FACTS (from a deterministic computer-vision trace of this exact photo — these are ground truth, not your opinion; your pattern label and interpretation for these 3 lines MUST be consistent with them, e.g. a line measured SHORT cannot be described as "Long"):\n${lines}\n`;
}

/** Shape expected by lib/palmistry.ts's applyLineGeometry (normalized 0..1 points). */
export function cvToGeometry(cv: CVLines): Partial<Record<LineKey, Point[]>> {
  return { heart: cv.heart.points, head: cv.head.points, life: cv.life.points };
}
