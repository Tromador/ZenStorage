import fs from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copyFileInDirectory,
  moveFileAcrossDevices,
  renameIntoDirectory,
} from "../pinned-directory.js";
import { makeTempDir } from "./helpers.js";

const sshfs = { dev: 2817875038n, ino: 0n, birthtimeNs: 0n };
const { lstatSync, statSync, fstatSync } = fs;
let dir: string;
let source: string;
let destination: string;

beforeEach(async () => {
  dir = await makeTempDir("mcp-fs-move-identity-");
  source = path.join(dir, "A");
  destination = path.join(dir, "B");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("directory ancestry without inodes", () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(source, "child"), { recursive: true });
    fs.writeFileSync(path.join(source, "child", "file"), "content");
    // Even unrelated directories have identical metadata.
    const fields = { ...sshfs, size: 0n, mtimeNs: 1n };
    vi.spyOn(fs, "lstatSync").mockImplementation((name) =>
      Object.assign(lstatSync(name, { bigint: true }), fields),
    );
    vi.spyOn(fs, "statSync").mockImplementation((name) =>
      Object.assign(statSync(name, { bigint: true }), fields),
    );
  });

  for (const parent of [".", "AB", "a"]) {
    it(`moves A to ${parent}/B`, (context) => {
      const target = path.join(dir, parent, "B");
      if (parent === "a" && fs.existsSync(path.dirname(target))) context.skip();
      if (parent !== ".") fs.mkdirSync(path.dirname(target));
      renameIntoDirectory(source, target);
      expect(fs.existsSync(source)).toBe(false);
      const file = path.join(target, "child", "file");
      expect(fs.readFileSync(file, "utf8")).toBe("content");
    });
  }

  it.each([".", "child"])(
    "refuses to move inside A/%s before staging",
    (parent) => {
      const rename = vi.spyOn(fs, "renameSync");
      const target = path.join(source, parent, "B");
      expect(() => renameIntoDirectory(source, target)).toThrow(/into itself/);
      expect(rename).not.toHaveBeenCalled();
      const file = path.join(source, "child", "file");
      expect(fs.readFileSync(file, "utf8")).toBe("content");
    },
  );
});

it.each([false, true])(
  "rolls back a failed first inspection (name taken: %s)",
  (taken) => {
    fs.writeFileSync(source, "original");
    let staged = "";
    vi.spyOn(fs, "lstatSync").mockImplementation((name) => {
      if (!staged && String(name).endsWith(".moving")) {
        staged = path.resolve(String(name));
        if (taken) fs.writeFileSync(source, "other");
        throw new Error("inspection failed");
      }
      return lstatSync(name, { bigint: true });
    });
    let failure: unknown;
    try {
      renameIntoDirectory(source, destination);
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).toContain("inspection failed");
    expect(fs.existsSync(destination)).toBe(false);
    expect(fs.readFileSync(source, "utf8")).toBe(taken ? "other" : "original");
    if (taken) {
      expect(String(failure)).toContain(staged);
      expect(fs.readFileSync(staged, "utf8")).toBe("original");
    } else {
      expect(fs.readdirSync(dir)).toEqual(["A"]);
    }
  },
);

// Only the destination has an unavailable identity. The source retains its
// real inode. Alter one field at a time only after the copy descriptor closes.
function remoteDestination(
  change?: "type" | "size" | "time" | "missing" | "fstat",
  writtenMode?: bigint,
) {
  const sourceIno = statSync(source, { bigint: true }).ino;
  let closed = false;
  let opened = false;
  // For a failed final descriptor stat, report matching creation and final
  // metadata. Falling back to the opening stat would remove the source.
  const fields = change === "fstat" ? { ...sshfs, mtimeNs: 1n } : sshfs;
  const close = fs.close;
  vi.spyOn(fs, "close").mockImplementationOnce((fd, callback) => {
    close(fd, (error) => {
      closed = true;
      if (change === "missing") fs.unlinkSync(destination);
      callback?.(error);
    });
  });
  vi.spyOn(fs, "fstatSync").mockImplementation((fd) => {
    const stats = fstatSync(fd, { bigint: true });
    if (stats.ino === sourceIno) return stats;
    if (change === "fstat" && opened) throw new Error("final stat failed");
    if (opened && writtenMode !== undefined) {
      stats.mode = (stats.mode & ~0o777n) | writtenMode;
    }
    opened = true;
    return Object.assign(stats, fields);
  });
  vi.spyOn(fs, "lstatSync").mockImplementation((name) => {
    const stats = lstatSync(name, { bigint: true });
    if (path.resolve(String(name)) !== destination) return stats;
    if (closed) {
      if (change === "size") stats.size++;
      if (change === "time") stats.mtimeNs++;
      if (change === "type") stats.mode = BigInt(fs.constants.S_IFDIR);
    }
    return Object.assign(stats, fields);
  });
}

describe("cross-device moves to a volume without inodes", () => {
  beforeEach(() => {
    fs.writeFileSync(source, "content");
    fs.utimesSync(source, 1000, 1000);
  });

  it.each([0o666n, 0o444n])(
    "only skips a redundant Windows fchmod after writing (destination %s)",
    async (mode) => {
      fs.chmodSync(source, 0o666);
      remoteDestination(undefined, mode);
      const chmod = vi.spyOn(fs, "fchmod").mockImplementation((fd, bits, done) => {
        done(Object.assign(new Error("fchmod EINVAL"), { code: "EINVAL" }));
      });
      const platform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        const move = moveFileAcrossDevices(source, destination);
        if (mode === 0o666n) {
          await move;
          expect(chmod).not.toHaveBeenCalled();
          expect(fs.existsSync(source)).toBe(false);
          expect(statSync(destination).mtimeMs).toBe(1_000_000);
        } else {
          await expect(move).rejects.toThrow("fchmod EINVAL");
          expect(chmod).toHaveBeenCalledOnce();
          expect(fs.readFileSync(source, "utf8")).toBe("content");
        }
        expect(fs.readFileSync(destination, "utf8")).toBe("content");
      } finally {
        Object.defineProperty(process, "platform", { value: platform });
      }
    },
  );

  it("compares the completed copy with the closed destination", async () => {
    remoteDestination();
    await moveFileAcrossDevices(source, destination);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(destination, "utf8")).toBe("content");
  });

  it.each(["type", "size", "time", "missing", "fstat"] as const)(
    "keeps the source when verification fails (%s)",
    async (change) => {
      if (change === "fstat") fs.truncateSync(source);
      const content = fs.readFileSync(source, "utf8");
      remoteDestination(change);
      const move = moveFileAcrossDevices(source, destination);
      await expect(move).rejects.toThrow(destination);
      await expect(move).rejects.toThrow(/cleanup/i);
      if (change === "fstat") await expect(move).rejects.toThrow("final stat failed");
      expect(fs.readFileSync(source, "utf8")).toBe(content);
      if (change === "missing") expect(fs.existsSync(destination)).toBe(false);
      else expect(fs.readFileSync(destination, "utf8")).toBe(content);
    },
  );
});

// libuv < 1.51 on Windows reports no device for a path, so size and time are
// part of the identity there, and both change as the copy is written.
it.each(["identified", "replaced", "no inode", "failed refresh"])(
  "cleans up a partly written copy without a path device (%s)",
  async (kind) => {
    const content = "x".repeat(100_000);
    fs.writeFileSync(source, content);
    const sourceIno = statSync(source, { bigint: true }).ino;
    const simulate = (stats: fs.BigIntStats, fields: object) =>
      Object.assign(
        stats,
        fields,
        kind === "no inode" && stats.ino !== sourceIno ? { ino: 0n } : {},
      );
    vi.spyOn(fs, "lstatSync").mockImplementation((name) =>
      simulate(lstatSync(name, { bigint: true }), { dev: 0n }),
    );
    let failed = false;
    vi.spyOn(fs, "fstatSync").mockImplementation((fd) => {
      if (failed && kind === "failed refresh") throw new Error("refresh failed");
      return simulate(fstatSync(fd, { bigint: true }), {});
    });
    const { read } = fs;
    let written = 0;
    vi.spyOn(fs, "read").mockImplementation((...args) => {
      written = statSync(destination).size;
      if (written === 0) return read(...args);
      failed = true;
      if (kind === "replaced") {
        fs.unlinkSync(destination);
        fs.writeFileSync(destination, "other");
      }
      args.at(-1)(new Error("read failed"));
    });
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    let failure: unknown;
    try {
      await moveFileAcrossDevices(source, destination);
    } catch (error) {
      failure = error;
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
    expect(written).toBe(64 * 1024);
    expect(String(failure)).toContain("read failed");
    expect(String(failure)).not.toContain("refresh failed");
    expect(fs.readFileSync(source, "utf8")).toBe(content);
    if (kind === "identified") {
      expect(fs.existsSync(destination)).toBe(false);
    } else {
      expect(String(failure)).toContain("could not verify ownership");
      expect(String(failure)).toContain(destination);
      expect(fs.readFileSync(destination, "utf8")).toBe(
        kind === "replaced" ? "other" : content.slice(0, written),
      );
    }
  },
);

it.each(["known", "unknown", "replaced", "lookalike", "busy"])(
  "cleans up a failed copy only with reliable ownership (%s)",
  async (kind) => {
    fs.writeFileSync(source, "content");
    if (kind === "unknown" || kind === "lookalike") remoteDestination();
    vi.spyOn(fs, "read").mockImplementationOnce(() => {
      fs.writeFileSync(destination, "con");
      fs.utimesSync(destination, 1000, 1000);
      if (kind === "replaced" || kind === "lookalike") {
        fs.unlinkSync(destination);
        fs.writeFileSync(destination, "new");
        fs.utimesSync(destination, 1000, 1000);
      }
      throw new Error("read failed");
    });
    if (kind === "busy") {
      vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
        throw new Error("busy");
      });
    }
    const copy = copyFileInDirectory(source, destination);
    await expect(copy).rejects.toThrow("read failed");
    expect(fs.readFileSync(source, "utf8")).toBe("content");
    if (kind === "known") {
      expect(fs.existsSync(destination)).toBe(false);
    } else {
      await expect(copy).rejects.toThrow(destination);
      await expect(copy).rejects.toThrow(/cleanup/i);
      if (kind === "busy") await expect(copy).rejects.toThrow("busy");
      const replaced = kind === "replaced" || kind === "lookalike";
      expect(fs.readFileSync(destination, "utf8")).toBe(replaced ? "new" : "con");
    }
  },
);
