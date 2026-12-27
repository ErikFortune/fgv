# `@fgv/ts-http-storage` — the server side of the HTTP `FileTree` backend

> **This file is authoritative for what ``@fgv/ts-http-storage`` provides and what not to hand-roll.**
> `README.md`, where present, is getting-started material. The always-loaded index at
> [`.ai/instructions/LIBRARY_CAPABILITIES.md`](../../.ai/instructions/LIBRARY_CAPABILITIES.md)
> routes here; it never duplicates this content.


---

[libraries/ts-http-storage](https://github.com/ErikFortune/fgv/tree/main/libraries/ts-http-storage)

Defines the storage REST contract that `@fgv/ts-web-extras`' `HttpTreeAccessors` is the client for — `IHttpStorageProvider` (backend contract), `IStorageFileResponse` / `IStorageReadFileRequest` (wire shapes), `createStorageRoutes` (Hono routes: `GET /tree/item`, `GET /tree/children`, `GET /file`, `PUT /file`, `DELETE /file`, `POST /directories`, `POST /sync`), and `FsStorageProvider` (filesystem-backed implementation). **We own both ends of this wire**, so a representation gap here is a design decision, not an external constraint.

**Content encoding.** `StorageContentEncoding = 'utf8' | 'base64'` selects how a file's bytes ride in the `contents` string. `'utf8'` (the default, and what a provider signals by **omitting** `encoding` from the response) is **lossy** — it is a lenient WHATWG decode, so invalid sequences became U+FFFD before the wire and are unrecoverable downstream. `'base64'` is byte-faithful and is the only representation over which a consumer can decide whether the stored bytes were valid UTF-8, or read genuinely binary content; it costs ~33% more payload. Request it with `?encoding=base64` on `GET /file`; an unrecognized value is a **400**, never a silent downgrade. **`encoding` on the response describes what the server produced, not what the client asked for** — a provider that does not implement base64 answers in UTF-8 and says so by omission, and a client must branch on the response (a client that decoded on the strength of having *asked* would corrupt every such reply). Byte **writes** are still not supported: `PUT /file` carries `contents` as text.

**Versions and conditional writes.** An optional provider capability, `IConditionalHttpStorageProvider` (narrow with `isConditionalStorageProvider`), that stops a client holding an old copy of a file from silently overwriting a newer one. `FsStorageProvider` implements it with a content hash; a database-backed provider should use a per-write token compared in the same operation as the write. Every file response then carries an opaque `version`, and `GET /tree/children` says `versioned: true`. `PUT /file` (body) and `DELETE /file` (query) accept `ifVersion`: a token means "only if unchanged", and `null` on a save means "only if it does not exist". A stale write is a **409** with `{ code: 'version-conflict', currentVersion }`, where `currentVersion` is `null` if the file was deleted. **A provider without the capability refuses `ifVersion` rather than ignoring it.** A write with no `ifVersion` is still unconditional, so set `requireVersion: true` on `createStorageRoutes` (**428** without a version) once every client sends one. `FsStorageProvider`'s check is atomic within one process only. **A `null` precondition has no tombstone:** a create that reaches the server late — after its client stopped waiting, found the file absent and so skipped deleting it — still creates the file. `FsStorageProvider` writes each save to a temporary file and renames it over the target, so a failed write keeps the previous contents; a process that stops between the two leaves a hidden `*.fgv-storage-tmp` file, which listings omit and which, like any path with a segment of that ending (ignoring case, anything from a `:` on, and trailing dots and spaces, all of which can name the same file on Windows or a case-insensitive filesystem), cannot be read, saved, deleted or created through the API. The replacement keeps an existing file's read, write and execute bits and its group; if the server may not, or the filesystem cannot, give the new file that group, the save overwrites the file in place instead, as before, which keeps its inode, group, mode and ACLs but is not atomic; it does not keep setuid, setgid or sticky bits, extended ACLs or extended attributes, and is owned by the server process's user. **A save refuses a target that is a symbolic link or has other hard links** (400), where writing in place used to follow the link or update every name of the file; replacing it would do neither. Any other target that is not a regular file (a directory, FIFO, socket or device) is refused the same way, and a conditional save or delete checks the target before reading it, so it never opens one; a conditional delete also refuses a symbolic link.

---

---

## Recent additions

*Newest first. **Generated** — see the repo index; do not hand-edit inside the markers.*

<!-- BEGIN GENERATED: recent-additions -->

*No stream has recorded a `sourceLine` against this package yet.*

<!-- END GENERATED: recent-additions -->
