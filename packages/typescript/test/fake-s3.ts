import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";

export const bucket = "test-bucket";
const credentials = { accessKeyId: "test-id", secretAccessKey: "test-secret" };

const hmac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text).digest();
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Checks a presigned request by the rules of Signature Version 4, without the SDK. */
function isSigned(request: IncomingMessage, now: number): boolean {
  const [path = "", query = ""] = request.url!.split("?");
  const params = new URLSearchParams(query);
  const date = params.get("X-Amz-Date") ?? "";
  const [, day, region, service] = (params.get("X-Amz-Credential") ?? "").split("/");
  const signedHeaders = params.get("X-Amz-SignedHeaders") ?? "";
  if (!day || !region || !service) return false;

  const canonical = [
    request.method,
    path,
    query.split("&").filter((part) => !part.startsWith("X-Amz-Signature=")).sort().join("&"),
    ...signedHeaders.split(";").map((name) => `${name}:${request.headers[name] ?? ""}`),
    "",
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const key = [day, region, service, "aws4_request"].reduce<string | Buffer>(hmac, `AWS4${credentials.secretAccessKey}`);
  const signature = hmac(key, ["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join("\n")).toString("hex");

  const start = Date.parse(date.replace(/^(....)(..)(..T..)(..)(..Z)$/, "$1-$2-$3:$4:$5"));
  return signature === params.get("X-Amz-Signature") && now < start + Number(params.get("X-Amz-Expires")) * 1000;
}

export function sendError(response: ServerResponse, status: number, code: string): void {
  response.writeHead(status, { "content-type": "application/xml" });
  response.end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${bucket} ${code}</Message></Error>`);
}

/** Keeps objects in memory and answers as S3 does. */
export function fakeS3(now: () => number): RequestListener {
  const objects = new Map<string, { type: string; encoding?: string; data: Buffer }>();

  return async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const data = await buffer(request);
    if (!request.headers.authorization && !isSigned(request, now())) {
      return sendError(response, 403, "SignatureDoesNotMatch");
    }
    const object = objects.get(url.pathname);
    if (request.method === "PUT") {
      if (object && request.headers["if-none-match"] === "*") return sendError(response, 412, "PreconditionFailed");
      objects.set(url.pathname, { type: request.headers["content-type"]!, encoding: request.headers["content-encoding"], data });
      return response.end();
    }
    if (request.method === "DELETE") {
      objects.delete(url.pathname);
      return response.writeHead(204).end();
    }
    if (!object) return sendError(response, 404, "NoSuchKey");

    response.setHeader("content-type", object.type);
    if (object.encoding) response.setHeader("content-encoding", object.encoding);
    const disposition = url.searchParams.get("response-content-disposition");
    if (disposition) response.setHeader("content-disposition", disposition);
    const last = /^bytes=0-(\d+)$/.exec(request.headers.range ?? "")?.[1];
    const body = last === undefined ? object.data : object.data.subarray(0, Number(last) + 1);
    response.setHeader("content-length", body.length);
    if (last !== undefined) {
      response.statusCode = 206;
      response.setHeader("content-range", `bytes 0-${body.length - 1}/${object.data.length}`);
    }
    response.end(body);
  };
}

export async function listen(listener: RequestListener) {
  const server = createServer(listener).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}

export const makeClient = (endpoint: string, config: S3ClientConfig = {}) =>
  new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, maxAttempts: 1, credentials, ...config });
