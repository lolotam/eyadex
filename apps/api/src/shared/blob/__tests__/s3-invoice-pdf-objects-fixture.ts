import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** Controlled promise barrier so tests synchronize without sleeps. */
export interface Gate {
  readonly arrived: Promise<void>;
  readonly held: Promise<void>;
  arrive(): void;
  release(): void;
}

export function createGate(): Gate {
  let arrive!: () => void;
  let release!: () => void;
  return {
    arrived: new Promise<void>((resolve) => {
      arrive = resolve;
    }),
    held: new Promise<void>((resolve) => {
      release = resolve;
    }),
    arrive,
    release,
  };
}

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly pathname: string;
  readonly search: string;
  readonly principal: "reader" | "writer" | "unknown";
  readonly operation:
    | "GetBucketVersioning"
    | "GetObject"
    | "HeadObject"
    | "PutObject"
    | "DeleteObject"
    | "ListObjects"
    | "other";
  readonly ifNoneMatch: string | undefined;
  readonly contentLength: string | undefined;
  readonly contentType: string | undefined;
  readonly tagging: string | undefined;
}

export interface StoredObject {
  readonly bytes: Buffer;
  readonly contentLength: number | string | undefined;
  readonly contentType: string;
}

export interface LoopbackStoreOptions {
  readonly bucket?: string;
  readonly region?: string;
}

export type HandlerOverride = (
  req: IncomingMessage,
  res: ServerResponse,
  recorded: RecordedRequest,
) => Promise<boolean> | boolean;

const CANONICAL_PDF_KEY =
  /^clinic\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/invoice-pdfs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseAuthKey(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /Credential=([^/]+)\//.exec(header);
  return match?.[1];
}

function classifyOperation(
  method: string,
  url: URL,
  bucketPrefix: string,
): RecordedRequest["operation"] {
  const isBucketRoot = url.pathname === `/${bucketPrefix}` || url.pathname === `/${bucketPrefix}/`;
  if (method === "GET" && isBucketRoot && url.searchParams.has("versioning")) {
    return "GetBucketVersioning";
  }
  if (method === "GET" && isBucketRoot) return "ListObjects";
  if (method === "GET") return "GetObject";
  if (method === "HEAD") return "HeadObject";
  if (method === "PUT") return "PutObject";
  if (method === "DELETE") return "DeleteObject";
  return "other";
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendXml(res: ServerResponse, status: number, body: string): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/xml" });
  res.end(body);
}

export class LoopbackS3Store {
  readonly bucket: string;
  readonly region: string;
  readonly readerAccessKey: string;
  readonly readerSecretKey: string;
  readonly writerAccessKey: string;
  readonly writerSecretKey: string;
  readonly requests: RecordedRequest[] = [];
  readonly objects = new Map<string, StoredObject>();
  versioningStatus: string | undefined;
  override: HandlerOverride | undefined;
  #server: Server | undefined;
  #endpoint = "";

  constructor(options: LoopbackStoreOptions = {}) {
    this.bucket = options.bucket ?? "eyadex-invoice-pdfs-test";
    this.region = options.region ?? "me-central-1";
    this.readerAccessKey = `reader-${randomBytes(8).toString("hex")}`;
    this.readerSecretKey = randomBytes(16).toString("hex");
    this.writerAccessKey = `writer-${randomBytes(8).toString("hex")}`;
    this.writerSecretKey = randomBytes(16).toString("hex");
  }

  get endpoint(): string {
    return this.#endpoint;
  }

  readerConfig() {
    return {
      endpoint: this.#endpoint,
      bucket: this.bucket,
      region: this.region,
      accessKey: this.readerAccessKey,
      secretKey: this.readerSecretKey,
    };
  }

  writerConfig() {
    return {
      endpoint: this.#endpoint,
      bucket: this.bucket,
      region: this.region,
      accessKey: this.writerAccessKey,
      secretKey: this.writerSecretKey,
    };
  }

  reset(): void {
    this.requests.length = 0;
    this.versioningStatus = undefined;
    this.override = undefined;
  }

  async start(): Promise<void> {
    this.#server = createServer((req, res) => {
      void this.#handle(req, res);
    });
    await new Promise<void>((resolve) => this.#server!.listen(0, "127.0.0.1", resolve));
    const address = this.#server.address();
    if (!address || typeof address === "string") throw new Error("loopback_bind_failed");
    this.#endpoint = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.#endpoint || "http://127.0.0.1");
    const method = req.method ?? "GET";
    const accessKey = parseAuthKey(req);
    const principal: RecordedRequest["principal"] =
      accessKey === this.readerAccessKey
        ? "reader"
        : accessKey === this.writerAccessKey
          ? "writer"
          : "unknown";
    const operation = classifyOperation(method, url, this.bucket);
    const recorded: RecordedRequest = {
      method,
      url: req.url ?? "/",
      pathname: url.pathname,
      search: url.search,
      principal,
      operation,
      ifNoneMatch: req.headers["if-none-match"],
      contentLength: req.headers["content-length"],
      contentType: req.headers["content-type"],
      tagging:
        typeof req.headers["x-amz-tagging"] === "string" ? req.headers["x-amz-tagging"] : undefined,
    };
    this.requests.push(recorded);

    if (this.override && (await this.override(req, res, recorded))) return;

    if (principal === "unknown") {
      sendXml(res, 403, "<Error><Code>AccessDenied</Code></Error>");
      return;
    }

    if (operation === "GetBucketVersioning") {
      const inner =
        this.versioningStatus === undefined ? "" : `<Status>${this.versioningStatus}</Status>`;
      sendXml(
        res,
        200,
        `<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${inner}</VersioningConfiguration>`,
      );
      return;
    }

    const prefix = `/${this.bucket}/`;
    const key = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";

    if (principal === "reader") {
      if (operation !== "GetObject" || !CANONICAL_PDF_KEY.test(key)) {
        sendXml(res, 403, "<Error><Code>AccessDenied</Code></Error>");
        return;
      }
      const object = this.objects.get(key);
      if (!object) {
        sendXml(res, 404, "<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      const headers: Record<string, string | number> = { "content-type": object.contentType };
      if (object.contentLength !== undefined) headers["content-length"] = object.contentLength;
      res.writeHead(200, headers);
      res.end(object.bytes);
      return;
    }

    // Writer identity: conditional PUT, HEAD, DELETE on canonical keys only.
    if (!CANONICAL_PDF_KEY.test(key) || operation === "ListObjects") {
      sendXml(res, 403, "<Error><Code>AccessDenied</Code></Error>");
      return;
    }
    if (operation === "PutObject") {
      const bytes = await readBody(req);
      if (recorded.ifNoneMatch === "*" && this.objects.has(key)) {
        sendXml(res, 412, "<Error><Code>PreconditionFailed</Code></Error>");
        return;
      }
      this.objects.set(key, {
        bytes,
        contentLength: bytes.byteLength,
        contentType: recorded.contentType ?? "application/octet-stream",
      });
      res.writeHead(200, { etag: '"synthetic-etag"' });
      res.end();
      return;
    }
    if (operation === "GetObject") {
      const object = this.objects.get(key);
      if (!object) {
        sendXml(res, 404, "<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      res.writeHead(200, {
        "content-type": object.contentType,
        "content-length": object.bytes.byteLength,
      });
      res.end(object.bytes);
      return;
    }
    sendXml(res, 403, "<Error><Code>AccessDenied</Code></Error>");
  }
}
