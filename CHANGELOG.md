# Changelog

## 1.0.0 — Unreleased

First standalone release of Zen Storage, based on the [MCP filesystem server 2.5.0](https://github.com/modelcontextprotocol/servers/tree/27190e142ff46b7795382ebdb54bff916d751726/src/filesystem).

### Added

- `extract_pdf_pages` extracts text from selected PDF page ranges using Poppler’s `pdftotext`. Each call accepts up to 24 pages across 12 ranges.
- `delete_directory` supports recursive deletion with `recursive: true`. The existing confirmation rules apply.
- `get_file_info` reports the entry type and, for symbolic links, the link status and details of targets within the allowed directories.
