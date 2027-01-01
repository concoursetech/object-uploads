type Kind = "png" | "jpeg" | "gif" | "webp" | "pdf" | "zip";

// Null is text: no known kind and no zero byte.
const kinds = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "text/plain": null,
  "text/csv": null,
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "zip",
} satisfies Record<string, Kind | null>;

export type FileType = keyof typeof kinds;

export const isFileType = (type: unknown): type is FileType => typeof type === "string" && Object.hasOwn(kinds, type);

function kindOf(data: Uint8Array): Kind | null {
  const start = String.fromCharCode(...data.subarray(0, 12));
  if (start.startsWith("\x89PNG\r\n\x1a\n")) return "png";
  if (start.startsWith("\xff\xd8\xff")) return "jpeg";
  if (start.startsWith("GIF87a") || start.startsWith("GIF89a")) return "gif";
  if (start.startsWith("RIFF") && start.slice(8) === "WEBP") return "webp";
  if (start.startsWith("%PDF-")) return "pdf";
  if (start.startsWith("PK\x03\x04")) return "zip";
  return null;
}

export function contentMatches(type: FileType, data: Uint8Array): boolean {
  return kindOf(data) === kinds[type] && (kinds[type] !== null || !data.includes(0));
}
