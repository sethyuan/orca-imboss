import type { TtsAudioFormat } from "@shared/types";

/**
 * Join per-sentence audio into one playable payload.
 *
 * MP3 frames concatenate as-is. WAV cannot: every sentence comes back as a
 * complete RIFF file, so the `data` chunks have to be re-wrapped in one header
 * (only when all segments share the exact same `fmt `).
 */

export interface AudioSegment {
  bytes: Buffer;
  mime: string;
}

export function concatAudio(
  segments: AudioSegment[],
  format: TtsAudioFormat,
): AudioSegment | null {
  if (segments.length === 0) return null;
  if (format === "wav") {
    const bytes = concatWav(segments.map((segment) => segment.bytes));
    if (bytes === null) return null;
    return { bytes, mime: "audio/wav" };
  }
  if (segments.some((segment) => segment.mime !== "audio/mpeg")) {
    return null;
  }
  return {
    bytes: Buffer.concat(segments.map((segment) => segment.bytes)),
    mime: "audio/mpeg",
  };
}

export function concatWav(chunks: Buffer[]): Buffer | null {
  if (chunks.length === 0) return null;
  let fmt: Buffer | null = null;
  const data: Buffer[] = [];
  for (const chunk of chunks) {
    const parts = parseWav(chunk);
    if (parts === null) return null;
    if (fmt === null) fmt = parts.fmt;
    else if (!fmt.equals(parts.fmt)) return null;
    data.push(...parts.data);
  }
  if (fmt === null) return null;
  const dataLength = data.reduce((sum, part) => sum + part.length, 0);
  const pad = dataLength % 2;
  const total = 12 + (8 + fmt.length) + (8 + dataLength + pad);
  const out = Buffer.alloc(total);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(total - 8, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(fmt.length, 16);
  fmt.copy(out, 20);
  const dataOffset = 20 + fmt.length;
  out.write("data", dataOffset, "ascii");
  out.writeUInt32LE(dataLength, dataOffset + 4);
  let cursor = dataOffset + 8;
  for (const part of data) {
    part.copy(out, cursor);
    cursor += part.length;
  }
  return out;
}

interface WavParts {
  fmt: Buffer;
  data: Buffer[];
}

function parseWav(bytes: Buffer): WavParts | null {
  if (bytes.length < 12) return null;
  if (
    bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return null;
  }
  let fmt: Buffer | null = null;
  const data: Buffer[] = [];
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > bytes.length) return null;
    if (id === "fmt " && fmt === null) fmt = bytes.subarray(start, end);
    else if (id === "data") data.push(bytes.subarray(start, end));
    offset = end + (size % 2);
  }
  if (fmt === null || data.length === 0) return null;
  return { fmt, data };
}
