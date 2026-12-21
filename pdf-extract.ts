// Modified for Zen Storage from the MCP filesystem server 2.5.0.
// Extract bounded page ranges using Poppler. Give the child an anchored
// descriptor so it never has to resolve a previously validated path.
import { spawn } from "node:child_process";
import path from "node:path";
import { statInDirectory, withReadableDescriptor } from "./pinned-directory.js";

export interface PdfPageRange {
  first: number;
  last: number;
}

export const MAX_PDF_PAGES = 24;
const MAX_PDF_TEXT_CHARS = 120_000;
const MAX_EXEC_BUFFER = 512 * 1024;
const MAX_ELAPSED_MS = 90_000;

export type PdfTextRunner = (
  executable: string,
  args: string[],
  timeoutMs: number,
  fd: number,
) => Promise<string>;

export const runPdftotext: PdfTextRunner = (executable, args, timeoutMs, fd) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn(executable, args, {
      stdio: [fd, "pipe", "ignore"],
      windowsHide: true,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    const output: Buffer[] = [];
    let size = 0;
    child.once("error", reject);
    if (!child.stdout) {
      child.kill("SIGKILL");
      reject(new Error("Missing pdftotext output pipe"));
      return;
    }
    child.stdout.on("error", (error) => {
      child.kill("SIGKILL");
      reject(error);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_EXEC_BUFFER) {
        child.kill("SIGKILL");
        return;
      }
      output.push(chunk);
    });
    child.once("close", (code, signal) => {
      if (size > MAX_EXEC_BUFFER)
        reject(new Error("PDF output too large; request fewer pages"));
      else if (code !== 0)
        reject(new Error(`pdftotext failed (${signal ?? code})`));
      else resolve(Buffer.concat(output).toString("utf8"));
    });
  });

export function validatePdfPageRanges(ranges: PdfPageRange[]): void {
  if (ranges.length === 0 || ranges.length > 12) {
    throw new Error("Specify between 1 and 12 PDF page ranges");
  }
  let count = 0;
  for (const { first, last } of ranges) {
    if (
      !Number.isSafeInteger(first) ||
      !Number.isSafeInteger(last) ||
      first < 1 ||
      last < first
    ) {
      throw new Error(
        "Invalid PDF page range; pages are 1-based and first must be <= last",
      );
    }
    count += last - first + 1;
    if (count > MAX_PDF_PAGES) {
      throw new Error(
        `At most ${MAX_PDF_PAGES} PDF pages may be extracted per call`,
      );
    }
  }
}

/**
 * Extract only the explicitly requested PDF pages. The source file is never
 * transmitted; the result contains individually numbered pages, and fails
 * instead of silently truncating material that would overload model context.
 *
 * path validation against MCP allowed directories is performed by the caller.
 */
export async function extractPdfPages(
  pdfPath: string,
  ranges: PdfPageRange[],
  runner: PdfTextRunner = runPdftotext,
  executable: string = process.env.PDFTOTEXT_PATH || "pdftotext",
): Promise<string> {
  validatePdfPageRanges(ranges);
  if (path.extname(pdfPath).toLowerCase() !== ".pdf") {
    throw new Error("Only .pdf source files are supported");
  }
  const started = Date.now();
  const before = statInDirectory(pdfPath);
  const separator = "\n\n";
  const output: string[] = [`Source: ${pdfPath}`];
  let characters = output[0].length;

  for (const { first, last } of ranges) {
    const remaining = MAX_ELAPSED_MS - (Date.now() - started);
    if (remaining <= 0) {
      throw new Error("PDF extraction exceeded its overall time limit");
    }
    const args = [
      "-layout",
      "-enc",
      "UTF-8",
      "-eol",
      "unix",
      "-f",
      String(first),
      "-l",
      String(last),
      "-",
      "-",
    ];
    const stdout = await withReadableDescriptor(pdfPath, (fd) =>
      runner(executable, args, remaining, fd),
    );
    const pages = stdout.split("\f");
    // Poppler normally emits a final form-feed. Discard that terminator,
    // but preserve genuinely empty pages within the requested range.
    if (pages.length > 1 && /^\s*$/.test(pages[pages.length - 1])) {
      pages.pop();
    }
    const expected = last - first + 1;
    if (pages.length !== expected) {
      throw new Error(
        `pdftotext returned ${pages.length} page segments for pages ${first}-${last}; expected ${expected}`,
      );
    }

    for (let i = 0; i < pages.length; i++) {
      const text = `PDF page ${first + i}\n${pages[i].trimEnd()}`;
      characters += separator.length + text.length;
      if (characters > MAX_PDF_TEXT_CHARS) {
        throw new Error(
          "PDF extraction exceeds the context-safe text limit; request fewer pages",
        );
      }
      output.push(text);
    }
  }
  const after = statInDirectory(pdfPath);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error("PDF changed during extraction; retry the request");
  }
  return output.join(separator);
}
