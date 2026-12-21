// Modified for Zen Storage from the MCP filesystem server 2.5.0.
// Protocol-level tests for delete_file and delete_directory (#5723), driven
// through a real SDK Client in both protocol eras. Deleting destroys data, so
// most of this file is about what must not be deleted: without a confirmation,
// with one given for something else, outside the allowed directories, in a
// read-only directory, through a symlink, or from a directory that still holds
// something. Every refusal is checked against the disk, not only the result.

import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type ClientCapabilities,
  type ElicitResult,
} from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { RunningHttpServer } from "../http.js";
import { main, parseArgs } from "../index.js";
import { deleteEntry, findDeletable } from "../lib.js";
import { removeEntryInDirectory } from "../pinned-directory.js";
import {
  NO_READ_ONLY_DIRECTORIES,
  resolveReadOnlyDirectories,
} from "../read-only-directories.js";
import { createServer, type ServerOptions } from "../server.js";
import { call, makeTempDir, quietStderr, textOf } from "./helpers.js";

const ERAS = [
  ["2026-07-28", "auto"],
  ["2025-11-25", "legacy"],
] as const;
type Mode = (typeof ERAS)[number][1];

const CONFIRM: ElicitResult = { action: "accept", content: { confirm: true } };
// Creating a symlink needs a privilege on Windows, and it has no FIFOs.
const onWindows = process.platform === "win32";

let dir: string;
let outside: string;
let file: string;
let empty: string;
let stderr: ReturnType<typeof quietStderr>;
let closers: Array<() => Promise<void>>;

beforeEach(async () => {
  stderr = quietStderr();
  dir = await makeTempDir("mcp-fs-delete-");
  outside = await makeTempDir("mcp-fs-delete-outside-");
  file = path.join(dir, "notes.txt");
  empty = path.join(dir, "empty");
  await fs.writeFile(file, "notes");
  await fs.mkdir(empty);
  closers = [];
});

afterEach(async () => {
  for (const close of closers.reverse()) await close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

interface Session {
  client: Client;
  /** The questions the user was asked, in order. */
  asked: string[];
}

/** What a session's user does with each question. */
type Answer = () => ElicitResult | Promise<ElicitResult>;

/** A client declaring form elicitation whose user answers with `answer`. */
function answering(mode: Mode, answer: Answer): Session {
  const client = new Client(
    { name: "fs-delete-test", version: "0.0.0" },
    { capabilities: { elicitation: {} }, versionNegotiation: { mode } },
  );
  const asked: string[] = [];
  client.setRequestHandler("elicitation/create", async (request) => {
    asked.push(request.params.message);
    return answer();
  });
  return { client, asked };
}

/** Connect `client` to a server for `dir`, served as main() serves stdio. */
async function attach(
  client: Client,
  options: ServerOptions = {},
  directories: string[] = [dir],
): Promise<void> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const handle = serveStdio(
    ({ era }) => createServer(directories, { ...options, era }),
    { transport: serverTransport },
  );
  await client.connect(clientTransport);
  closers.push(
    () => handle.close(),
    () => client.close(),
  );
}

/** A session whose user answers every question with `answer`. */
async function session(
  mode: Mode,
  answer: Answer = () => CONFIRM,
  options: ServerOptions = {},
  directories?: string[],
): Promise<Session> {
  const made = answering(mode, answer);
  await attach(made.client, options, directories);
  return made;
}

/** A client that declares `capabilities` and can answer nothing. */
async function silentClient(
  mode: Mode,
  capabilities: ClientCapabilities,
  options: ServerOptions = {},
): Promise<Client> {
  const client = new Client(
    { name: "fs-delete-silent", version: "0.0.0" },
    { capabilities, versionNegotiation: { mode } },
  );
  await attach(client, options);
  return client;
}

function expectError(result: CallToolResult, message: string | RegExp): void {
  expect(result.isError).toBe(true);
  expect(textOf(result)).toMatch(message);
}

/** A path as the question shows it: backslashes doubled (Windows), quoted. */
const shown = (p: string) => `"${p.replaceAll("\\", "\\\\")}"`;

const exists = (p: string) => fsSync.lstatSync(p, { throwIfNoEntry: false });

describe.each(ERAS)("the delete tools on %s", (_label, mode) => {
  it("skips prompts but still checks paths and recursion", async () => {
    const protectedFile = path.join(outside, "keep.txt");
    await fs.writeFile(protectedFile, "keep");
    const { client, asked } = await session(mode, () => ({ action: "decline" }), {
      confirmDelete: false,
    });
    const { tools } = await client.listTools();
    for (const name of ["delete_file", "delete_directory"]) {
      const tool = tools.find((tool) => tool.name === name);
      expect(tool?.description).toContain("without asking for confirmation");
      expect(tool?.annotations?.destructiveHint).toBe(true);
    }
    const result = await call(client, "delete_file", { path: protectedFile });
    expect(result.isError).toBe(true);
    expect(await fs.readFile(protectedFile, "utf8")).toBe("keep");
    await fs.writeFile(path.join(empty, "child"), "test");
    expectError(
      await call(client, "delete_directory", { path: empty }),
      /not empty/,
    );
    await call(client, "delete_directory", { path: empty, recursive: true });
    await call(client, "delete_file", { path: file });
    expect(asked).toEqual([]);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("delete_file asks, naming the path, and deletes on confirmation", async () => {
    const { client, asked } = await session(mode);
    const result = await call(client, "delete_file", { path: file });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      content: `Successfully deleted file ${file}`,
    });
    expect(asked).toEqual([
      `Delete the file ${shown(file)}? This cannot be undone.`,
    ]);
    expect(await fs.readdir(dir)).toEqual(["empty"]);
  });

  it("confirms recursive deletion explicitly and removes a populated tree", async () => {
    const { client, asked } = await session(mode);
    const nested = path.join(empty, "nested");
    await fs.mkdir(nested);
    await fs.writeFile(path.join(nested, ".hidden"), "example");
    if (!onWindows) await fs.symlink(file, path.join(nested, "link"));
    const result = await call(client, "delete_directory", {
      path: empty,
      recursive: true,
    });
    expect(result.isError).toBeFalsy();
    expect(asked).toEqual([
      `Delete the directory and ALL its contents recursively at ${shown(empty)}? This cannot be undone.`,
    ]);
    expect(exists(empty)).toBeUndefined();
    expect(await fs.readFile(file, "utf8")).toBe("notes");
  });

  it("leaves a populated tree unchanged on decline", async () => {
    const { client } = await session(mode, () => ({ action: "decline" }));
    const inside = path.join(empty, "notes");
    await fs.writeFile(inside, "keep");
    expectError(
      await call(client, "delete_directory", { path: empty, recursive: true }),
      /declined/,
    );
    expect(await fs.readFile(inside, "utf8")).toBe("keep");
  });

  it("refuses recursive deletion above another allowed root", async () => {
    const root = path.join(empty, "nested");
    await fs.mkdir(root);
    const { client, asked } = await session(mode, () => CONFIRM, {}, [
      dir,
      root,
    ]);
    expectError(
      await call(client, "delete_directory", { path: empty, recursive: true }),
      /allowed directory/,
    );
    expect(asked).toEqual([]);
    expect(exists(root)).toBeDefined();
  });

  it("refuses recursive deletion above a read-only directory", async () => {
    const root = path.join(empty, "protected");
    await fs.mkdir(root);
    const readOnlyDirectories = await resolveReadOnlyDirectories([root]);
    closers.push(() => readOnlyDirectories.close());
    const { client, asked } = await session(mode, () => CONFIRM, {
      readOnlyDirectories,
    });
    expectError(
      await call(client, "delete_directory", { path: empty, recursive: true }),
      /read-only directory/,
    );
    expect(asked).toEqual([]);
    expect(exists(root)).toBeDefined();
  });

  it("delete_directory asks, and deletes an empty directory", async () => {
    const { client, asked } = await session(mode);
    const result = await call(client, "delete_directory", { path: empty });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(`Successfully deleted directory ${empty}`);
    expect(asked).toEqual([
      `Delete the empty directory ${shown(empty)}? This cannot be undone.`,
    ]);
    expect(await fs.readdir(dir)).toEqual(["notes.txt"]);
  });

  it.each<[string, ElicitResult, RegExp]>([
    ["declines", { action: "decline" }, /the user declined/],
    ["cancels", { action: "cancel" }, /the user cancelled/],
    [
      "accepts without confirming",
      { action: "accept", content: { confirm: false } },
      /the user did not confirm/,
    ],
  ])("deletes nothing when the user %s", async (_what, answer, message) => {
    const { client, asked } = await session(mode, () => answer);
    for (const [name, target] of [
      ["delete_file", file],
      ["delete_directory", empty],
    ]) {
      const result = await call(client, name, { path: target });
      expectError(result, /^Nothing was deleted: /);
      expectError(result, message);
      expect(exists(target)).toBeDefined();
    }
    expect(asked).toHaveLength(2);
  });

  it.each<[string, ClientCapabilities]>([
    ["declares no elicitation", {}],
    ["declares only URL elicitation", { elicitation: { url: {} } }],
  ])(
    "refuses, naming the flag, when the client %s",
    async (_what, capabilities) => {
      const client = await silentClient(mode, capabilities);
      for (const [name, target] of [
        ["delete_file", file],
        ["delete_directory", empty],
      ]) {
        const result = await call(client, name, { path: target });
        expectError(result, /the server cannot ask for it/);
        expectError(result, /--allow-unconfirmed-delete/);
        expect(exists(target)).toBeDefined();
      }
    },
  );

  it("deletes unasked for such a client when the operator allowed it", async () => {
    const client = await silentClient(
      mode,
      {},
      { allowUnconfirmedDelete: true },
    );
    await call(client, "delete_file", { path: file });
    await call(client, "delete_directory", { path: empty });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("still asks a client that can be asked when the operator allowed it", async () => {
    const { client, asked } = await session(
      mode,
      () => ({ action: "decline" }),
      { allowUnconfirmedDelete: true },
    );
    expectError(
      await call(client, "delete_file", { path: file }),
      /the user declined/,
    );
    expect(asked).toHaveLength(1);
    expect(exists(file)).toBeDefined();
  });

  it("refuses a directory that holds anything, without asking", async () => {
    const { client, asked } = await session(mode);
    await fs.writeFile(path.join(empty, ".hidden"), "");
    expectError(
      await call(client, "delete_directory", { path: empty }),
      /directory is not empty/,
    );
    expect(asked).toEqual([]);
    expect(await fs.readdir(empty)).toEqual([".hidden"]);
  });

  it("refuses a directory filled while the user was being asked", async () => {
    const { client } = await session(mode, async () => {
      await fs.writeFile(path.join(empty, "new.txt"), "new");
      return CONFIRM;
    });
    expectError(
      await call(client, "delete_directory", { path: empty }),
      /directory is not empty/,
    );
    expect(await fs.readdir(empty)).toEqual(["new.txt"]);
  });

  it("refuses a file replaced while the user was being asked", async () => {
    const { client } = await session(mode, async () => {
      await fs.writeFile(`${file}.new`, "another file");
      await fs.rename(`${file}.new`, file);
      return CONFIRM;
    });
    expectError(
      await call(client, "delete_file", { path: file }),
      /is not the entry the user was asked about/,
    );
    expect(await fs.readFile(file, "utf-8")).toBe("another file");
  });

  it.skipIf(onWindows)(
    "refuses when a directory on the path was swapped for a link while the user was being asked",
    async () => {
      const work = path.join(dir, "work");
      const other = path.join(dir, "other");
      for (const parent of [work, other]) {
        await fs.mkdir(parent);
        await fs.writeFile(path.join(parent, "a.txt"), parent);
      }
      const { client } = await session(mode, async () => {
        await fs.rename(work, `${work}.away`);
        await fs.symlink(other, work);
        return CONFIRM;
      });
      // The link leads to another allowed file, so validation passes: only
      // the tie between the answer and the entry refuses it.
      expectError(
        await call(client, "delete_file", { path: path.join(work, "a.txt") }),
        /is not the entry the user was asked about/,
      );
      expect(exists(path.join(other, "a.txt"))).toBeDefined();
      expect(exists(path.join(`${work}.away`, "a.txt"))).toBeDefined();
    },
  );

  it("refuses an allowed directory itself, and one nested in another", async () => {
    const { client, asked } = await session(mode, undefined, {}, [
      outside,
      dir,
      empty,
    ]);
    for (const target of [outside, empty, path.join(empty, ".")]) {
      expectError(
        await call(client, "delete_directory", { path: target }),
        /is an allowed directory of this server/,
      );
    }
    expect(asked).toEqual([]);
    expect(exists(outside)).toBeDefined();
    expect(exists(empty)).toBeDefined();
  });

  it("refuses the wrong kind of entry, a missing one, and a path outside", async () => {
    const { client, asked } = await session(mode);
    const secret = path.join(outside, "secret.txt");
    await fs.writeFile(secret, "secret");
    for (const [name, target, message] of [
      ["delete_file", empty, /is a directory/],
      ["delete_directory", file, /not a directory/],
      ["delete_file", path.join(dir, "missing.txt"), /ENOENT/],
      ["delete_directory", path.join(dir, "missing"), /ENOENT/],
      ["delete_file", secret, /^Access denied/],
      ["delete_directory", outside, /^Access denied/],
    ] as const) {
      expectError(await call(client, name, { path: target }), message);
    }
    expect(asked).toEqual([]);
    expect(exists(empty)).toBeDefined();
    expect(exists(file)).toBeDefined();
    expect(exists(secret)).toBeDefined();
  });

  it("refuses everything in a read-only directory, and the directory itself", async () => {
    const readOnlyDirectories = await resolveReadOnlyDirectories([empty]);
    closers.push(() => readOnlyDirectories.close());
    const { client, asked } = await session(mode, undefined, {
      readOnlyDirectories,
      allowUnconfirmedDelete: true,
    });
    expectError(
      await call(client, "delete_directory", { path: empty }),
      /^Access denied - read-only directory/,
    );
    const inside = path.join(empty, "keep.txt");
    const below = path.join(empty, "sub");
    await fs.writeFile(inside, "keep");
    await fs.mkdir(below);
    expectError(
      await call(client, "delete_file", { path: inside }),
      /^Access denied - read-only directory/,
    );
    expectError(
      await call(client, "delete_directory", { path: below }),
      /^Access denied - read-only directory/,
    );
    expect(asked).toEqual([]);
    expect((await fs.readdir(empty)).sort()).toEqual(["keep.txt", "sub"]);
  });

  it.skipIf(onWindows)(
    "refuses a symlink, wherever it leads, and keeps its target",
    async () => {
      const { client, asked } = await session(mode);
      const secret = path.join(outside, "secret.txt");
      await fs.writeFile(secret, "secret");
      const links: Array<[string, string, string]> = [
        ["delete_file", "to-file", file],
        ["delete_file", "to-outside-file", secret],
        ["delete_file", "dangling", path.join(dir, "missing")],
        ["delete_directory", "to-directory", empty],
        ["delete_directory", "to-outside-directory", outside],
      ];
      for (const [name, link, target] of links) {
        const at = path.join(dir, link);
        await fs.symlink(target, at);
        const result = await call(client, name, { path: at });
        expectError(result, /is a symbolic link/);
        // Where the link leads is not the client's to learn.
        expect(textOf(result)).not.toContain(target);
        expect(exists(at)?.isSymbolicLink()).toBe(true);
      }
      expect(asked).toEqual([]);
      for (const target of [file, secret, empty, outside]) {
        expect(exists(target)).toBeDefined();
      }
    },
  );

  it.skipIf(onWindows)(
    "asks about the real path when a link is higher up it",
    async () => {
      await fs.writeFile(path.join(empty, "a.txt"), "a");
      await fs.symlink(empty, path.join(dir, "link"));
      const { client, asked } = await session(mode);
      const result = await call(client, "delete_file", {
        path: path.join(dir, "link", "a.txt"),
      });
      expect(result.isError).toBeFalsy();
      expect(asked[0]).toContain(shown(path.join(empty, "a.txt")));
      expect(await fs.readdir(empty)).toEqual([]);
    },
  );

  it.skipIf(onWindows)("refuses a FIFO", async () => {
    const fifo = path.join(dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    const { client } = await session(mode);
    expectError(
      await call(client, "delete_file", { path: fifo }),
      /not a regular file/,
    );
    expect(exists(fifo)).toBeDefined();
  });

  it.skipIf(onWindows)(
    "escapes a name that would rewrite the question, and shows no two alike",
    async () => {
      // The second name spells out what the first one's escapes look like.
      const names = [
        'a\nDelete "nothing"‮.txt',
        'a\\u{a}Delete "nothing"\\u{202e}.txt',
      ];
      const { client, asked } = await session(mode, () => ({
        action: "decline",
      }));
      for (const name of names) {
        await fs.writeFile(path.join(dir, name), "");
        await call(client, "delete_file", { path: path.join(dir, name) });
      }
      const inQuestion = [
        String.raw`a\u{a}Delete \"nothing\"\u{202e}.txt`,
        String.raw`a\\u{a}Delete \"nothing\"\\u{202e}.txt`,
      ];
      expect(asked).toEqual(
        inQuestion.map(
          (name) => `Delete the file "${dir}/${name}"? This cannot be undone.`,
        ),
      );
    },
  );

  it("are withheld by --read-only, whatever the other options", async () => {
    const { client } = await session(mode, undefined, {
      readOnly: true,
      allowUnconfirmedDelete: true,
    });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain("delete_file");
    expect(names).not.toContain("delete_directory");
  });
});

describe("over Streamable HTTP", () => {
  const saved = { HOST: process.env.HOST, PORT: process.env.PORT };

  beforeEach(() => {
    process.env.HOST = "127.0.0.1";
    process.env.PORT = "0";
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function start(...args: string[]): Promise<string> {
    const running = (await main([
      "--transport",
      "streamable-http",
      ...args,
      dir,
    ])) as RunningHttpServer;
    closers.push(() => running.close());
    return running.url;
  }

  async function connectTo(url: string, made: Session): Promise<Session> {
    await made.client.connect(new StreamableHTTPClientTransport(new URL(url)));
    closers.push(() => made.client.close());
    return made;
  }

  /** A raw 2026-07-28 tools/call with `params` beside the name and arguments. */
  async function rawCall(
    url: string,
    name: string,
    target: string,
    params: Record<string, unknown> = {},
    capabilities: ClientCapabilities = { elicitation: {} },
  ) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: { path: target },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "raw", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": capabilities,
          },
          ...params,
        },
      }),
    });
    const body = await response.text();
    const json = body.startsWith("{")
      ? body
      : body.slice(body.indexOf("data: ") + "data: ".length).split("\n")[0];
    return JSON.parse(json) as {
      result?: CallToolResult & { resultType: string; requestState?: string };
      error?: { code: number };
    };
  }

  const accepted = { inputResponses: { confirm: CONFIRM } };

  it.each(["{}", '{"confirmDelete":true}'])(
    "keeps confirmation enabled for %s",
    async (settings) => {
      const config = path.join(outside, "settings.json");
      await fs.writeFile(config, settings);
      const { client, asked } = await connectTo(
        await start("--config", config),
        answering("auto", () => ({ action: "decline" })),
      );
      expectError(await call(client, "delete_file", { path: file }), /declined/);
      expect(asked).toHaveLength(1);
      expect(exists(file)).toBeDefined();
    },
  );

  it("reads config once and respects read-only directories", async () => {
    const config = path.join(outside, "settings.json");
    await fs.writeFile(config, '{"confirmDelete":false}');
    const url = await start(`--config=${config}`, "--read-only-dir", empty);
    await fs.writeFile(config, "{}");
    const { client, asked } = await connectTo(
      url,
      answering("auto", () => CONFIRM),
    );
    const protectedFile = path.join(empty, "keep");
    await fs.writeFile(protectedFile, "test");
    expectError(
      await call(client, "delete_file", { path: protectedFile }),
      /read-only/i,
    );
    await call(client, "delete_file", { path: file });
    expect(asked).toEqual([]);
    expect(exists(file)).toBeUndefined();
    expect(exists(protectedFile)).toBeDefined();
  });

  it("asks and deletes on 2026-07-28, though each round is a new server", async () => {
    const { client, asked } = await connectTo(
      await start(),
      answering("auto", () => CONFIRM),
    );
    const result = await call(client, "delete_file", { path: file });
    expect(result.isError).toBeFalsy();
    expect(asked).toHaveLength(1);
    expect(exists(file)).toBeUndefined();
  });

  it("refuses a 2025-era client, which cannot be asked over HTTP", async () => {
    const { client, asked } = await connectTo(
      await start(),
      answering("legacy", () => CONFIRM),
    );
    expectError(
      await call(client, "delete_file", { path: file }),
      /a 2025-era client over HTTP/,
    );
    expect(asked).toEqual([]);
    expect(exists(file)).toBeDefined();
  });

  it("deletes for a 2025-era client with --allow-unconfirmed-delete", async () => {
    const { client } = await connectTo(
      await start("--allow-unconfirmed-delete"),
      answering("legacy", () => CONFIRM),
    );
    await call(client, "delete_file", { path: file });
    expect(exists(file)).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringMatching(/^Unconfirmed deletion allowed/),
    );
  });

  it.each(["delete_file", "delete_directory"])(
    "%s honours a reply even when the client drops form support",
    async (name) => {
      const url = await start("--allow-unconfirmed-delete");
      const target = name === "delete_file" ? file : empty;
      const other = path.join(dir, "other");
      if (name === "delete_file") await fs.writeFile(other, "keep");
      else await fs.mkdir(other);

      for (const [response, retryPath, message] of [
        [{ action: "decline" }, target, /declined/],
        [{ action: "cancel" }, target, /cancelled/],
        [
          { action: "accept", content: { confirm: false } },
          target,
          /did not confirm/,
        ],
        [CONFIRM, other, /is not the entry/],
        [undefined, target, /cannot ask/],
      ] as const) {
        const first = await rawCall(url, name, target);
        expect(first.result?.resultType).toBe("input_required");
        const reply = {
          requestState: first.result?.requestState,
          inputResponses: { confirm: response },
        };
        const { result } = await rawCall(url, name, retryPath, reply, {});
        if (!result) throw new Error("Missing tool result");
        expectError(result, message);
        expect(exists(target)).toBeDefined();
        expect(exists(other)).toBeDefined();
      }

      // A valid answer needs no fallback, even without the flag.
      const strictUrl = await start();
      const first = await rawCall(strictUrl, name, target);
      const reply = { requestState: first.result?.requestState, ...accepted };
      const { result } = await rawCall(strictUrl, name, target, reply, {});
      expect(result?.isError).toBeFalsy();
      expect(exists(target)).toBeUndefined();
      expect(exists(other)).toBeDefined();
    },
  );

  it("asks anyway when a call arrives with an answer to no question", async () => {
    const { result } = await rawCall(
      await start(),
      "delete_file",
      file,
      accepted,
    );
    expect(result).toMatchObject({
      resultType: "input_required",
      inputRequests: { confirm: { method: "elicitation/create" } },
      requestState: expect.any(String),
    });
    expect(exists(file)).toBeDefined();
  });

  it("asks again when the question comes back unanswered", async () => {
    const url = await start();
    const first = await rawCall(url, "delete_file", file);
    const { result } = await rawCall(url, "delete_file", file, {
      requestState: first.result?.requestState,
      inputResponses: {},
    });
    expect(result?.resultType).toBe("input_required");
    expect(exists(file)).toBeDefined();
  });

  it("cannot upgrade an empty-directory confirmation to recursive deletion", async () => {
    const url = await start();
    const first = await rawCall(url, "delete_directory", empty);
    const inside = path.join(empty, "new.txt");
    await fs.writeFile(inside, "keep");
    const { result } = await rawCall(url, "delete_directory", empty, {
      ...accepted,
      requestState: first.result?.requestState,
      arguments: { path: empty, recursive: true },
    });
    expectError(result as CallToolResult, /is not the entry/);
    expect(await fs.readFile(inside, "utf8")).toBe("keep");
  });

  it("refuses a confirmation given for another path", async () => {
    const other = path.join(dir, "other.txt");
    await fs.writeFile(other, "other");
    const url = await start();
    const first = await rawCall(url, "delete_file", file);
    const { result } = await rawCall(url, "delete_file", other, {
      requestState: first.result?.requestState,
      ...accepted,
    });
    expectError(
      result as CallToolResult,
      /is not the entry the user was asked about/,
    );
    expect(exists(other)).toBeDefined();
    expect(exists(file)).toBeDefined();
  });

  it("counts a confirmation once, even for the same file come back", async () => {
    // Another hard link keeps the inode and its creation time, so putting it
    // back at the path makes it the very entry the user was asked about.
    const other = path.join(dir, "other-name.txt");
    await fs.link(file, other);
    const url = await start();
    const first = await rawCall(url, "delete_file", file);
    const answer = {
      requestState: first.result?.requestState,
      ...accepted,
    };
    expect(
      (await rawCall(url, "delete_file", file, answer)).result?.isError,
    ).toBeFalsy();
    expect(exists(file)).toBeUndefined();
    await fs.link(other, file);
    expectError(
      (await rawCall(url, "delete_file", file, answer))
        .result as CallToolResult,
      /was already answered once/,
    );
    expect(exists(file)).toBeDefined();
  });

  it("spends a confirmation whose delete was refused", async () => {
    const url = await start();
    const first = await rawCall(url, "delete_directory", empty);
    const answer = {
      requestState: first.result?.requestState,
      ...accepted,
    };
    const inside = path.join(empty, "new.txt");
    await fs.writeFile(inside, "");
    const filled = await rawCall(url, "delete_directory", empty, answer);
    expectError(filled.result as CallToolResult, /is not empty/);
    // The same directory, empty again: the user is to be asked again.
    await fs.rm(inside);
    const later = await rawCall(url, "delete_directory", empty, answer);
    expectError(later.result as CallToolResult, /was already answered once/);
    expect(exists(empty)).toBeDefined();
  });

  it("refuses a tampered or expired state with -32602", async () => {
    const url = await start();
    const first = await rawCall(url, "delete_file", file);
    const requestState = first.result?.requestState ?? "";
    for (const forged of [
      "forged",
      // The first character of the payload, changed.
      requestState.replace(/^v1\../, "v1.A"),
    ]) {
      const { error } = await rawCall(url, "delete_file", file, {
        requestState: forged,
        ...accepted,
      });
      expect(error).toMatchObject({ code: -32602 });
    }
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 601_000 });
    const { error } = await rawCall(url, "delete_file", file, {
      requestState,
      ...accepted,
    });
    expect(error).toMatchObject({ code: -32602 });
    expect(exists(file)).toBeDefined();
  });

  it("forgets an answered question once its state has expired", async () => {
    const decline = { inputResponses: { confirm: { action: "decline" } } };
    const url = await start();
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = await rawCall(url, "delete_file", file);
    const { requestState } = first.result ?? {};
    const answer = { requestState, ...decline };
    await rawCall(url, "delete_file", file, answer);
    // Still remembered at the last moment the state verifies, when another
    // answer arrives.
    vi.setSystemTime(Date.now() + 599_000);
    const again = await rawCall(url, "delete_file", file, answer);
    expectError(again.result as CallToolResult, /was already answered once/);
    // Past it, the signature check refuses the state, so nothing need be kept.
    vi.setSystemTime(Date.now() + 5_000);
    const late = await rawCall(url, "delete_file", file, answer);
    expect(late.error).toMatchObject({ code: -32602 });
    const next = await rawCall(url, "delete_file", file);
    const { result } = await rawCall(url, "delete_file", file, {
      requestState: next.result?.requestState,
      ...decline,
    });
    expectError(result as CallToolResult, /the user declined/);
  });
});

describe.each(["file", "directory"] as const)("a %s with no inode", (kind) => {
  let target: string;
  let metadata: { size: bigint; mtimeNs: bigint };

  beforeEach(async () => {
    target = kind === "file" ? file : empty;
    const { size, mtimeNs } = await fs.lstat(target, { bigint: true });
    metadata = { size, mtimeNs };
    const identity = { dev: 2817875038n, ino: 0n, birthtimeNs: 0n };
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (name, options) => {
      const stats = await lstat(name, options);
      if (name === target && options?.bigint) {
        Object.assign(stats, identity, metadata);
      }
      return stats;
    });
    const lstatSync = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((name, options) => {
      const stats = lstatSync(name, options);
      if (name === path.basename(target) && options?.bigint && stats) {
        Object.assign(stats, identity, metadata);
      }
      return stats;
    });
  });

  it.each(["size", "mtimeNs"] as const)(
    "requires fresh approval if %s changes during the question",
    async (field) => {
      const { client, asked } = await session("auto", () => {
        if (asked.length === 1) metadata[field]++;
        return CONFIRM;
      });
      const remove = () => call(client, `delete_${kind}`, { path: target });
      expectError(await remove(), /is not the entry/);
      expect(exists(target)).toBeDefined();
      expect((await remove()).isError).toBeFalsy();
      expect(asked).toHaveLength(2);
      expect(exists(target)).toBeUndefined();
    },
  );

  it.each(["size", "mtimeNs"] as const)(
    "refuses a %s change after revalidation",
    async (field) => {
      const entry = await findDeletable(target, kind, [dir]);
      metadata[field]++;
      await expect(deleteEntry(entry)).rejects.toThrow(/after it was checked/);
      expect(exists(target)).toBeDefined();
    },
  );
});

// Some Windows network filesystems (SSHFS-Win) discard the error of a failed
// delete, and answer a refused one by listing the directory as empty.
describe("where the system can report a delete it did not make", () => {
  const { platform } = process;
  const as = (value: string) =>
    Object.defineProperty(process, "platform", { value });
  const CASES = [
    ["file", false, "unlinkSync"],
    ["directory", false, "rmdirSync"],
    ["directory", true, "rmSync"],
  ] as const;
  let tree: string;

  beforeEach(async () => {
    tree = path.join(dir, "tree");
    await fs.mkdir(path.join(tree, "a", "b"), { recursive: true });
    await fs.writeFile(path.join(tree, "a", "b", "c.txt"), "c");
  });

  afterEach(() => as(platform));

  const entryFor = (kind: "file" | "directory", recursive: boolean) =>
    findDeletable(
      kind === "file" ? file : recursive ? tree : empty,
      kind,
      [dir],
      NO_READ_ONLY_DIRECTORIES,
      recursive,
    );

  it.each(CASES)(
    "reports a %s (recursive: %s) that is still there, without trying again",
    async (kind, recursive, remove) => {
      const entry = await entryFor(kind, recursive);
      const removal = vi.spyOn(fsSync, remove).mockImplementation(() => {});
      as("win32");
      const failure = await deleteEntry(entry).catch((error) => error);
      expect(failure.message).toContain(
        `Deletion failed: ${entry.path} still exists`,
      );
      expect(failure.message.includes("may have been deleted")).toBe(recursive);
      expect(removal).toHaveBeenCalledOnce();
      expect(exists(entry.path)).toBeDefined();
    },
  );

  it.each(CASES)(
    "reports a %s (recursive: %s) whose removal cannot be verified",
    async (kind, recursive, remove) => {
      const entry = await entryFor(kind, recursive);
      const real = fsSync[remove] as (...args: unknown[]) => void;
      vi.spyOn(fsSync, remove).mockImplementation((...args: unknown[]) => {
        real(...args);
        vi.spyOn(fsSync, "lstatSync").mockImplementationOnce(() => {
          throw Object.assign(new Error("EPERM: lstat"), { code: "EPERM" });
        });
      });
      as("win32");
      const failure = await deleteEntry(entry).catch((error) => error);
      expect(failure.message).toContain(
        `Deletion could not be verified: ${entry.path} (EPERM)`,
      );
      expect(failure.message.includes("may have been deleted")).toBe(recursive);
    },
  );

  it.each(CASES)(
    "deletes a %s (recursive: %s) and finds it gone",
    async (kind, recursive) => {
      const entry = await entryFor(kind, recursive);
      as("win32");
      await deleteEntry(entry);
      expect(exists(entry.path)).toBeUndefined();
    },
  );

  it("mentions a partial delete when the removal itself fails", async () => {
    const entry = await entryFor("directory", true);
    vi.spyOn(fsSync, "rmSync").mockImplementation(() => {
      throw Object.assign(new Error("ENOTEMPTY: rm"), { code: "ENOTEMPTY" });
    });
    as("win32");
    await expect(deleteEntry(entry)).rejects.toThrow(
      /^ENOTEMPTY: rm\. Some of its contents may have been deleted/,
    );
  });

  it("lists a tree first, which such a filesystem needs to remove it", async () => {
    const entry = await entryFor("directory", true);
    let listed = false;
    const { readdirSync, rmSync } = fsSync;
    vi.spyOn(fsSync, "readdirSync").mockImplementation(((p: string) => {
      listed ||= path.resolve(p) === tree;
      return readdirSync(p);
    }) as typeof fsSync.readdirSync);
    vi.spyOn(fsSync, "rmSync").mockImplementation((p, options) => {
      if (listed) rmSync(p, options);
    });
    as("win32");
    await deleteEntry(entry);
    expect(exists(tree)).toBeUndefined();
  });

  it("leaves a listing that fails for the removal to settle", async () => {
    const entry = await entryFor("directory", true);
    vi.spyOn(fsSync, "readdirSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    });
    as("win32");
    await deleteEntry(entry);
    expect(exists(tree)).toBeUndefined();
  });

  it("does not list an entry that fails the first check", async () => {
    const entry = await entryFor("directory", true);
    await fs.rename(tree, `${tree}.away`);
    await fs.mkdir(tree);
    const list = vi.spyOn(fsSync, "readdirSync");
    as("win32");
    await expect(deleteEntry(entry)).rejects.toThrow(/after it was checked/);
    expect(list).not.toHaveBeenCalled();
  });

  it("refuses a tree replaced while it was being listed", async () => {
    const entry = await entryFor("directory", true);
    vi.spyOn(fsSync, "readdirSync").mockImplementationOnce(() => {
      fsSync.renameSync(tree, `${tree}.away`);
      fsSync.mkdirSync(tree);
      fsSync.writeFileSync(path.join(tree, "other.txt"), "other");
      return [];
    });
    const removal = vi.spyOn(fsSync, "rmSync");
    as("win32");
    await expect(deleteEntry(entry)).rejects.toThrow(/after it was checked/);
    expect(removal).not.toHaveBeenCalled();
    expect(exists(path.join(tree, "other.txt"))).toBeDefined();
    expect(exists(path.join(`${tree}.away`, "a", "b", "c.txt"))).toBeDefined();
  });

  it("checks read-only directories again after listing", async () => {
    const { identity } = await entryFor("directory", true);
    const readOnly = new Map<string, string>();
    vi.spyOn(fsSync, "readdirSync").mockImplementationOnce(() => {
      readOnly.set(`${identity.dev}:${identity.ino}`, tree);
      return [];
    });
    as("win32");
    expect(() =>
      removeEntryInDirectory(tree, "directory", identity, readOnly, true),
    ).toThrow(/^Access denied - read-only directory/);
    expect(exists(path.join(tree, "a", "b", "c.txt"))).toBeDefined();
  });

  it("neither lists nor looks again on other platforms", async () => {
    const entry = await entryFor("directory", true);
    const list = vi.spyOn(fsSync, "readdirSync");
    const { rmSync } = fsSync;
    vi.spyOn(fsSync, "rmSync").mockImplementation((p, options) => {
      rmSync(p, options);
      // Another process may take the name at once.
      fsSync.mkdirSync(p);
    });
    as("linux");
    await deleteEntry(entry);
    expect(list).not.toHaveBeenCalled();
  });
});

describe("between the check and the delete", () => {
  it.skipIf(onWindows)(
    "refuses a link that takes the file's place during validation",
    async () => {
      // Swapped right after the walk saw a regular file there.
      const target = path.join(dir, "target.txt");
      await fs.writeFile(target, "target");
      const realLstat = fs.lstat.bind(fs);
      let swapped = false;
      vi.spyOn(fs, "lstat").mockImplementation((async (
        p: string,
        options?: { bigint: true },
      ) => {
        const stats = await realLstat(p, options);
        if (!swapped && p === file) {
          swapped = true;
          fsSync.rmSync(file);
          fsSync.symlinkSync(target, file);
        }
        return stats;
      }) as typeof fs.lstat);
      await expect(findDeletable(file, "file", [dir])).rejects.toThrow(
        `not a regular file: ${file}`,
      );
      expect(swapped).toBe(true);
      expect(exists(target)).toBeDefined();
    },
  );

  it("refuses an entry replaced, removed or turned into another kind", async () => {
    const replace: Array<() => Promise<void>> = [
      async () => {
        await fs.writeFile(`${file}.new`, "new");
        await fs.rename(`${file}.new`, file);
      },
      () => fs.rm(file),
      async () => {
        await fs.rm(file, { force: true });
        await fs.mkdir(file);
      },
    ];
    for (const change of replace) {
      const target = await findDeletable(file, "file", [dir]).catch(
        async () => {
          await fs.writeFile(file, "again");
          return findDeletable(file, "file", [dir]);
        },
      );
      await change();
      await expect(deleteEntry(target)).rejects.toThrow(
        /was removed or replaced after it was checked/,
      );
    }
    expect(exists(file)?.isDirectory()).toBe(true);
  });

  it("refuses a directory filled in between", async () => {
    const target = await findDeletable(empty, "directory", [dir]);
    await fs.writeFile(path.join(empty, "new.txt"), "");
    await expect(deleteEntry(target)).rejects.toThrow(/is not empty/);
    expect(await fs.readdir(empty)).toEqual(["new.txt"]);
  });

  it.skipIf(onWindows)(
    "never follows a parent directory swapped for a link to outside",
    async () => {
      const work = path.join(dir, "work");
      await fs.mkdir(work);
      await fs.writeFile(path.join(work, "a.txt"), "inside");
      await fs.writeFile(path.join(outside, "a.txt"), "outside");
      const target = await findDeletable(path.join(work, "a.txt"), "file", [
        dir,
      ]);
      await fs.rename(work, `${work}.away`);
      await fs.symlink(outside, work);
      await expect(deleteEntry(target)).rejects.toThrow(
        /a directory on the path changed/,
      );
      expect(exists(path.join(outside, "a.txt"))).toBeDefined();
      expect(exists(path.join(`${work}.away`, "a.txt"))).toBeDefined();
    },
  );

  it("refuses a read-only directory renamed into the place of the parent", async () => {
    const work = path.join(dir, "work");
    const reference = path.join(dir, "reference");
    for (const parent of [work, reference]) {
      await fs.mkdir(parent);
      await fs.writeFile(path.join(parent, "a.txt"), parent);
    }
    const readOnly = await resolveReadOnlyDirectories([reference]);
    closers.push(() => readOnly.close());
    const target = await findDeletable(
      path.join(work, "a.txt"),
      "file",
      [dir],
      readOnly,
    );
    await fs.rename(work, `${work}.away`);
    await fs.rename(reference, work);
    await expect(deleteEntry(target, readOnly)).rejects.toThrow(
      /^Access denied - read-only directory/,
    );
    expect(await fs.readFile(path.join(work, "a.txt"), "utf-8")).toBe(
      reference,
    );
  });

  it("refuses a read-only directory taken for the one to delete", async () => {
    // It was renamed onto the path after the read-only check and before its
    // identity was read, so the identity matches: only this check is left.
    const readOnly = await resolveReadOnlyDirectories([empty]);
    closers.push(() => readOnly.close());
    const stats = await fs.lstat(empty, { bigint: true });
    expect(() =>
      removeEntryInDirectory(empty, "directory", stats, readOnly.identities),
    ).toThrow(/^Access denied - read-only directory/);
    expect(exists(empty)).toBeDefined();
  });

  it("names the path, not the bare name, when the delete itself fails", async () => {
    const target = await findDeletable(file, "file", [dir]);
    vi.spyOn(fsSync, "unlinkSync").mockImplementation((name) => {
      throw Object.assign(
        new Error(`EPERM: operation not permitted, unlink '${String(name)}'`),
        { code: "EPERM", path: String(name) },
      );
    });
    await expect(deleteEntry(target)).rejects.toThrow(
      `EPERM: operation not permitted, unlink '${file}'`,
    );
  });
});

describe("a name spelled differently from the one on disk", () => {
  it.each([
    ["letter case", "Docs", "docs"],
    ["normalization", "caf\u00e9", "cafe\u0301"],
  ])("is deleted under its own, for %s", async (_what, onDisk, requested) => {
    const directory = path.join(dir, onDisk);
    const note = path.join(dir, `${onDisk}.txt`);
    await fs.mkdir(directory);
    await fs.writeFile(note, "");
    const { client, asked } = await session("auto");
    for (const [name, p, real] of [
      ["delete_directory", path.join(dir, requested), directory],
      ["delete_file", path.join(dir, `${requested}.txt`), note],
    ]) {
      // A volume that tells the two spellings apart has no such entry. A
      // missing normalization is respelled by the server on any volume.
      const result = await call(client, name, { path: p });
      if (onDisk === "Docs" && !exists(p) && exists(real)) {
        expectError(result, /ENOENT/);
        continue;
      }
      expect(result.isError).toBeFalsy();
      expect(asked.at(-1)).toContain(shown(real));
      expect(exists(real)).toBeUndefined();
    }
  });
});

describe("recognizing an allowed directory", () => {
  it.skipIf(onWindows)("goes by identity as well as spelling", async () => {
    // Allowed only through a link, as a Root whose resolved form was dropped.
    const link = path.join(outside, "link");
    await fs.symlink(empty, link);
    await expect(
      findDeletable(empty, "directory", [link, dir]),
    ).rejects.toThrow(/is an allowed directory/);
  });

  it("passes over an allowed directory that is gone", async () => {
    const gone = path.join(outside, "gone");
    await expect(
      findDeletable(empty, "directory", [gone, dir], NO_READ_ONLY_DIRECTORIES),
    ).resolves.toMatchObject({ path: empty, kind: "directory" });
  });

  it("refuses when an allowed directory cannot be looked at", async () => {
    const realStat = fs.stat.bind(fs);
    vi.spyOn(fs, "stat").mockImplementation((async (
      target: string,
      options?: { bigint: true },
    ) => {
      if (target === outside) {
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      return realStat(target, options);
    }) as typeof fs.stat);
    await expect(
      findDeletable(empty, "directory", [outside, dir]),
    ).rejects.toThrow("EIO");
  });
});

describe("--allow-unconfirmed-delete on the command line", () => {
  it("is off by default, and read anywhere before --", () => {
    expect(parseArgs(["/a"]).allowUnconfirmedDelete).toBe(false);
    expect(parseArgs(["/a", "--allow-unconfirmed-delete"])).toMatchObject({
      directories: ["/a"],
      allowUnconfirmedDelete: true,
    });
    expect(parseArgs(["--", "--allow-unconfirmed-delete"])).toMatchObject({
      directories: ["--allow-unconfirmed-delete"],
      allowUnconfirmedDelete: false,
    });
  });
});
