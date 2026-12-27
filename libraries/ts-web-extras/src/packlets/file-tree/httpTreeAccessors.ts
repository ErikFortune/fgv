/*
 * Copyright (c) 2026 Erik Fortune
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import {
  captureResult,
  type Converter,
  Converters,
  type DetailedFailure,
  DetailedResult,
  fail,
  failWithDetail,
  Logging,
  mapResultsAsync,
  MessageAggregator,
  type Result,
  succeed,
  succeedWithDetail
} from '@fgv/ts-utils';
import { Converters as JsonConverters, FileTree, type JsonValue } from '@fgv/ts-json-base';
import { CryptoUtils } from '@fgv/ts-extras';

interface IHttpStorageTreeItem {
  readonly path: string;
  readonly name: string;
  readonly type: 'file' | 'directory';
}

interface IHttpStorageTreeChildrenResponse {
  readonly path: string;
  readonly children: ReadonlyArray<IHttpStorageTreeItem>;
  readonly versioned?: boolean;
}

interface IHttpStorageFileResponse {
  readonly path: string;
  readonly contents: string;
  readonly contentType?: string;
  readonly encoding?: HttpContentEncoding;
  readonly version?: string;
}

/**
 * How a file's bytes are represented in the storage API's `contents` field.
 *
 * @remarks
 * Mirrors `StorageContentEncoding` in `@fgv/ts-http-storage`. Declared here
 * rather than imported because this package must not take a dependency on the
 * server library — the two are ends of a wire contract, not layers of a stack.
 * @public
 */
export type HttpContentEncoding = 'utf8' | 'base64';

/**
 * A file that could not be synchronized because it changed on the server after
 * this tree last loaded or saved it.
 * @public
 */
export interface IHttpTreeConflict {
  /** Absolute path of the file. */
  readonly path: string;

  /** The file's version on the server, or `null` if it was deleted there. */
  // eslint-disable-next-line @rushstack/no-new-null -- JSON null on the wire means the file does not exist
  readonly currentVersion: string | null;
}

/** Body of the server's 409 response. Mirrors `IStorageVersionConflictResponse` in `@fgv/ts-http-storage`. */
interface IHttpStorageConflictResponse {
  readonly code: 'version-conflict';
  // eslint-disable-next-line @rushstack/no-new-null -- JSON null on the wire means the file does not exist
  readonly currentVersion: string | null;
}

const contentEncoding: Converter<HttpContentEncoding> = Converters.enumeratedValue<HttpContentEncoding>([
  'utf8',
  'base64'
]);

const fileResponse: Converter<IHttpStorageFileResponse> = Converters.object<IHttpStorageFileResponse>({
  path: Converters.string,
  contents: Converters.string,
  contentType: Converters.string.optional(),
  encoding: contentEncoding.optional(),
  version: Converters.string.optional()
});

const treeChildrenResponse: Converter<IHttpStorageTreeChildrenResponse> =
  Converters.object<IHttpStorageTreeChildrenResponse>({
    path: Converters.string,
    children: Converters.arrayOf(
      Converters.object<IHttpStorageTreeItem>({
        path: Converters.string,
        name: Converters.string,
        type: Converters.enumeratedValue<'file' | 'directory'>(['file', 'directory'])
      })
    ),
    versioned: Converters.boolean.optional()
  });

/**
 * Accepts the body of a response whose contents this class does not use, such as the
 * answer to a sync or a delete.
 */
const ignoredResponse: Converter<JsonValue> = JsonConverters.jsonValue;

const conflictResponse: Converter<IHttpStorageConflictResponse> = JsonConverters.stringifiedJson(
  Converters.object<IHttpStorageConflictResponse>({
    code: Converters.literal('version-conflict'),
    currentVersion: Converters.oneOf<string | null>([Converters.string, Converters.literal(null)])
  })
);

/** Why a request failed: the HTTP status, absent if there was no response, and the response body. */
interface IRequestFailure {
  readonly status?: number;
  readonly body?: string;
}

/** Files loaded from the server, with the versions it reported. */
interface ILoadedFiles<TCT extends string> {
  readonly files: FileTree.IInMemoryFile<TCT>[];
  readonly versions: Map<string, string>;
  readonly versioned: boolean;
}

function normalizeFetch(fetchImpl?: typeof fetch): typeof fetch {
  const resolved = fetchImpl ?? globalThis.fetch;
  return resolved.bind(globalThis) as typeof fetch;
}

/**
 * Configuration for creating HTTP-backed tree accessors.
 * @public
 */
export interface IHttpTreeParams<TCT extends string = string> extends FileTree.IFileTreeInitParams<TCT> {
  readonly baseUrl: string;
  readonly namespace?: string;
  readonly autoSync?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly userId?: string;
  readonly logger?: Logging.LogReporter<unknown>;

  /**
   * Wire encoding to request for file contents. Default `'utf8'` — today's
   * behavior, byte-identical.
   *
   * @remarks
   * Set `'base64'` to make this store **byte-faithful**: the server sends the
   * file's bytes rather than a lenient UTF-8 decode of them, and this tree is
   * seeded with those bytes verbatim. That is what makes `getFileBytes()`
   * honest here and what lets the optional strict-text capability
   * (`FileTree.getFileTextStrict`) actually decide whether the stored bytes were
   * valid UTF-8, instead of refusing for want of custody. It also makes reading
   * genuinely binary content (images, PDFs) correct rather than lossy.
   *
   * The cost is roughly 33% more payload per file, which is why it is opt-in
   * rather than the default.
   *
   * **Requesting it is not the same as getting it.** A server that does not
   * implement base64 ignores the parameter and answers in UTF-8, saying so on
   * the response; this store branches on what came back, not on what it asked
   * for, so such a server degrades to today's behavior rather than to garbage.
   */
  readonly contentEncoding?: HttpContentEncoding;

  /**
   * Called when the server refuses to save or delete a file because it changed
   * after this tree last loaded or saved it. Also called for a file already in
   * conflict each time a further local change to it cannot be saved.
   *
   * @remarks
   * Use this to tell the user, because the sync that finds a conflict may be an
   * automatic one that no caller is waiting for. See
   * {@link HttpTreeAccessors.getConflicts | getConflicts} and
   * {@link HttpTreeAccessors.overwriteConflict | overwriteConflict}.
   */
  readonly onConflict?: (conflict: IHttpTreeConflict) => void;
}

/**
 * HTTP-backed file tree accessors that cache data in memory and persist via REST API.
 *
 * @remarks
 * Supports the read half of the optional binary capability
 * (`FileTree.IBinaryFileTreeAccessors`) — narrow with
 * `FileTree.isBinaryAccessors` and call `getFileBytes()`.
 *
 * **Whether this adapter is byte-faithful depends on
 * {@link IHttpTreeParams.contentEncoding | contentEncoding}, and nothing else.**
 *
 * Under the default `'utf8'`, it is **not**, and `getFileBytes()` must not be used
 * to detect invalid UTF-8. The REST transport carries file contents as JSON
 * strings, so `JSON.parse` has already decoded them **leniently** — substituting
 * U+FFFD for every invalid sequence — before this class ever sees them. The
 * inherited `getFileBytes()` then *re-encodes* that string, so what you get back
 * is well-formed UTF-8 whose corruption is already baked in and no longer
 * detectable. A `TextDecoder('utf-8', { fatal: true })` over those bytes will
 * succeed, having nothing left to check. For the same reason the optional
 * strict-text capability (`FileTree.IStrictTextFileTreeAccessors`) **fails every
 * file**: with no custody of the original bytes it cannot answer "was this valid
 * UTF-8?" even in principle, so it refuses rather than returning a success from a
 * check that cannot fail.
 *
 * Under `contentEncoding: 'base64'`, all of that goes away. The server sends the
 * file's bytes and this tree is seeded with them verbatim, so `getFileBytes()`
 * returns what the origin actually stored and `getFileTextStrict()` decides
 * honestly. Nothing in the capability implementations is special-cased for HTTP —
 * they follow the general custody rule, and this option is simply how this store
 * comes to have custody.
 *
 * (An earlier version of this doc said `getFileBytes()` reads bytes "without going
 * through a lenient UTF-8 decode", unconditionally. That was true of the
 * byte-seeded stores this class inherits from and false here.)
 *
 * Byte *writes* remain unsupported: `syncToDisk()` still sends `contents` as UTF-8
 * text, so bytes that are not valid UTF-8 could not survive the round trip. The
 * read direction is byte-faithful; the write direction is not yet.
 *
 * **Concurrent changes.** When the server supports versions, every save and delete is
 * conditional on the file being unchanged since this tree last loaded or saved it. A
 * file that has changed is not overwritten. It is set aside as a conflict and stays
 * dirty, while other files keep syncing, until `overwriteConflict` is called or the
 * tree is loaded again. With a server that does not support versions, the last write
 * wins.
 *
 * A save whose outcome is unknown, because its request failed in a way that leaves open
 * whether the server stored it, is settled by reading the file before the file is next
 * saved or deleted. One limit remains: a request to create a file can reach the server
 * after that read has found the file absent. If the file was then deleted locally, the
 * delete is skipped as unnecessary and the late create brings the file back, because the
 * server keeps no record of deletions to refuse it with.
 *
 * **Paths.** With a `prefix`, a file the server holds at `/data.json` is at
 * `<prefix>/data.json` in this tree. Every method takes and reports tree paths, a relative
 * path is relative to the prefix, and only the prefix directory and what is under it are in
 * the tree: the prefix directory exists even when the server has no files, and nothing
 * outside it can be read, created, saved or deleted. The prefix directory is the root
 * of the tree: deleting its last file leaves it in place, and it cannot itself be deleted.
 * @public
 */
export class HttpTreeAccessors<TCT extends string = string>
  extends FileTree.InMemoryTreeAccessors<TCT>
  implements FileTree.IPersistentFileTreeAccessors<TCT>, FileTree.IBinaryFileTreeAccessors<TCT>
{
  private readonly _baseUrl: string;
  /** The tree path of the server's root directory: `''` for `/`, otherwise without a trailing `/`. */
  private readonly _prefix: string;
  private readonly _namespace: string | undefined;
  private readonly _fetchImpl: typeof fetch;
  /** Files saved locally and not yet sent, by absolute path, as is every path this class tracks. */
  private readonly _dirtyFiles: Set<string> = new Set();
  /** Files deleted locally and not yet sent. */
  private readonly _pendingDeletions: Set<string> = new Set();
  private readonly _autoSync: boolean;
  private readonly _userId: string | undefined;
  private readonly _logger: Logging.LogReporter<unknown>;
  private readonly _onConflict: ((conflict: IHttpTreeConflict) => void) | undefined;

  /** Whether the server supports conditional writes. */
  private readonly _versioned: boolean;
  /** Last known server version of each file, by absolute path. */
  private readonly _versions: Map<string, string>;
  private readonly _conflicts: Map<string, IHttpTreeConflict> = new Map();
  /** Order in which conflicts were last found, by path, so that each `syncToDisk` can report the new ones. */
  private readonly _conflictOrder: Map<string, number> = new Map();
  private _lastConflict: number = 0;
  private _lastReportedConflict: number = 0;
  /**
   * Contents of saves whose outcome is unknown: the request failed, but the server may have
   * stored them all the same. Settled by reading the file before it is next sent.
   */
  private readonly _unconfirmedSaves: Map<string, string> = new Map();
  /** Deletions and saves that the running or last sync failed on, which wait for the next call. */
  private _heldDeletions: ReadonlySet<string> = new Set();
  private _heldSaves: ReadonlySet<string> = new Set();
  /** Files changed again after that sync failed on them, which a waiting call sends once more. */
  private readonly _changedSinceHeld: Set<string> = new Set();
  /** Files taken from the dirty sets by the sync that is running. */
  private readonly _inFlight: Set<string> = new Set();

  /** Guards against concurrent syncToDisk calls (thundering herd from autoSync). */
  private _syncPromise: Promise<Result<void>> | undefined;

  private constructor(loaded: ILoadedFiles<TCT>, prefix: string, params: IHttpTreeParams<TCT>) {
    // The prefix is applied here rather than by the base class, so that every path this
    // tree holds is the file's full path: see `resolveAbsolutePath`.
    super(HttpTreeAccessors._withRoot(loaded.files, prefix), { ...params, prefix: undefined });
    if (loaded.files.length === 0 && prefix !== '') {
      super.deleteFile(HttpTreeAccessors._rootPlaceholder(prefix)).orThrow();
    }
    this._prefix = prefix;
    this._versions = loaded.versions;
    this._versioned = loaded.versioned;
    this._onConflict = params.onConflict;
    this._baseUrl = params.baseUrl.replace(/\/$/, '');
    this._namespace = params.namespace;
    this._fetchImpl = normalizeFetch(params.fetchImpl);
    this._autoSync = params.autoSync ?? false;
    this._userId = params.userId;
    this._logger = params.logger ?? new Logging.LogReporter<unknown>();
  }

  private async _runAutoSyncTask(path: string): Promise<void> {
    try {
      const result = await this._sync();
      if (result.isFailure()) {
        this._logger.error(`Auto-sync failed for ${path}: ${result.message}`);
      }
    } catch (err) {
      this._logger.error(`Auto-sync threw for ${path}: ${String(err)}`);
    }
  }

  /**
   * Gets an item in the tree. With a `prefix`, only the prefix directory and what is
   * under it are in the tree.
   * @param itemPath - Absolute path of the item.
   * @returns The item, or `Failure` if it is not in the tree.
   */
  public getItem(itemPath: string): Result<FileTree.FileTreeItem<TCT>> {
    return this._isInTree(itemPath) ? super.getItem(itemPath) : fail(`${itemPath}: not found`);
  }

  /**
   * Gets the children of a directory in the tree. With a `prefix`, only the prefix
   * directory and what is under it are in the tree.
   * @param path - Absolute path of the directory.
   * @returns The children, or `Failure` if the directory is not in the tree.
   */
  public getChildren(path: string): Result<ReadonlyArray<FileTree.FileTreeItem<TCT>>> {
    return this._isInTree(path) ? super.getChildren(path) : fail(`${path}: not found`);
  }

  /**
   * Gets a child of a directory in the tree. With a `prefix`, only the prefix directory
   * and what is under it are in the tree.
   * @param dirPath - Absolute path of the directory.
   * @param name - Name of the child.
   * @returns The child, `undefined` if the directory has no such child, or `Failure` if
   * the directory is not in the tree.
   */
  public getChildItem(dirPath: string, name: string): Result<FileTree.FileTreeItem<TCT> | undefined> {
    // A child of a directory in the tree is in the tree: names are looked up, not resolved.
    return this._isInTree(dirPath) ? super.getChildItem(dirPath, name) : fail(`${dirPath}: not found`);
  }

  /**
   * Reports what an atomic write can guarantee in a directory of the tree. With a
   * `prefix`, only the prefix directory and what is under it are in the tree.
   * @param directory - Path of the directory.
   * @returns The capabilities, or `Failure` if the directory is not in the tree.
   */
  public getAtomicWriteCapabilities(directory: string): Result<FileTree.IAtomicWriteCapabilities> {
    const absolutePath = this.resolveAbsolutePath(directory);
    return this._isInTree(absolutePath)
      ? super.getAtomicWriteCapabilities(absolutePath)
      : fail(`${absolutePath}: not found`);
  }

  /**
   * Creates a directory in the tree. With a `prefix`, only the prefix directory and what
   * is under it are in the tree, so a directory cannot be created anywhere else.
   * @param dirPath - Path of the directory.
   * @returns The absolute path of the directory, or `Failure` if it cannot be created.
   */
  public createDirectory(dirPath: string): Result<string> {
    const absolutePath = this.resolveAbsolutePath(dirPath);
    return this._isInTree(absolutePath)
      ? super.createDirectory(absolutePath)
      : fail(this._outsidePrefixMessage(absolutePath));
  }

  /**
   * Deletes an empty directory from the tree. With a `prefix`, the prefix directory is the
   * root of the tree and cannot be deleted.
   * @param path - Path of the directory.
   * @returns `true` if the directory was deleted, or `Failure` if it cannot be.
   */
  public deleteDirectory(path: string): Result<boolean> {
    const absolutePath = this.resolveAbsolutePath(path);
    return this._isOnServer(absolutePath)
      ? super.deleteDirectory(absolutePath)
      : fail(
          absolutePath === this._prefix
            ? `${absolutePath}: the root of this tree cannot be deleted`
            : `${absolutePath}: not found`
        );
  }

  /**
   * Creates a new HttpTreeAccessors instance from an HTTP backend.
   * @param params - Configuration parameters for the HTTP tree accessors.
   * @returns A promise that resolves to a result containing the new HttpTreeAccessors instance or an error message.
   */
  public static async fromHttp<TCT extends string = string>(
    params: IHttpTreeParams<TCT>
  ): Promise<Result<HttpTreeAccessors<TCT>>> {
    return HttpTreeAccessors._normalizePrefix(params.prefix).thenOnSuccess(async (prefix) =>
      (await this._loadFiles<TCT>(params, prefix, '/')).onSuccess((loaded) =>
        succeed(new HttpTreeAccessors<TCT>(loaded, prefix, params))
      )
    );
  }

  /**
   * Resolves paths to an absolute path in this tree. A relative path is relative to the
   * `prefix` the tree was created with.
   *
   * @remarks
   * A file the server holds at `/data.json` is at `<prefix>/data.json` in this tree, and
   * this tree reports, tracks and accepts that path. Only paths under the prefix can be
   * saved or deleted, because nothing else has a place on the server.
   * @param paths - Paths to resolve.
   * @returns The resolved absolute path.
   */
  public resolveAbsolutePath(...paths: string[]): string {
    return !paths[0].startsWith('/')
      ? super.resolveAbsolutePath(this._prefix || '/', ...paths)
      : super.resolveAbsolutePath(...paths);
  }

  /**
   * Synchronizes all dirty files to the HTTP backend.
   *
   * Uses a concurrency guard: if a sync is already in progress, callers
   * await the existing operation rather than starting a parallel one.
   * This prevents the thundering herd that occurs when autoSync fires
   * for every file written during a bulk operation (e.g. restore).
   *
   * A file that cannot be saved or deleted does not stop the others: it stays dirty and its
   * failure is reported with any others. It is not tried again within the same sync, but
   * by the next sync that starts after that one ends, or by a call made while it runs
   * if the file is changed again after the failure.
   *
   * Fails if any change could not be saved because the file changed on the server,
   * including a conflict that an automatic sync found since the last call. A conflict
   * that has been reported once does not fail later calls unless the file is changed
   * again, so it does not hide the outcome of saving other files.
   *
   * @returns A promise that resolves to a result indicating success or failure.
   */
  public async syncToDisk(): Promise<Result<void>> {
    // Read before waiting, so that callers sharing a sync all see its conflicts.
    const reported = this._lastReportedConflict;
    const result = await this._sync();
    const unreported = [...this._conflictOrder]
      .filter(([path, order]) => order > reported && this._conflicts.has(path))
      .map(([path]) => path);
    this._lastReportedConflict = this._lastConflict;
    if (unreported.length === 0) {
      return result;
    }
    const message = this._conflictMessage(unreported);
    return fail(result.isFailure() ? `${result.message}; ${message}` : message);
  }

  /**
   * Runs a sync, or waits for the one that is running. Conflicts are recorded but are
   * not a failure here, because the other files were still saved.
   */
  private async _sync(): Promise<Result<void>> {
    while (this._syncPromise) {
      // The in-flight sync drains the queue in a loop, so it normally includes
      // changes made before it finishes. A change that arrives after its last
      // drain is still pending when it completes, and needs another pass.
      // Files that run failed on wait for the next call, unless they were changed again
      // after failing, but anything else still pending gets a sync of its own, whatever
      // the outcome of that run.
      const result = await this._syncPromise;
      if (!this._hasWorkOutside(this._stillHeld(this._heldDeletions), this._stillHeld(this._heldSaves))) {
        return result;
      }
    }

    this._syncPromise = this._doSync().finally(() => {
      this._syncPromise = undefined;
      this._inFlight.clear();
    });
    return this._syncPromise;
  }

  private async _doSync(): Promise<Result<void>> {
    // Drain loop: keep processing as long as new items arrive.
    // This is critical for bulk operations (e.g. reset) where many
    // deleteFile/saveFileContents calls happen synchronously — only
    // the first may be in the set when we snapshot, but the rest
    // arrive during the async gaps and must be picked up before
    // we return.
    //
    // A file that fails is held aside until the end, so that it neither stops the files
    // after it nor is retried within this sync; it is dirty again once the sync returns.
    // A save of a file whose deletion failed is held with it, without being sent: it must
    // follow that deletion, which would otherwise remove it when it is retried.
    // Failure messages by what failed, in the order they happened, so that one can be
    // dropped when the failure stops mattering within this sync.
    const failures = new Map<string, string>();
    const failedDeletions = new Set<string>();
    const failedSaves = new Set<string>();
    let endsSent = 0;
    this._heldDeletions = failedDeletions;
    this._heldSaves = failedSaves;
    this._changedSinceHeld.clear();
    // Changes made while the end of the sync is being sent are drained before it returns,
    // so that a caller waiting on this sync is never left with them pending.
    do {
      let anyWritten = false;
      while (this._hasWorkOutside(failedDeletions, failedSaves)) {
        // Snapshot and clear so that changes arriving during the async
        // requests land in the live sets for the next iteration.
        const deletions = [...this._pendingDeletions].filter((path) => !failedDeletions.has(path));
        const dirty = [...this._dirtyFiles].filter((path) => !failedSaves.has(path));
        this._pendingDeletions.clear();
        this._dirtyFiles.clear();
        for (const path of [...deletions, ...dirty]) {
          this._inFlight.add(path);
        }

        for (const path of deletions) {
          const deletion = (await this._syncDeletion(path)).withErrorFormat(
            (message) => `delete ${path}: ${message}`
          );
          if (this._holdIfFailed(deletion, `delete ${path}`, path, failedDeletions, failures)) {
            anyWritten = true;
          }
          if (!failedDeletions.has(path)) {
            // A save of it that failed earlier in this sync is moot now it is deleted.
            failedSaves.delete(path);
            failures.delete(`save ${path}`);
          }
        }

        for (const path of dirty) {
          if (failedDeletions.has(path)) {
            failedSaves.add(path);
          } else if (
            this._holdIfFailed(await this._syncSave(path), `save ${path}`, path, failedSaves, failures)
          ) {
            anyWritten = true;
          }
        }
      }

      // The end of a sync is sent only when a file was saved or deleted on the server.
      if (anyWritten) {
        endsSent++;
        (await this._sendSync()).onFailure((message) => {
          failures.set(`end ${endsSent}`, message);
          return fail(message);
        });
      }
    } while (this._hasWorkOutside(failedDeletions, failedSaves));

    this._restoreUnsynced(failedDeletions, failedSaves);
    return new MessageAggregator([...failures.values()]).returnOrReport(succeed(undefined), '; ');
  }

  /** The paths of `held` that have not been changed again since they were held. */
  private _stillHeld(held: ReadonlySet<string>): ReadonlySet<string> {
    return new Set([...held].filter((path) => !this._changedSinceHeld.has(path)));
  }

  /** Records a local change, noting it if a sync has failed on the file and holds it. */
  private _noteChange(path: string): void {
    if (this._heldDeletions.has(path) || this._heldSaves.has(path)) {
      this._changedSinceHeld.add(path);
    }
  }

  /**
   * Tests whether any change is pending other than those held aside: a deletion that is not
   * among `deletions`, or a save that is not among `saves`.
   */
  private _hasWorkOutside(deletions: ReadonlySet<string>, saves: ReadonlySet<string>): boolean {
    return (
      [...this._pendingDeletions].some((path) => !deletions.has(path)) ||
      [...this._dirtyFiles].some((path) => !saves.has(path))
    );
  }

  /**
   * Records the outcome of synchronizing one file. A file that failed is held aside, to be
   * restored once the sync ends, and its failure is collected under `key`. A file changed
   * again while its request was in flight is noted as changed since it was held.
   * @returns Whether the file was saved or deleted on the server.
   */
  private _holdIfFailed(
    result: Result<boolean>,
    key: string,
    path: string,
    held: Set<string>,
    failures: Map<string, string>
  ): boolean {
    return result
      .onFailure((message) => {
        held.add(path);
        failures.set(key, message);
        if (this._dirtyFiles.has(path) || this._pendingDeletions.has(path)) {
          this._changedSinceHeld.add(path);
        }
        return fail(message);
      })
      .orDefault(false);
  }

  /** Tells the server that a sync has finished. */
  private async _sendSync(): Promise<Result<void>> {
    const syncBody: Record<string, unknown> = {};
    if (this._namespace) {
      syncBody.namespace = this._namespace;
    }
    return (
      await this._requestWithRetry('/sync', ignoredResponse, {
        method: 'POST',
        body: JSON.stringify(syncBody)
      })
    ).asResult.onSuccess(() => succeed(undefined));
  }

  /**
   * Deletes one file on the server.
   * @returns `true` if a deletion was sent, `false` if the file was set aside as a conflict
   * or the server never had it.
   */
  private async _syncDeletion(path: string): Promise<Result<boolean>> {
    if (this._reportIfInConflict(path)) {
      return succeed(false);
    }
    return (await this._settleUnconfirmedSave(path)).thenOnSuccess(async (settled) =>
      settled ? this._sendDeletion(path) : succeed(false)
    );
  }

  /**
   * Sends one deletion, conditional on the version this tree last knew.
   * @returns `true` if a deletion was sent, `false` if the file was set aside as a conflict
   * or the server never had it.
   */
  private async _sendDeletion(path: string): Promise<Result<boolean>> {
    const version = this._versions.get(path);
    if (this._versioned && version === undefined) {
      // The server has no such file: it was created and deleted between syncs.
      return succeed(false);
    }
    const query = new URLSearchParams();
    query.set('path', this._serverPath(path));
    if (this._namespace) {
      query.set('namespace', this._namespace);
    }
    if (version !== undefined) {
      query.set('ifVersion', version);
    }

    const result = await this._requestWithRetry(`/file?${query.toString()}`, ignoredResponse, {
      method: 'DELETE'
    });
    if (result.isFailure()) {
      if (this._recordConflict(path, result.detail)) {
        return succeed(false);
      }
      const { status = 0 } = { ...result.detail };
      return version === undefined && status === 404
        ? this._confirmGone(path, result.message)
        : fail(result.message);
    }
    this._setVersion(path, undefined);
    return succeed(true);
  }

  /**
   * Decides what an unconditional deletion answered with 404 means. A server without file
   * versions cannot tell this tree whether a file was ever stored, so a file created and
   * deleted between syncs is deleted there anyway, and the answer is 404. The routes also
   * answer 404 when a file exists but cannot be deleted, so the file is read to tell the two
   * apart: only a file that is absent counts as deleted.
   * @returns `false` if the file is not on the server, so nothing was deleted.
   */
  private async _confirmGone(path: string, message: string): Promise<Result<boolean>> {
    return (await this._readServerFile(path))
      .withErrorFormat((readMessage) => `${message} (${readMessage})`)
      .onSuccess((onServer) => (onServer === undefined ? succeed(false) : fail(message)));
  }

  /**
   * Saves one file on the server.
   * @returns `true` if the file was saved, `false` if there was nothing to save because it
   * was set aside as a conflict or has since been deleted locally.
   */
  private async _syncSave(path: string): Promise<Result<boolean>> {
    if (this._reportIfInConflict(path)) {
      return succeed(false);
    }
    if (this.getItem(path).isFailure()) {
      // Deleted locally since it was saved. The deletion is synchronized separately.
      return succeed(false);
    }
    return (await this._settleUnconfirmedSave(path))
      .withErrorFormat((message) => `sync ${path}: ${message}`)
      .thenOnSuccess(async (settled) => (settled ? this._saveCurrentContents(path) : succeed(false)));
  }

  /**
   * Sends the file's contents as they are now. Read only once any earlier save is settled,
   * so that a change made while that was being checked is the one sent.
   * @returns `true` if the file was saved, `false` if it was set aside as a conflict or
   * has since been deleted locally.
   */
  private async _saveCurrentContents(path: string): Promise<Result<boolean>> {
    if (this.getItem(path).isFailure()) {
      return succeed(false);
    }
    return this.getFileContents(path)
      .withErrorFormat((message) => `${path}: ${message}`)
      .thenOnSuccess(async (contents) =>
        (await this._putFile(path, contents)).withErrorFormat((message) => `sync ${path}: ${message}`)
      );
  }

  /**
   * Finds out whether an earlier save whose outcome is unknown reached the server, by
   * reading the file rather than by sending the save again: contents the user has since
   * replaced or deleted must never be written.
   *
   * @remarks
   * If the server still has the version this tree last knew, the save never landed. If
   * it has the contents of that save, it did, and its version is adopted. Anything else
   * is someone else's change, and is a conflict.
   * @returns `true` if the file can be synchronized, `false` if it was set aside as a
   * conflict.
   */
  private async _settleUnconfirmedSave(path: string): Promise<Result<boolean>> {
    const unconfirmed = this._unconfirmedSaves.get(path);
    if (unconfirmed === undefined) {
      return succeed(true);
    }
    return (await this._readServerFile(path)).onSuccess((onServer) => {
      if (onServer?.version === this._versions.get(path)) {
        this._unconfirmedSaves.delete(path);
        return succeed(true);
      }
      if (onServer?.contents === unconfirmed) {
        this._setVersion(path, onServer.version);
        return succeed(true);
      }
      this._addConflict({ path, currentVersion: onServer?.version ?? null });
      return succeed(false);
    });
  }

  /**
   * Reads one file as the server has it now.
   * @returns The file, or `undefined` if the server has no such file.
   */
  private async _readServerFile(path: string): Promise<Result<IHttpStorageFileResponse | undefined>> {
    const query = new URLSearchParams();
    query.set('path', this._serverPath(path));
    if (this._namespace) {
      query.set('namespace', this._namespace);
    }
    const result = await this._requestWithRetry(`/file?${query.toString()}`, fileResponse);
    const { status } = { ...result.detail };
    if (result.isFailure() && status !== 404) {
      return fail(`could not check an earlier save: ${result.message}`);
    }
    return succeed(result.isSuccess() ? result.value : undefined);
  }

  /**
   * Sends one save.
   * @returns `true` if the file was saved, `false` if it was set aside as a conflict.
   */
  private async _putFile(path: string, contents: string): Promise<DetailedResult<boolean, IRequestFailure>> {
    const body: Record<string, unknown> = { path: this._serverPath(path), contents };
    if (this._namespace) {
      body.namespace = this._namespace;
    }
    if (this._versioned) {
      body.ifVersion = this._versions.get(path) ?? null;
    }

    const result = await this._requestWithRetry('/file', fileResponse, {
      method: 'PUT',
      body: JSON.stringify(body)
    });
    if (result.isSuccess()) {
      this._setVersion(path, result.value.version);
      return succeedWithDetail(true);
    }
    if (this._recordConflict(path, result.detail)) {
      return succeedWithDetail(false);
    }
    if (this._versioned && !HttpTreeAccessors._isRefusal(result)) {
      // The server may have stored it all the same. The next sync of this file finds out.
      this._unconfirmedSaves.set(path, contents);
    }
    return failWithDetail(result.message, result.detail);
  }

  /** Tests whether a path is the prefix directory or under it, and so is in this tree. */
  private _isInTree(treePath: string): boolean {
    return this._prefix === '' || treePath === this._prefix || treePath.startsWith(`${this._prefix}/`);
  }

  /** Tests whether a tree path is under the prefix, and so has a place on the server. */
  private _isOnServer(treePath: string): boolean {
    return this._prefix === '' || treePath.startsWith(`${this._prefix}/`);
  }

  private _outsidePrefixMessage(treePath: string): string {
    return `${treePath}: not under ${this._prefix}, so it cannot be stored on the server`;
  }

  /** The path on the server of a file at a tree path under the prefix. */
  private _serverPath(treePath: string): string {
    return treePath.slice(this._prefix.length);
  }

  /** Records the outcome of a request that the server confirmed. */
  private _setVersion(path: string, version: string | undefined): void {
    this._unconfirmedSaves.delete(path);
    if (version === undefined) {
      this._versions.delete(path);
    } else {
      this._versions.set(path, version);
    }
  }

  /**
   * Tests whether a changed file is already in conflict, and if so reports it again.
   */
  private _reportIfInConflict(path: string): boolean {
    const conflict = this._conflicts.get(path);
    if (conflict) {
      this._reportConflict(conflict);
    }
    return conflict !== undefined;
  }

  /**
   * Records a conflict if that is why a request failed.
   * @returns `true` if the failure was a conflict.
   */
  private _recordConflict(path: string, failure: IRequestFailure | undefined): boolean {
    const { status, body } = { ...failure };
    if (status !== 409) {
      return false;
    }
    return conflictResponse
      .convert(body)
      .onSuccess(({ currentVersion }) => {
        this._addConflict({ path, currentVersion });
        return succeed(true);
      })
      .orDefault(false);
  }

  private _addConflict(conflict: IHttpTreeConflict): void {
    this._conflicts.set(conflict.path, conflict);
    this._unconfirmedSaves.delete(conflict.path);
    this._reportConflict(conflict);
  }

  private _reportConflict(conflict: IHttpTreeConflict): void {
    this._conflictOrder.set(conflict.path, ++this._lastConflict);
    this._logger.warn(this._conflictMessage([conflict.path]));
    captureResult(() => this._onConflict?.(conflict)).onFailure((message) => {
      this._logger.error(`onConflict threw for ${conflict.path}: ${message}`);
      return fail(message);
    });
  }

  private _conflictMessage(paths: ReadonlyArray<string>): string {
    return `not saved because the file changed on the server: ${paths.join(', ')}`;
  }

  /**
   * Gets the files that could not be synchronized because they changed on the server.
   * @returns The unresolved conflicts.
   */
  public getConflicts(): ReadonlyArray<IHttpTreeConflict> {
    return [...this._conflicts.values()];
  }

  /**
   * Resolves a conflict by replacing the server's copy with this tree's: saves the
   * local contents, or deletes the file if it was deleted locally.
   *
   * @remarks
   * This replaces only the server version reported in the conflict. If the file has
   * changed again, the result is a new conflict.
   * @param path - Path of the file in conflict.
   * @returns `Success` with the file's absolute path once it is synchronized, or
   * `Failure` with an error message.
   */
  public async overwriteConflict(path: string): Promise<Result<string>> {
    const absolutePath = this.resolveAbsolutePath(path);
    const conflict = this._conflicts.get(absolutePath);
    if (!conflict) {
      return fail(`${absolutePath}: not in conflict`);
    }
    this._conflicts.delete(absolutePath);
    this._setVersion(absolutePath, conflict.currentVersion ?? undefined);
    if (this.getItem(absolutePath).isSuccess()) {
      this._dirtyFiles.add(absolutePath);
    } else {
      this._pendingDeletions.add(absolutePath);
    }
    const result = await this._sync();
    // Conflicts in other files do not affect the outcome for this one.
    return this._conflicts.has(absolutePath)
      ? fail(this._conflictMessage([absolutePath]))
      : result.onSuccess(() => succeed(absolutePath));
  }

  /**
   * Restores snapshotted items back into the live dirty sets so they
   * are retried on the next sync attempt. Items that were added to
   * the live sets while the sync was in flight are preserved.
   */
  private _restoreUnsynced(deletions: Set<string>, dirty: Set<string>): void {
    for (const path of deletions) {
      this._pendingDeletions.add(path);
    }
    for (const path of dirty) {
      this._dirtyFiles.add(path);
    }
  }

  /**
   * Checks if there are any changes that the server has not confirmed. That includes
   * files a running sync is still sending and files in conflict.
   * @returns True if there are dirty files, false otherwise.
   */
  public isDirty(): boolean {
    return this.getDirtyPaths().length > 0;
  }

  /**
   * Gets the list of paths for all dirty files.
   * @returns An array of file paths that have been modified but not yet synchronized.
   */
  public getDirtyPaths(): string[] {
    return [
      ...new Set([
        ...this._dirtyFiles,
        ...this._pendingDeletions,
        ...this._inFlight,
        ...this._conflicts.keys()
      ])
    ];
  }

  public deleteFile(path: string): Result<boolean> {
    const absolutePath = this.resolveAbsolutePath(path);
    if (!this._isOnServer(absolutePath)) {
      return fail(this._outsidePrefixMessage(absolutePath));
    }
    const result = super.deleteFile(absolutePath);
    if (result.isFailure()) {
      return result;
    }

    this._dirtyFiles.delete(absolutePath);
    this._pendingDeletions.add(absolutePath);
    this._noteChange(absolutePath);

    if (!this._autoSync) {
      return result;
    }

    this._runAutoSyncTask(path).catch(() => undefined);
    return result;
  }

  /**
   * Saves file contents and marks the file as dirty for synchronization.
   * @param path - The path to the file.
   * @param contents - The new contents of the file.
   * @returns A result indicating success or failure.
   */
  public saveFileContents(path: string, contents: string): Result<string> {
    // Refused outside the prefix, by `fileIsMutable`.
    const absolutePath = this.resolveAbsolutePath(path);
    const result = super.saveFileContents(absolutePath, contents);
    if (result.isFailure()) {
      return result;
    }

    this._dirtyFiles.add(absolutePath);
    this._noteChange(absolutePath);
    if (!this._autoSync) {
      return result;
    }

    // fire-and-log-on-failure automatic sync for immediate persistence workflow
    this._runAutoSyncTask(path).catch(() => undefined);
    return result;
  }

  /**
   * Checks if a file is mutable (can be modified).
   * @param path - The path to the file.
   * @returns A detailed result indicating if the file is mutable and the reason.
   */
  public fileIsMutable(path: string): DetailedResult<boolean, FileTree.SaveDetail> {
    const absolutePath = this.resolveAbsolutePath(path);
    if (!this._isOnServer(absolutePath)) {
      return failWithDetail(this._outsidePrefixMessage(absolutePath), 'path-excluded');
    }
    const result = super.fileIsMutable(path);
    if (result.isSuccess() && result.value === true) {
      return succeedWithDetail(true, 'persistent');
    }
    return result;
  }

  /**
   * Makes an HTTP request to the specified resource path.
   * @param resourcePath - The path to the resource.
   * @param init - Optional request initialization options.
   * @returns A promise that resolves to a result containing the response data or an error message.
   */
  private async _request<T>(
    resourcePath: string,
    converter: Converter<T>,
    init?: RequestInit
  ): Promise<DetailedResult<T, IRequestFailure>> {
    const response = await this._fetchImpl(`${this._baseUrl}${resourcePath}`, {
      headers: {
        'Content-Type': 'application/json',
        ...(this._userId ? { 'X-User-Id': this._userId } : {}),
        /* c8 ignore next 1 - defensive coding: init.headers is never set by current callers */
        ...(init?.headers ?? {})
      },
      ...init
    }).catch((err: unknown) => ({ err }) as const);

    if ('err' in response) {
      const message = response.err instanceof Error ? response.err.message : String(response.err);
      return failWithDetail(message, {});
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const message = body
        ? `HTTP ${response.status}: ${body}`
        : `HTTP ${response.status} ${response.statusText}`;
      return failWithDetail(message, { status: response.status, body });
    }

    const json = await response.json().catch(() => undefined);
    if (json === undefined) {
      return failWithDetail('invalid JSON response', { status: response.status });
    }
    return converter
      .convert(json)
      .withErrorFormat((message) => `invalid response: ${message}`)
      .withFailureDetail<IRequestFailure>({ status: response.status });
  }

  /**
   * Wraps `_request` with retry logic for transient failures
   * (network errors, 503 service unavailable, etc.).
   */
  private async _requestWithRetry<T>(
    resourcePath: string,
    converter: Converter<T>,
    init?: RequestInit
  ): Promise<DetailedResult<T, IRequestFailure>> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const result = await this._request(resourcePath, converter, init);
      if (result.isSuccess() || attempt === maxAttempts) {
        return result;
      }
      // Retry on transient-looking errors
      const { status } = { ...result.detail };
      if (!HttpTreeAccessors._isTransient(result.message, status)) {
        return result;
      }
      // Exponential backoff: 500ms, 1000ms
      const delayMs = 500 * Math.pow(2, attempt - 1);
      this._logger.detail(
        `Retrying ${
          init?.method ?? 'GET'
        } ${resourcePath} after ${delayMs}ms (attempt ${attempt}/${maxAttempts})`
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    /* c8 ignore next 1 - defensive coding: loop always returns */
    return failWithDetail('retry loop exited unexpectedly');
  }

  /**
   * Tests whether the server rejected the contents of a save, so it cannot have stored
   * them. Other failures, such as an expired session, leave that open.
   */
  private static _isRefusal(failure: DetailedFailure<unknown, IRequestFailure>): boolean {
    const { status = 0 } = { ...failure.detail };
    return [400, 413, 422].includes(status) && !HttpTreeAccessors._isTransient(failure.message, status);
  }

  /**
   * Decides whether a failed request is worth retrying.
   *
   * @remarks
   * A status that is an answer in its own right decides the matter. For anything else
   * the text is searched too, because a server can report a lost database connection
   * under a general status such as 400 or 500.
   */
  private static _isTransient(message: string, status: number | undefined): boolean {
    if (status === 409 || status === 428) {
      return false;
    }
    const lowerMessage = message.toLowerCase();
    return (
      status === 502 ||
      status === 503 ||
      status === 429 ||
      ['disconnect', 'econnreset', 'failed to fetch', 'network'].some((s) => lowerMessage.includes(s))
    );
  }

  /**
   * Resolves a file response's `contents` to what should seed the in-memory tree:
   * raw bytes when the server says it sent base64, the string verbatim otherwise.
   *
   * @remarks
   * The branch is on **`response.encoding`, never on what was requested.** A
   * server that does not implement base64 ignores the query parameter and answers
   * in UTF-8; decoding that as base64 because we happened to ask would silently
   * corrupt every file. Trusting the response makes the same client correct
   * against both a byte-faithful server and a text-only one.
   */
  private static _decodeContents(
    filePath: string,
    response: IHttpStorageFileResponse
  ): Result<string | Uint8Array> {
    if (response.encoding !== 'base64') {
      return succeed(response.contents);
    }
    // Strict on purpose: a malformed payload here means the response is corrupt,
    // and the lenient `CryptoUtils.fromBase64` would salvage plausible-looking
    // garbage from it rather than saying so.
    return CryptoUtils.fromBase64Strict(response.contents).withErrorFormat(
      (message: string) => `${filePath}: malformed base64 in storage response: ${message}`
    );
  }

  /**
   * The files to build the tree from. The prefix directory is the root of the tree, so it
   * must exist even when the server has no files; the base class creates directories only
   * as the parents of files, or through `createDirectory` in a mutable tree, so an empty
   * prefixed tree is built with a placeholder file that the constructor then removes.
   */
  private static _withRoot<TCT extends string>(
    files: FileTree.IInMemoryFile<TCT>[],
    prefix: string
  ): FileTree.IInMemoryFile<TCT>[] {
    return files.length === 0 && prefix !== ''
      ? [{ path: HttpTreeAccessors._rootPlaceholder(prefix), contents: '' }]
      : files;
  }

  private static _rootPlaceholder(prefix: string): string {
    return `${prefix}/placeholder`;
  }

  /**
   * Normalizes the `prefix` parameter to the tree path of the server's root directory.
   */
  private static _normalizePrefix(prefix: string | undefined): Result<string> {
    if (prefix === undefined) {
      return succeed('');
    }
    const segments = prefix.split('/').filter((segment) => segment.length > 0);
    if (!prefix.startsWith('/')) {
      return fail(`${prefix}: prefix must be an absolute path`);
    }
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      return fail(`${prefix}: prefix must not contain '.' or '..'`);
    }
    return succeed(segments.map((segment) => `/${segment}`).join(''));
  }

  /**
   * Loads files from the HTTP backend for the specified directory path.
   * @param params - Configuration parameters for the HTTP tree accessors.
   * @param prefix - The tree path of the server's root directory.
   * @param directoryPath - The server path of the directory to load files from.
   * @returns A promise that resolves to a result containing the loaded files, by tree
   * path, or an error message.
   */
  private static async _loadFiles<TCT extends string = string>(
    params: IHttpTreeParams<TCT>,
    prefix: string,
    directoryPath: string
  ): Promise<Result<ILoadedFiles<TCT>>> {
    const listing = await this._requestWithParams(params, '/tree/children', treeChildrenResponse, {
      path: directoryPath,
      namespace: params.namespace
    });
    return listing.thenOnSuccess(async ({ children, versioned }) =>
      (
        await mapResultsAsync(
          children,
          async (item) =>
            item.type === 'directory'
              ? this._loadFiles<TCT>(params, prefix, item.path)
              : this._loadFile<TCT>(params, prefix, item.path),
          // One at a time, in listing order, as a server may expect.
          { concurrency: 1 }
        )
      ).onSuccess((loaded) =>
        succeed({
          files: loaded.flatMap((one) => one.files),
          versions: new Map(loaded.flatMap((one) => [...one.versions])),
          versioned: versioned === true
        })
      )
    );
  }

  /**
   * Loads one file from the HTTP backend.
   * @param params - Configuration parameters for the HTTP tree accessors.
   * @param prefix - The tree path of the server's root directory.
   * @param serverPath - The server path of the file.
   * @returns A promise that resolves to a result containing the file, by tree path, or an
   * error message.
   */
  private static async _loadFile<TCT extends string = string>(
    params: IHttpTreeParams<TCT>,
    prefix: string,
    serverPath: string
  ): Promise<Result<ILoadedFiles<TCT>>> {
    const treePath = `${prefix}/${serverPath.replace(/^\/+/, '')}`;
    const response = await this._requestWithParams(params, '/file', fileResponse, {
      path: serverPath,
      namespace: params.namespace,
      encoding: params.contentEncoding
    });
    return response.onSuccess((file) =>
      HttpTreeAccessors._decodeContents(serverPath, file).onSuccess((contents) =>
        succeed({
          files: [
            {
              path: treePath,
              contents,
              contentType: params.inferContentType?.(serverPath, file.contentType).orDefault()
            }
          ],
          versions: new Map(file.version === undefined ? [] : [[treePath, file.version]]),
          versioned: false
        })
      )
    );
  }

  /**
   * Makes an HTTP request with query parameters to the specified resource path.
   * @param params - Configuration parameters for the HTTP tree accessors.
   * @param resourcePath - The path to the resource.
   * @param query - Query parameters to include in the request.
   * @returns A promise that resolves to a result containing the response data or an error message.
   */
  private static async _requestWithParams<T>(
    params: IHttpTreeParams,
    resourcePath: string,
    converter: Converter<T>,
    query: Record<string, string | undefined>
  ): Promise<Result<T>> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        search.set(key, value);
      }
    }

    const fetchImpl = normalizeFetch(params.fetchImpl);
    const userIdHeaders: RequestInit | undefined = /* c8 ignore next */ params.userId
      ? { headers: { 'X-User-Id': params.userId } }
      : undefined;
    const response = await fetchImpl(
      `${params.baseUrl.replace(/\/$/, '')}${resourcePath}?${search.toString()}`,
      userIdHeaders
    ).catch((err: unknown) => ({ err }) as const);

    if ('err' in response) {
      const message = response.err instanceof Error ? response.err.message : String(response.err);
      return fail(message);
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const message = body
        ? `HTTP ${response.status}: ${body}`
        : `HTTP ${response.status} ${response.statusText}`;
      return fail(message);
    }

    const json = await response.json().catch(() => undefined);
    if (json === undefined) {
      return fail('invalid JSON response');
    }

    return converter.convert(json).withErrorFormat((message) => `invalid response: ${message}`);
  }
}
