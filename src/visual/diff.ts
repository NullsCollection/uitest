import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ImageDiff {
  /** Pixels that differ (anti-aliasing excluded). Size changes count the added or removed area too. */
  changed: number;
  /** `changed` as a percent of the larger image. */
  percent: number;
  /** Smallest box around every changed pixel. */
  box?: Box;
  /** Set when the two images aren't the same size (a full page grew or shrank). */
  size?: { baseline: { width: number; height: number }; current: { width: number; height: number } };
  /** The diff image (changed pixels magenta over a faded copy of the current page). Only when something changed. */
  png?: PNG;
}

/** Changed pixels are drawn in this colour. Gray (faded) pixels can't be it, so it also finds the box. */
const DIFF_COLOR: [number, number, number] = [255, 0, 255];

/** A copy of `src` on a `width` × `height` canvas. The added area is transparent, so it differs from any real page pixel. */
function padTo(src: PNG, width: number, height: number): PNG {
  if (src.width === width && src.height === height) return src;
  const out = new PNG({ width, height });
  out.data.fill(0);
  PNG.bitblt(src, out, 0, 0, src.width, src.height, 0, 0);
  return out;
}

export function diffImages(baselinePng: Buffer, currentPng: Buffer): ImageDiff {
  const a = PNG.sync.read(baselinePng);
  const b = PNG.sync.read(currentPng);
  const width = Math.max(a.width, b.width);
  const height = Math.max(a.height, b.height);
  const out = new PNG({ width, height });
  const changed = pixelmatch(padTo(a, width, height).data, padTo(b, width, height).data, out.data, width, height, {
    threshold: 0.1,
    diffColor: DIFF_COLOR,
    alpha: 0.2,
  });
  const sized = a.width !== b.width || a.height !== b.height;
  const result: ImageDiff = {
    changed,
    percent: (changed / (width * height)) * 100,
    ...(sized ? { size: { baseline: { width: a.width, height: a.height }, current: { width: b.width, height: b.height } } } : {}),
  };
  if (changed === 0) return result;

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (out.data[i] === DIFF_COLOR[0] && out.data[i + 1] === DIFF_COLOR[1] && out.data[i + 2] === DIFF_COLOR[2]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX >= 0) result.box = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  result.png = out;
  return result;
}

/** The part of `png` around `box`, with some margin, at most `maxHeight` tall: small enough to send back as an image. */
export function cropAround(png: PNG, box: Box, margin = 40, maxHeight = 1200): Buffer {
  const x = Math.max(0, box.x - margin);
  const y = Math.max(0, box.y - margin);
  const width = Math.min(png.width, box.x + box.width + margin) - x;
  const height = Math.min(Math.min(png.height, box.y + box.height + margin) - y, maxHeight);
  const out = new PNG({ width, height });
  PNG.bitblt(png, out, x, y, width, height, 0, 0);
  return PNG.sync.write(out);
}

/** "0.42%", or "<0.01%" for a handful of pixels (never "0.00%" when something changed). */
export function fmtPercent(p: number): string {
  if (p === 0) return "0%";
  if (p < 0.01) return "<0.01%";
  return `${p.toFixed(2).replace(/\.?0+$/, "")}%`;
}
