"use client";
/**
 * Browser-side photo prep: max 1536 px on the long side and <= 5 MB, JPEG/PNG/WebP only.
 * Files already within limits are uploaded untouched (keeps original quality and format).
 */
import { MAX_PHOTO_BYTES, PHOTO_CONTENT_TYPES } from "./schemas";

export const MAX_SIDE = 1536;
/** The worker refuses a photo whose short side is under this (python clipcart_core/images.py MIN_SIDE). */
export const MIN_SIDE = 256;

function tooSmall(width: number, height: number): Error {
  return new Error(`Photo too small (${width}×${height} px). Use one at least ${MIN_SIDE} px on its short side.`);
}

export type PreparedPhoto = { blob: Blob; contentType: string; width: number; height: number };

export async function preparePhoto(file: File): Promise<PreparedPhoto> {
  if (!(PHOTO_CONTENT_TYPES as readonly string[]).includes(file.type)) {
    throw new Error("Only JPEG, PNG or WebP images are supported.");
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error("This file could not be read as an image.");
  }
  const { width, height } = bitmap;
  const long = Math.max(width, height);
  if (Math.min(width, height) < MIN_SIDE) {
    bitmap.close();
    throw tooSmall(width, height);
  }
  if (long <= MAX_SIDE && file.size <= MAX_PHOTO_BYTES) {
    bitmap.close();
    return { blob: file, contentType: file.type, width, height };
  }
  const scale = Math.min(1, MAX_SIDE / long);
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  if (Math.min(w, h) < MIN_SIDE) {
    bitmap.close();
    throw new Error(`Photo too long and thin (${width}×${height} px). Crop it closer to the face.`);
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Your browser could not resize this image.");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  for (const q of [0.9, 0.82, 0.72, 0.6]) {
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", q));
    if (blob && blob.size <= MAX_PHOTO_BYTES) return { blob, contentType: "image/jpeg", width: w, height: h };
  }
  throw new Error("Image is still larger than 5 MB after resizing.");
}

/** PUT with upload progress (fetch has no upload progress events). */
export function putWithProgress(
  url: string,
  blob: Blob,
  headers: Record<string, string>,
  onProgress: (pct: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Storage returned ${xhr.status}`)));
    xhr.onerror = () => reject(new Error("Upload failed (network or CORS)."));
    xhr.send(blob);
  });
}
