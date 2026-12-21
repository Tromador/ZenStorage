# Zen Storage

An MCP filesystem server for reading, searching and editing files in directories you choose. It also extracts text from selected PDF pages, reports symbolic link details and supports recursive directory deletion.

## Run with an MCP client

Install Node.js 24 or later. Add the following entry to your client's configuration, replacing the example path with an existing directory. Supply each additional directory as a separate argument.

```json
{
  "mcpServers": {
    "zen-storage": {
      "command": "npx",
      "args": ["-y", "@tromador/zen-storage", "--confine-roots", "/path/to/project"]
    }
  }
}
```

The server uses stdio by default. Keep `--confine-roots` to prevent a client's Roots from expanding access beyond the directories you specify. The example allows writes. Add `--read-only` before the path to disable all write tools.

Only `extract_pdf_pages` needs Poppler. Put `pdftotext` on the server's PATH or set `PDFTOTEXT_PATH` to the executable. Page numbers start at 1. Request up to 24 pages across up to 12 ranges per call. The 120,000-character limit includes headings and separators. Extraction fails if the file size or modification time changes between checks. Matching values do not guarantee a single revision.

## Read-only directories

Use `--read-only-dir /path/to/project/archive` to protect a directory while allowing writes elsewhere. Repeat the option for additional directories. Each path also becomes an allowed directory. Global `--read-only` disables all write tools.

Zen Storage checks configured paths and uses directory identities where available. Recursive deletion checks the requested directory and its ancestors. It does not check every descendant against protected identities. Deleting a parent can therefore remove a protected directory moved under it by another process, or content reached through an unlisted bind mount.

After moving a protected directory, update the configuration and restart the server. On SSHFS-Win mappings that report zero inodes, protection relies on paths. Enforce permissions on the remote host if protection must apply through every alias.

## Delete confirmation

By default, Zen Storage asks before deleting files or directories. If the client cannot display a prompt, the server refuses the deletion unless you pass `--allow-unconfirmed-delete`. That flag only affects clients that cannot ask.

Set `confirmDelete` to `false` to turn off Zen Storage's prompt for **all clients**. You can then use your agent's native permission controls to decide when to ask, or skip confirmation entirely if the agent allows deletion without prompting. Zen Storage does not check or enforce the agent's policy.

Save the following as `zen-storage.json` outside the directories the server can write to.

```json
{
  "confirmDelete": false
}
```

Pass the file to the server at startup, for example with these MCP client arguments.

```json
["-y", "@tromador/zen-storage", "--config", "/path/to/zen-storage.json", "--confine-roots", "/path/to/project"]
```

The setting covers `delete_file` and `delete_directory`, including recursive deletion of entire directory trees and hidden entries. Path restrictions and read-only settings still apply.

Zen Storage reads the file once at startup. Omit `--config`, omit `confirmDelete` or set it to `true` to keep the default behaviour. An unreadable file, invalid JSON, an unknown setting or a non-boolean value prevents startup.

On Windows the server checks that a deleted entry is gone, because some network filesystems, including SSHFS-Win, can report success without deleting it. If the entry remains or the check fails, the tool returns an error and does not retry. A failed recursive deletion may have removed some of the contents. SSHFS-Win can then list the directory as empty for a short time.

## Moving and copying files

Moves refuse an existing destination. Across devices the server copies a regular file before removing the source. Other processes can see the destination while it is being written. If a copy fails and the server cannot verify ownership, it leaves the entry in place and reports the path to inspect.

On filesystems without usable inodes, the server checks file type, size and modification time before removing the source. Delete confirmation also checks size and modification time on these filesystems. Matching metadata cannot rule out a replacement or detect every change inside a directory tree.

## Run from source

```sh
npm ci
npm run build
node dist/index.js --confine-roots /path/to/project
```

Run `npm test` to compile the server and run the test suite.

## Origin

Adapted from the [MCP filesystem server 2.5.0](https://github.com/modelcontextprotocol/servers/tree/27190e142ff46b7795382ebdb54bff916d751726/src/filesystem). Zen Storage adds PDF extraction, recursive deletion and extended entry metadata, with independent packaging and server identity. See [LICENSE](LICENSE) for the upstream notices and terms.
