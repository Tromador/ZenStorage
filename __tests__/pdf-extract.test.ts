// Modified for Zen Storage from the MCP filesystem server 2.5.0.
// Verify page numbering, limits and the path boundary without requiring Poppler in CI.
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractPdfPages,
  validatePdfPageRanges,
  type PdfTextRunner,
} from "../pdf-extract.js";
import {
  call,
  connect,
  makeTempDir,
  textOf,
  type Connected,
} from "./helpers.js";

let dir: string;
let pdf: string;

beforeEach(async () => {
  dir = await makeTempDir("mcp-fs-pdf-");
  pdf = path.join(dir, "test.pdf");
  await fs.writeFile(pdf, "%PDF-test-fixture");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("PDF range constraints", () => {
  it("accepts 1-based, noncontiguous ranges", () => {
    expect(() =>
      validatePdfPageRanges([
        { first: 89, last: 97 },
        { first: 521, last: 521 },
      ]),
    ).not.toThrow();
  });

  it("rejects reversed, zero, noninteger, and excessive requests", () => {
    expect(() => validatePdfPageRanges([{ first: 8, last: 7 }])).toThrow();
    expect(() => validatePdfPageRanges([{ first: 0, last: 1 }])).toThrow();
    expect(() => validatePdfPageRanges([{ first: 1.5, last: 2 }])).toThrow();
    expect(() => validatePdfPageRanges([{ first: 1, last: 25 }])).toThrow();
    expect(() => validatePdfPageRanges([])).toThrow();
  });
});

describe("page-bounded Poppler calls", () => {
  it("extracts only authorised ranges, with exact page labels", async () => {
    const run = vi.fn<PdfTextRunner>(async (_exe, args) => {
      const first = Number(args[args.indexOf("-f") + 1]);
      if (first === 89) {
        return "first page\fsecond page\f";
      }
      return "statblock\f";
    });
    const text = await extractPdfPages(
      pdf,
      [
        { first: 89, last: 90 },
        { first: 521, last: 521 },
      ],
      run,
      "fake-poppler",
    );
    expect(text).toContain("PDF page 89\nfirst page");
    expect(text).toContain("PDF page 90\nsecond page");
    expect(text).toContain("PDF page 521\nstatblock");
    expect(text).not.toContain("PDF page 91");
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][1]).not.toContain(pdf);
    expect(run.mock.calls[0][1].slice(-2)).toEqual(["-", "-"]);
    expect(run.mock.calls[0][1]).toContain("89");
    expect(run.mock.calls[0][1]).toContain("90");
    expect(run.mock.calls[1][1]).toContain("521");
  });

  it.each(["size", "mtime"])(
    "discards multiple ranges if the source changes in %s alone",
    async (change) => {
      const time = 1_600_000_000;
      await fs.utimes(pdf, time, time);
      const run: PdfTextRunner = async (_exe, args) => {
        if (args[args.indexOf("-f") + 1] === "1") {
          if (change === "size") await fs.appendFile(pdf, "x");
          await fs.utimes(pdf, time, change === "size" ? time : time + 60);
        }
        return "page\f";
      };
      await expect(
        extractPdfPages(
          pdf,
          [
            { first: 1, last: 1 },
            { first: 3, last: 3 },
          ],
          run,
        ),
      ).rejects.toThrow(/changed during extraction/);
    },
  );

  it("counts headings and separators at the exact text limit", async () => {
    const headings = "Source: " + pdf + "\n\nPDF page 1\n\n\nPDF page 2\n";
    const body = "x".repeat(120_000 - headings.length);
    const ranges = [{ first: 1, last: 2 }];
    const text = await extractPdfPages(
      pdf,
      ranges,
      async () => "\f" + body + "\f",
    );
    expect(text).toBe(headings + body);
    // Only the separators put this result over the limit.
    await expect(
      extractPdfPages(pdf, ranges, async () => "\f" + body + "x\f"),
    ).rejects.toThrow(/context-safe text limit/);
  });

  it("refuses unexpected page segment counts instead of mislabelling them", async () => {
    const run: PdfTextRunner = async () => "only one page\f";
    await expect(
      extractPdfPages(pdf, [{ first: 2, last: 3 }], run),
    ).rejects.toThrow(/returned 1 page segments/);
  });

  it("refuses non-PDF files before invoking the extractor", async () => {
    const run = vi.fn<PdfTextRunner>(async () => "");
    await expect(
      extractPdfPages(path.join(dir, "test.txt"), [{ first: 1, last: 1 }], run),
    ).rejects.toThrow("Only .pdf");
    expect(run).not.toHaveBeenCalled();
  });

  it("fails rather than sending excessive text to model context", async () => {
    const run: PdfTextRunner = async () => "x".repeat(120_001) + "\f";
    await expect(
      extractPdfPages(pdf, [{ first: 1, last: 1 }], run),
    ).rejects.toThrow(/context-safe text limit/);
  });
});

describe("MCP filesystem access boundary", () => {
  let connection: Connected;
  let allowed: string;
  beforeEach(async () => {
    allowed = await makeTempDir("mcp-fs-pdf-allowed-");
    connection = await connect([allowed]);
  });
  afterEach(async () => {
    await connection.close();
    await fs.rm(allowed, { recursive: true, force: true });
  });
  it("refuses PDFs outside the allowed directories before invoking Poppler", async () => {
    const result = await call(connection.client, "extract_pdf_pages", {
      path: pdf,
      ranges: [{ first: 1, last: 1 }],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/Access denied/);
  });
});
