// Preparación de las fotos: una versión buena para Gemini y otra ligera para guardar.
import sharp from "sharp";

// El NAS tiene poca memoria: sin caché y de una en una.
sharp.cache(false);
sharp.concurrency(1);

/** Lado máximo para Gemini, el mismo que usa la app (`MAX_OCR_SIDE`). */
const GEMINI_SIDE = 2000;
/** La copia que se guarda: se sigue leyendo bien y ocupa mucho menos. */
const ARCHIVE_SIDE = 1800;
/** Firestore admite 1 MiB por documento; se deja margen. */
export const MAX_ARCHIVE_BYTES = 700_000;

/** `rotate()` sin ángulo aplica la orientación EXIF: un ticket tumbado se lee mucho peor. */
const upright = (input, side) =>
  sharp(input, { failOn: "error" }).rotate().resize(side, side, { fit: "inside", withoutEnlargement: true });

export const forGemini = (input) => upright(input, GEMINI_SIDE).jpeg({ quality: 85 }).toBuffer();

/** Escala de grises y calidad media. Sin metadatos: la ubicación de la foto no se guarda. */
export async function forArchive(input) {
  for (const [side, quality] of [[ARCHIVE_SIDE, 55], [1500, 45], [1200, 35], [900, 30]]) {
    const out = await upright(input, side).grayscale().jpeg({ quality, mozjpeg: true }).toBuffer();
    if (out.length <= MAX_ARCHIVE_BYTES) return out;
  }
  throw new Error("foto demasiado grande");
}
