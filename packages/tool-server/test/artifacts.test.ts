import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import supertest from "supertest";
import type { ReadStream } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chmod, mkdtemp, mkdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, get } from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { Transform } from "node:stream";
import { ARCHIVE_CONTENT_TYPES, ARCHIVE_FORMATS, safeExtractArchive } from "@argent/archive";
import { createHttpApp, type HttpAppHandle } from "../src/http";
import { ArtifactStore } from "@argent/registry";
import type { Registry } from "@argent/registry";

const isFlagEnabledMock = vi.hoisted(() => vi.fn(() => false));
const readStreams = vi.hoisted(() => [] as ReadStream[]);
const compressors = vi.hoisted(() => [] as Transform[]);
const tarChildren = vi.hoisted(() => [] as ChildProcess[]);
const accessGate = vi.hoisted(() => ({
  hold: Promise.resolve(),
  entered: () => {},
  last: Promise.resolve() as Promise<unknown>,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const child = (actual.spawn as (...a: typeof args) => ChildProcess)(...args);
    if (args[0] === "tar") tarChildren.push(child);
    return child;
  };
  return { ...actual, spawn };
});

vi.mock("@argent/archive", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@argent/archive")>();
  return {
    ...actual,
    createCompressor: (format: Parameters<typeof actual.createCompressor>[0]) => {
      const compressor = actual.createCompressor(format);
      compressors.push(compressor);
      return compressor;
    },
  };
});

// supertest/superagent doesn't buffer binary bodies (gzip) by default.
function binaryParser(res: NodeJS.ReadableStream, cb: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
  res.on("error", (e: Error) => cb(e, Buffer.alloc(0)));
}

vi.mock("../src/utils/update-checker", () => ({
  getUpdateState: vi.fn(() => ({
    updateAvailable: false,
    latestVersion: null,
    currentVersion: "1.0.0",
  })),
  isUpdateNoteSuppressed: vi.fn(() => true),
  suppressUpdateNote: vi.fn(),
}));

vi.mock("@argent/configuration-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@argent/configuration-core")>()),
  isFlagEnabled: isFlagEnabledMock,
}));

// Lets a test hang up while the route awaits the file check.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const access = (...args: Parameters<typeof actual.access>) => {
    accessGate.entered();
    accessGate.last = accessGate.hold.then(() => actual.access(...args));
    return accessGate.last;
  };
  return { ...actual, access };
});

// Records each file stream the route opens, so a test can see whether it was released.
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    createReadStream: ((...args: Parameters<typeof actual.createReadStream>) => {
      const stream = actual.createReadStream(...args);
      readStreams.push(stream);
      return stream;
    }) as typeof actual.createReadStream,
  };
});

// A minimal Registry carrying a real ArtifactStore — the `/artifacts/:id` route
// resolves files from `registry.artifacts`, so the test registers into the same
// store instance it hands to createHttpApp.
function stubRegistry(): Registry {
  return {
    artifacts: new ArtifactStore(),
    getSnapshot: vi.fn(() => ({ services: new Map(), namespaces: [], tools: [] })),
    getTool: vi.fn(() => undefined),
    invokeTool: vi.fn(),
  } as unknown as Registry;
}

describe("ArtifactStore", () => {
  it("registers a file and infers filename, mime type, and size", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifact-reg-"));
    try {
      const filePath = join(dir, "shot.png");
      await writeFile(filePath, Buffer.from([1, 2, 3, 4]));

      const handle = await new ArtifactStore().register({ hostPath: filePath, kind: "screenshot" });
      expect(handle.__argentArtifact).toBe(true);
      expect(handle.kind).toBe("screenshot");
      expect(handle.filename).toBe("shot.png");
      expect(handle.mimeType).toBe("image/png");
      expect(handle.size).toBe(4);
      expect(typeof handle.id).toBe("string");
      // Emitted so a co-located client can read the file directly (gate).
      expect(handle.hostPath).toBe(filePath);
      expect(typeof handle.mtimeMs).toBe("number");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("honours filename and mimeType overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifact-reg-"));
    try {
      const filePath = join(dir, "raw.bin");
      await writeFile(filePath, "hi");
      const handle = await new ArtifactStore().register({
        hostPath: filePath,
        kind: "screenshot",
        filename: "pretty.png",
        mimeType: "image/png",
      });
      expect(handle.filename).toBe("pretty.png");
      expect(handle.mimeType).toBe("image/png");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("marks a directory (e.g. a .trace bundle) for tar.gz delivery", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-dir-"));
    try {
      const bundle = join(root, "session.trace");
      await mkdir(bundle, { recursive: true });
      await writeFile(join(bundle, "data.bin"), "trace");

      const handle = await new ArtifactStore().register({
        hostPath: bundle,
        kind: "native-profile-trace",
      });
      expect(handle.kind).toBe("native-profile-trace");
      expect(handle.archive).toBe("tar.gz");
      expect(handle.filename).toBe("session.trace");
      expect(handle.hostPath).toBe(bundle);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("honours an explicit archive option when the path can't be stat'd", async () => {
    const handle = await new ArtifactStore().register({
      hostPath: "/tmp/does-not-exist-yet.trace",
      kind: "native-profile-trace",
      archive: "tar.gz",
    });
    expect(handle.archive).toBe("tar.gz");
  });

  it("lists safe metadata for registered artifacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifact-list-store-"));
    try {
      const filePath = join(dir, "shot.png");
      await writeFile(filePath, "png");
      const store = new ArtifactStore();
      const handle = await store.register({
        hostPath: filePath,
        kind: "screenshot",
        mimeType: "image/png",
      });

      expect(store.list()).toEqual([
        {
          id: handle.id,
          kind: "screenshot",
          filename: "shot.png",
          mimeType: "image/png",
          size: 3,
          isDirectory: false,
        },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("GET /artifacts", () => {
  let handle: HttpAppHandle | null = null;

  beforeEach(() => {
    isFlagEnabledMock.mockReturnValue(false);
  });

  afterEach(() => {
    handle?.dispose();
    handle = null;
    isFlagEnabledMock.mockReset();
  });

  it("is hidden unless the artifact list endpoint flag is enabled", async () => {
    handle = createHttpApp(stubRegistry());
    const res = await supertest(handle.app).get("/artifacts");

    expect(res.status).toBe(404);
  });

  it("returns registered artifact metadata without host paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifact-list-route-"));
    try {
      const filePath = join(dir, "img.png");
      await writeFile(filePath, "image");
      const registry = stubRegistry();
      const artifact = await registry.artifacts.register({
        hostPath: filePath,
        kind: "screenshot",
        mimeType: "image/png",
      });
      isFlagEnabledMock.mockReturnValue(true);

      handle = createHttpApp(registry);
      const res = await supertest(handle.app).get("/artifacts");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        artifacts: [
          {
            id: artifact.id,
            kind: "screenshot",
            filename: "img.png",
            mimeType: "image/png",
            size: 5,
            isDirectory: false,
          },
        ],
      });
      expect(JSON.stringify(res.body)).not.toContain(filePath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("GET /artifacts/:id", () => {
  let handle: HttpAppHandle | null = null;

  afterEach(() => {
    handle?.dispose();
    handle = null;
  });

  it("streams a registered file with its content type", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifact-route-"));
    try {
      const filePath = join(dir, "img.png");
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]);
      await writeFile(filePath, bytes);
      const registry = stubRegistry();
      const artifact = await registry.artifacts.register({
        hostPath: filePath,
        kind: "screenshot",
        mimeType: "image/png",
      });

      handle = createHttpApp(registry);
      const res = await supertest(handle.app).get(`/artifacts/${artifact.id}`);

      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("image/png");
      expect(Buffer.from(res.body)).toEqual(bytes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("streams a directory bundle as a gzipped tar that unpacks to the original files", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-bundle-"));
    try {
      const bundle = join(root, "session.trace");
      await mkdir(join(bundle, "sub"), { recursive: true });
      await writeFile(join(bundle, "top.txt"), "top");
      await writeFile(join(bundle, "sub", "nested.txt"), "nested");

      const registry = stubRegistry();
      const artifact = await registry.artifacts.register({
        hostPath: bundle,
        kind: "native-profile-trace",
      });
      handle = createHttpApp(registry);
      const res = await supertest(handle.app)
        .get(`/artifacts/${artifact.id}`)
        .buffer(true)
        .parse(binaryParser as never);

      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("application/gzip");
      expect(res.headers["content-disposition"]).toContain("session.trace.tar.gz");

      // Round-trip: the gzipped tar lists the bundle's own files under its name.
      const tarball = join(root, "out.tar.gz");
      await writeFile(tarball, res.body);
      const listing = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" });
      expect(listing).toContain("session.trace/top.txt");
      expect(listing).toContain("session.trace/sub/nested.txt");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("streams a zstd tar when the client's Accept lists application/zstd", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-bundle-"));
    try {
      const bundle = join(root, "session.trace");
      await mkdir(bundle);
      await writeFile(join(bundle, "top.txt"), "top");

      const registry = stubRegistry();
      const artifact = await registry.artifacts.register({
        hostPath: bundle,
        kind: "native-profile-trace",
      });
      handle = createHttpApp(registry);
      const res = await supertest(handle.app)
        .get(`/artifacts/${artifact.id}`)
        .set("Accept", "application/zstd, application/gzip")
        .buffer(true)
        .parse(binaryParser as never);

      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("application/zstd");
      expect(res.headers["content-disposition"]).toContain("session.trace.tar.zst");
      expect(res.headers.vary).toBe("Accept");
      const archive = join(root, "out.archive");
      await writeFile(archive, res.body);
      const dest = await mkdtemp(join(root, "dest-"));
      const member = await safeExtractArchive(archive, dest, "session.trace");
      expect(await readFile(join(member, "top.txt"), "utf8")).toBe("top");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe.each(ARCHIVE_FORMATS)("when tar exits non-zero (%s)", (format) => {
    let root: string;
    const realPath = process.env.PATH;

    // A `tar` on PATH that runs the real one, keeps the first FAKE_TAR_BYTES of
    // its output, and exits 1.
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "artifact-faketar-"));
      const realTar = execFileSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).trim();
      await mkdir(join(root, "bin"));
      await writeFile(
        join(root, "bin", "tar"),
        `#!/bin/sh\n"${realTar}" "$@" | head -c "$FAKE_TAR_BYTES"\nexit 1\n`,
        { mode: 0o755 }
      );
      process.env.PATH = `${join(root, "bin")}:${realPath}`;
      const bundle = join(root, "B.trace");
      await mkdir(bundle);
      for (const n of ["a", "b", "c", "d"]) await writeFile(join(bundle, n), n.repeat(512));
    });

    afterEach(async () => {
      process.env.PATH = realPath;
      delete process.env.FAKE_TAR_BYTES;
      await rm(root, { recursive: true, force: true });
    });

    async function download(bundle = "B.trace"): Promise<supertest.Response> {
      const registry = stubRegistry();
      const artifact = await registry.artifacts.register({
        hostPath: join(root, bundle),
        kind: "native-profile-trace",
      });
      handle = createHttpApp(registry);
      return supertest(handle.app)
        .get(`/artifacts/${artifact.id}`)
        .set("Accept", ARCHIVE_CONTENT_TYPES[format])
        .buffer(true)
        .parse(binaryParser as never);
    }

    it("cuts the response off when tar abandoned the archive", async () => {
      process.env.FAKE_TAR_BYTES = "2560"; // a header boundary, so the cut tar still reads cleanly
      await expect(download()).rejects.toThrow();
    });

    // tar skips an unreadable member, still writes the end-of-archive marker, and exits non-zero.
    it("cuts the response off when tar wrote the whole archive", async () => {
      process.env.FAKE_TAR_BYTES = "100000000";
      await expect(download()).rejects.toThrow();
    });

    // HTTP/1.0 has no chunked framing to cut, so the response just ends; nginx
    // proxies over HTTP/1.0 unless told otherwise.
    it("sends no whole archive over HTTP/1.0 when tar wrote the whole archive", async () => {
      process.env.FAKE_TAR_BYTES = "100000000";
      const registry = stubRegistry();
      const artifact = await registry.artifacts.register({
        hostPath: join(root, "B.trace"),
        kind: "native-profile-trace",
      });
      handle = createHttpApp(registry);
      const server = createServer(handle.app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const response = await new Promise<Buffer>((resolve) => {
        const chunks: Buffer[] = [];
        const { port } = server.address() as AddressInfo;
        const socket = connect(port, "127.0.0.1");
        socket.on("data", (c: Buffer) => chunks.push(c));
        socket.on("error", () => {});
        socket.on("close", () => resolve(Buffer.concat(chunks)));
        socket.write(
          `GET /artifacts/${artifact.id} HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n` +
            `Accept: ${ARCHIVE_CONTENT_TYPES[format]}\r\n\r\n`
        );
      });
      server.close();
      expect(response.toString("latin1")).not.toMatch(/^HTTP\/1\.1 [45]/);
      const headerEnd = response.indexOf("\r\n\r\n");
      const archivePath = join(root, "body");
      await writeFile(archivePath, headerEnd === -1 ? "" : response.subarray(headerEnd + 4));
      process.env.PATH = realPath;
      const dest = await mkdtemp(join(root, "dest-"));
      await expect(safeExtractArchive(archivePath, dest, "B.trace")).rejects.toThrow();
    });
  });

  it.each(ARCHIVE_FORMATS)(
    "stops tar and the %s compressor when the client aborts mid-download",
    async (format) => {
      const root = await mkdtemp(join(tmpdir(), "artifact-abort-"));
      const server = createServer();
      try {
        const bundle = join(root, "big.trace");
        await mkdir(bundle);
        await writeFile(join(bundle, "blob"), randomBytes(8 << 20));
        const registry = stubRegistry();
        const artifact = await registry.artifacts.register({
          hostPath: bundle,
          kind: "native-profile-trace",
        });
        handle = createHttpApp(registry);
        server.on("request", handle.app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;

        const abort = new AbortController();
        const res = await fetch(`http://127.0.0.1:${port}/artifacts/${artifact.id}`, {
          headers: { Accept: ARCHIVE_CONTENT_TYPES[format] },
          signal: abort.signal,
        });
        expect(res.headers.get("content-type")).toBe(ARCHIVE_CONTENT_TYPES[format]);
        await res.body!.getReader().read();
        abort.abort();
        await vi.waitFor(() => expect(compressors.at(-1)?.destroyed).toBe(true));
        await vi.waitFor(() => expect(tarChildren.at(-1)?.signalCode).toBe("SIGTERM"));
      } finally {
        server.closeAllConnections();
        server.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  // tar exits before its last output is read when the client is slow.
  it.each(ARCHIVE_FORMATS)(
    "sends the whole %s archive to a slow client",
    async (format) => {
      const root = await mkdtemp(join(tmpdir(), "artifact-slow-"));
      const server = createServer();
      try {
        const bundle = join(root, "B.trace");
        await mkdir(bundle);
        const blob = randomBytes(16 << 20);
        await writeFile(join(bundle, "blob"), blob);
        const registry = stubRegistry();
        const artifact = await registry.artifacts.register({
          hostPath: bundle,
          kind: "native-profile-trace",
        });
        handle = createHttpApp(registry);
        server.on("request", handle.app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;

        const res = await fetch(`http://127.0.0.1:${port}/artifacts/${artifact.id}`, {
          headers: { Accept: ARCHIVE_CONTENT_TYPES[format] },
        });
        const chunks: Uint8Array[] = [];
        for await (const chunk of res.body!) {
          chunks.push(chunk);
          await new Promise((resolve) => setTimeout(resolve, 3));
        }
        const archivePath = join(root, "body");
        await writeFile(archivePath, Buffer.concat(chunks));
        const dest = await mkdtemp(join(root, "dest-"));
        const member = await safeExtractArchive(archivePath, dest, "B.trace");
        expect((await readFile(join(member, "blob"))).equals(blob)).toBe(true);
      } finally {
        server.closeAllConnections();
        server.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    60_000
  );

  it("answers 500 when tar cannot start, and leaves that answer whole", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifact-notar-"));
    const realPath = process.env.PATH;
    try {
      const bundle = join(root, "B.trace");
      await mkdir(bundle);
      await writeFile(join(bundle, "a"), "a");
      const registry = stubRegistry();
      const artifact = await registry.artifacts.register({
        hostPath: bundle,
        kind: "native-profile-trace",
      });
      handle = createHttpApp(registry);
      // No `tar` on this PATH. The spawn fails, and the child still emits
      // `close` with a non-zero code after the `error` that answered.
      process.env.PATH = root;
      const res = await supertest(handle.app).get(`/artifacts/${artifact.id}`);

      expect(res.status).toBe(500);
      // An error, so not labelled as the archive download it replaces.
      expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(res.headers["content-disposition"]).toBeUndefined();
      expect(res.body.error).toContain(`Failed to archive artifact "${artifact.id}"`);
      // The child closes after the answer went out.
      await vi.waitFor(() => expect(compressors.at(-1)!.destroyed).toBe(true));
    } finally {
      process.env.PATH = realPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  // Mode bits do not bite on Windows, nor for uid 0.
  const enforcesMode = process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!enforcesMode)("answers a plain JSON 500 when the file cannot be read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifact-unreadable-"));
    try {
      const filePath = join(dir, "img.png");
      await writeFile(filePath, "png");
      await chmod(filePath, 0o000);
      const registry = stubRegistry();
      const artifact = await registry.artifacts.register({
        hostPath: filePath,
        kind: "screenshot",
        mimeType: "image/png",
      });
      handle = createHttpApp(registry);
      const res = await supertest(handle.app).get(`/artifacts/${artifact.id}`);

      expect(res.status).toBe(500);
      expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(res.headers["content-disposition"]).toBeUndefined();
      expect(res.body).toEqual({ error: `Failed to read artifact "${artifact.id}"` });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("closes the file when the client aborts mid-download", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifact-abort-"));
    const server = createServer();
    try {
      const filePath = join(dir, "big.bin");
      // Far more than the socket buffers hold, so the route is still reading when the client leaves.
      await writeFile(filePath, "");
      await truncate(filePath, 64 * 1024 * 1024);
      const registry = stubRegistry();
      const artifact = await registry.artifacts.register({
        hostPath: filePath,
        kind: "screenshot",
      });
      handle = createHttpApp(registry);
      server.on("request", handle.app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      readStreams.length = 0;

      await new Promise<void>((resolve) => {
        const req = get(`http://127.0.0.1:${port}/artifacts/${artifact.id}`, (res) => {
          res.on("error", () => {});
          res.once("data", () => req.destroy());
        });
        req.on("error", () => {});
        req.on("close", resolve);
      });

      expect(readStreams).toHaveLength(1);
      await vi.waitFor(() => expect(readStreams[0]!.closed).toBe(true), { timeout: 2_000 });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["file", "directory"])(
    "opens no %s for a client that left during the file check",
    async (kind) => {
      const dir = await mkdtemp(join(tmpdir(), "artifact-left-"));
      const server = createServer();
      let release = () => {};
      try {
        const target = join(dir, kind === "file" ? "img.png" : "b.trace");
        if (kind === "file") {
          await writeFile(target, "png");
        } else {
          await mkdir(target);
          await writeFile(join(target, "blob"), "x");
        }
        const registry = stubRegistry();
        const artifact = await registry.artifacts.register({
          hostPath: target,
          kind: kind === "file" ? "screenshot" : "native-profile-trace",
        });
        handle = createHttpApp(registry);
        const closed = new Promise<void>((resolve) =>
          server.on("request", (_req, res) => res.on("close", resolve))
        );
        server.on("request", handle.app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        readStreams.length = 0;
        tarChildren.length = 0;
        const entered = new Promise<void>((resolve) => (accessGate.entered = resolve));
        accessGate.hold = new Promise<void>((resolve) => (release = resolve));

        const req = get(`http://127.0.0.1:${port}/artifacts/${artifact.id}`);
        req.on("error", () => {});
        await entered;
        req.destroy();
        await closed;
        release();
        await accessGate.last;
        await new Promise((resolve) => setImmediate(resolve));

        expect(readStreams).toHaveLength(0);
        expect(tarChildren).toHaveLength(0);
      } finally {
        release();
        accessGate.hold = Promise.resolve();
        accessGate.entered = () => {};
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  it("404s an unknown artifact id", async () => {
    handle = createHttpApp(stubRegistry());
    const res = await supertest(handle.app).get("/artifacts/does-not-exist");
    expect(res.status).toBe(404);
  });

  it("410s when the registered file has been removed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifact-gone-"));
    const filePath = join(dir, "gone.png");
    await writeFile(filePath, "x");
    const registry = stubRegistry();
    const artifact = await registry.artifacts.register({ hostPath: filePath, kind: "screenshot" });
    await rm(dir, { recursive: true, force: true });

    handle = createHttpApp(registry);
    const res = await supertest(handle.app).get(`/artifacts/${artifact.id}`);
    expect(res.status).toBe(410);
  });
});
