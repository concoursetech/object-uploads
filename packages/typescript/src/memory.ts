import { randomUUID } from "node:crypto";
import { contentDisposition } from "./content-disposition.js";
import { throwIfAborted, UploadError } from "./errors.js";
import type { ObjectStore } from "./store.js";

/** Makes one HTTP request. Header names in the reply are lower case. */
export type Send = (
  url: string,
  request: { method: string; headers: Record<string, string>; body?: Uint8Array },
) => Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;

type Link = { key: string; endsAt: number } & (
  | { method: "PUT"; type: string; bytes: number }
  | { method: "GET"; disposition: string }
);

/** A store for tests. Only its own `send` can use its links. `now` is in milliseconds. */
export function memoryStore(options: { now?: () => number } = {}): ObjectStore & { send: Send } {
  const now = options.now ?? Date.now;
  const objects = new Map<string, { type: string; encoding: string | null; data: Uint8Array }>();
  const links = new Map<string, Link>();

  function addLink(link: Link): string {
    const url = `https://storage.invalid/${encodeURIComponent(link.key)}?signature=${randomUUID()}`;
    links.set(url, link);
    return url;
  }

  function find(key: string) {
    const object = objects.get(key);
    if (object?.encoding) throw new UploadError("type_mismatch");
    return object;
  }

  const reply = (status: number, headers: Record<string, string> = {}, body = new Uint8Array()) => ({
    status,
    headers,
    body,
  });

  return {
    async presignPut(key, { type, bytes, expiresIn }) {
      const url = addLink({ method: "PUT", key, type, bytes, endsAt: now() + expiresIn * 1000 });
      return { url, method: "PUT", headers: { "Content-Type": type, "If-None-Match": "*" } };
    },

    async presignGet(key, { expiresIn, filename }) {
      const disposition = contentDisposition(filename);
      return addLink({ method: "GET", key, disposition, endsAt: now() + expiresIn * 1000 });
    },

    async head(key, options) {
      throwIfAborted(options?.signal);
      const object = find(key);
      return object ? { type: object.type, bytes: object.data.length } : null;
    },

    async read(key, { maxBytes, signal }) {
      throwIfAborted(signal);
      const object = find(key);
      return object ? { type: object.type, bytes: object.data.length, data: object.data.slice(0, maxBytes) } : null;
    },

    async delete(key) {
      objects.delete(key);
    },

    async send(url, request) {
      const link = links.get(url);
      if (!link || link.method !== request.method || now() >= link.endsAt) return reply(403);
      const object = objects.get(link.key);
      if (link.method === "GET") {
        if (!object) return reply(404);
        const headers = {
          "content-type": object.type,
          "content-length": String(object.data.length),
          "content-disposition": link.disposition,
          ...(object.encoding && { "content-encoding": object.encoding }),
        };
        return reply(200, headers, object.data.slice());
      }
      const headers = new Headers(request.headers);
      const data = new Uint8Array(request.body ?? []);
      if (
        headers.get("content-type") !== link.type ||
        headers.get("if-none-match") !== "*" ||
        data.length !== link.bytes
      ) {
        return reply(403);
      }
      if (object) return reply(412);
      objects.set(link.key, { type: link.type, encoding: headers.get("content-encoding"), data });
      return reply(200);
    },
  };
}
