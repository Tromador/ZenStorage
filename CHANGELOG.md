# Changelog

## 1.1.1 — Unreleased

### Fixed

- Directory moves on SSHFS-Win no longer mistake unrelated directories with zero inodes for the source. Failed moves restore the original name after a staging inspection error or report the recovery path.
- Copies and cross-device moves to SSHFS-Win skip a redundant permission change when the destination already has the requested mode.
- Cross-device moves verify the completed copy before removing the source. Failed copies with uncertain ownership are left in place with a path to inspect.
- Delete retries honour refusals even if the client drops form support. On volumes without inodes, changes to size or modification time invalidate approval.
- Recursive deletion works on SSHFS-Win, where it could report success and leave the tree in place. On Windows both deletion tools check that the entry is gone and return an error if it remains.
- `get_file_info` recognises configured symlink roots even when their parent is a symlink. Both deletion tools refuse to remove these links. All three tools now report a missing configured directory correctly.
- Missing link targets no longer resolve to similarly spelt files. `directory_tree` treats a child named `~` literally.
- On SSHFS-Win, a trailing backslash on a UNC share root no longer causes writes, moves or deletions there to fail when `--read-only-dir` is in use.
- PDF extraction detects size or modification time changes and counts separators towards the text limit.
- Tail reads handle short reads. Whitespace-tolerant edits preserve a leading byte order mark once.

### Changed

- Startup diagnostics and `list_allowed_directories` explain the limits of per-directory read-only protection.

## 1.1.0

### Added

- `--config <file>` reads an optional JSON configuration at startup. Set `confirmDelete` to `false` to skip server prompts for both deletion tools, including recursive deletion.
- The startup line shows the installed version and transport, including the endpoint for Streamable HTTP.

## 1.0.0-dev.0

Initial standalone source of Zen Storage, based on the [MCP filesystem server 2.5.0](https://github.com/modelcontextprotocol/servers/tree/27190e142ff46b7795382ebdb54bff916d751726/src/filesystem).

### Added

- `extract_pdf_pages` extracts text from selected PDF page ranges using Poppler’s `pdftotext`. Each call accepts up to 24 pages across 12 ranges.
- `delete_directory` supports recursive deletion with `recursive: true`. The existing confirmation rules apply by default.
- `get_file_info` reports the entry type and, for symbolic links, the link status and details of targets within the allowed directories.
