/** The `Content-Disposition` header of a download link. */
export function contentDisposition(filename?: string): string {
  if (filename === undefined || filename === null) return "attachment";
  const name = filename.toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f/\\]/g, "_");
  const ascii = name.replace(/[^\x20-\x7e]|["%]/gu, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
