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
  Result,
  succeed,
  fail,
  DetailedResult,
  succeedWithDetail,
  Logging,
  captureAsyncResult
} from '@fgv/ts-utils';
import { FileTree } from '@fgv/ts-json-base';
import { FileSystemDirectoryHandle, FileSystemFileHandle } from '../file-api-types';

/** The disk operation that brings one file up to date. */
type SyncOperation = 'save' | 'delete';

/**
 * Options for creating persistent file trees.
 * @public
 */
export interface IFileSystemAccessTreeParams<TCT extends string = string>
  extends FileTree.IFileTreeInitParams<TCT> {
  /**
   * Automatically sync changes to disk immediately after each save.
   * If false, changes are batched and written on explicit syncToDisk() call.
   * @defaultValue false
   */
  autoSync?: boolean;

  /**
   * Require write permission on the directory handle.
   * If true, fails if write permission cannot be obtained.
   * If false, falls back to read-only mode.
   * @defaultValue true
   */
  requireWritePermission?: boolean;

  /**
   * Override the path at which the file is stored in the tree (for fromFileHandle).
   * Must be an absolute path (e.g., '/data/confections/common.yaml').
   * If omitted, defaults to `/<filename>`.
   */
  filePath?: string;

  /** Optional logger for auto-sync and persistence failures. */
  logger?: Logging.LogReporter<unknown>;
}

/**
 * Implementation of `FileTree.IPersistentFileTreeAccessors` that uses the File System Access API
 * to provide persistent file editing in browsers.
 *
 * @remarks
 * Supports the read half of the optional binary capability
 * (`FileTree.IBinaryFileTreeAccessors`) — narrow with
 * `FileTree.isBinaryAccessors` and call `getFileBytes()` to
 * read a file's bytes without going through a lenient UTF-8 decode.
 *
 * Byte *writes* are not supported yet: files are loaded via `File.text()` and synced
 * back as text, so the in-memory layer holds no byte-native representation to write
 * into. Enabling them is additive and does not change this class's read behaviour.
 * @public
 */
export class FileSystemAccessTreeAccessors<TCT extends string = string>
  extends FileTree.InMemoryTreeAccessors<TCT>
  implements FileTree.IPersistentFileTreeAccessors<TCT>, FileTree.IBinaryFileTreeAccessors<TCT>
{
  private readonly _handles: Map<string, FileSystemFileHandle>;
  private readonly _rootDir: FileSystemDirectoryHandle;
  /** Files saved locally and not yet written, each with the number of its latest change. */
  private readonly _dirtyFiles: Map<string, number>;
  /** Files deleted locally and not yet removed from disk, each with the number of its latest change. */
  private readonly _pendingDeletions: Map<string, number>;
  private _lastChange: number = 0;
  /** Settles once every disk operation started so far has ended. */
  private _diskQueue: Promise<unknown> = Promise.resolve();
  private readonly _autoSync: boolean;
  private readonly _hasWritePermission: boolean;
  private readonly _logger: Logging.LogReporter<unknown>;

  /**
   * Protected constructor for FileSystemAccessTreeAccessors.
   * @param files - An array of in-memory files to include in the tree.
   * @param rootDir - The root directory handle.
   * @param handles - Map of file paths to their handles.
   * @param params - Optional params for the tree.
   * @param hasWritePermission - Whether write permission was granted.
   */
  protected constructor(
    files: FileTree.IInMemoryFile<TCT>[],
    rootDir: FileSystemDirectoryHandle,
    handles: Map<string, FileSystemFileHandle>,
    params: IFileSystemAccessTreeParams<TCT> | undefined,
    hasWritePermission: boolean
  ) {
    super(files, params);
    this._rootDir = rootDir;
    // Handles are looked up by the normalized path saves and deletes record, so key them the same way.
    this._handles = new Map([...handles].map(([path, handle]) => [this.resolveAbsolutePath(path), handle]));
    this._dirtyFiles = new Map();
    this._pendingDeletions = new Map();
    /* c8 ignore next 3 - intermittent branch coverage: ?? fallback branches in constructor */
    this._autoSync = params?.autoSync ?? false;
    this._hasWritePermission = hasWritePermission;
    this._logger = params?.logger ?? new Logging.LogReporter<unknown>();
  }

  private async _runAutoSyncTask(path: string, operation: SyncOperation): Promise<void> {
    try {
      const result = await this._syncPath(path);
      if (result.isFailure()) {
        this._logger.error(`Auto-${result.detail} failed for ${path}: ${result.message}`);
      }
    } catch (err) {
      this._logger.error(`Auto-${operation} threw for ${path}: ${String(err)}`);
    }
  }

  /**
   * Creates a new FileSystemAccessTreeAccessors instance from a directory handle.
   * @param dirHandle - The FileSystemDirectoryHandle to load files from.
   * @param params - Optional parameters including autoSync and permission settings.
   * @returns Promise resolving to a FileSystemAccessTreeAccessors instance.
   * @public
   */
  public static async fromDirectoryHandle<TCT extends string = string>(
    dirHandle: FileSystemDirectoryHandle,
    params?: IFileSystemAccessTreeParams<TCT>
  ): Promise<Result<FileSystemAccessTreeAccessors<TCT>>> {
    try {
      // Check write permission
      const hasWritePermission = await this._checkWritePermission(dirHandle);

      /* c8 ignore next 3 - coverage intermittently missed in full suite */
      if (!hasWritePermission && (params?.requireWritePermission ?? true)) {
        return fail('Write permission required but not granted');
      }

      // Load all files from the directory (always use '/' as base, prefix is handled by parent)
      const { files, handles } = await this._loadDirectory<TCT>(dirHandle, '/', params);

      // Enable tree mutability when write permission is granted and caller didn't explicitly set mutable
      const effectiveParams: IFileSystemAccessTreeParams<TCT> = {
        ...params,
        mutable: params?.mutable ?? (hasWritePermission ? true : false)
      };

      return succeed(
        new FileSystemAccessTreeAccessors<TCT>(files, dirHandle, handles, effectiveParams, hasWritePermission)
      );
      /* c8 ignore next 4 - defensive: outer catch for unexpected errors */
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail(`Failed to create FileSystemAccessTreeAccessors: ${message}`);
    }
  }

  /**
   * Creates a new FileSystemAccessTreeAccessors instance from a single file handle.
   *
   * The resulting tree contains exactly one file at `/<filename>`.
   * `syncToDisk()` writes changes back to the original file via the File System Access API.
   * New file creation is not supported on this tree (no parent directory handle).
   *
   * @param fileHandle - The FileSystemFileHandle to load.
   * @param params - Optional parameters including autoSync and permission settings.
   * @returns Promise resolving to a FileSystemAccessTreeAccessors instance.
   * @public
   */
  public static async fromFileHandle<TCT extends string = string>(
    fileHandle: FileSystemFileHandle,
    params?: IFileSystemAccessTreeParams<TCT>
  ): Promise<Result<FileSystemAccessTreeAccessors<TCT>>> {
    try {
      const hasWritePermission = await this._checkFileWritePermission(fileHandle);

      /* c8 ignore next 1 - intermittent branch coverage: ?? true fallback */
      if (!hasWritePermission && (params?.requireWritePermission ?? true)) {
        return fail('Write permission required but not granted');
      }

      const file = await fileHandle.getFile();
      const contents = await file.text();
      const path = params?.filePath ?? `/${fileHandle.name}`;
      /* c8 ignore next 3 - intermittent branch coverage: ternary for inferContentType */
      const contentType = params?.inferContentType
        ? params.inferContentType(path, file.type).orDefault()
        : undefined;

      const files: FileTree.IInMemoryFile<TCT>[] = [{ path, contents, contentType }];
      const handles = new Map<string, FileSystemFileHandle>([[path, fileHandle]]);

      const dummyRoot = {} as FileSystemDirectoryHandle;
      const effectiveParams: IFileSystemAccessTreeParams<TCT> = {
        ...params,
        /* c8 ignore next 1 - intermittent branch coverage: ?? false fallback */
        mutable: hasWritePermission ? true : params?.mutable ?? false
      };

      return succeed(
        new FileSystemAccessTreeAccessors<TCT>(files, dummyRoot, handles, effectiveParams, hasWritePermission)
      );
    } catch (error) {
      /* c8 ignore next 1 - intermittent branch coverage: error instanceof Error false branch */
      const message = error instanceof Error ? error.message : String(error);
      return fail(`Failed to create FileSystemAccessTreeAccessors from file: ${message}`);
    }
  }

  /**
   * Check if the directory handle has write permission.
   * @param handle - The directory handle to check.
   * @returns Promise resolving to true if write permission is granted.
   * @internal
   */
  private static async _checkWritePermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
    try {
      const permission = await handle.queryPermission({ mode: 'readwrite' });

      if (permission === 'granted') {
        return true;
      }

      if (permission === 'prompt') {
        const requested = await handle.requestPermission({ mode: 'readwrite' });
        return requested === 'granted';
      }

      return false;
    } catch (error) {
      // Permission API might not be available or might throw
      return false;
    }
  }

  /**
   * Check if the file handle has write permission.
   * @param handle - The file handle to check.
   * @returns Promise resolving to true if write permission is granted.
   * @internal
   */
  private static async _checkFileWritePermission(handle: FileSystemFileHandle): Promise<boolean> {
    try {
      const permission = await handle.queryPermission({ mode: 'readwrite' });

      if (permission === 'granted') {
        return true;
      }

      if (permission === 'prompt') {
        const requested = await handle.requestPermission({ mode: 'readwrite' });
        return requested === 'granted';
      }

      return false;
    } catch (error) {
      return false;
    }
  }

  /**
   * Load all files from a directory handle recursively.
   * @param dirHandle - The directory handle to load from.
   * @param basePath - The base path for files.
   * @param params - Optional parameters.
   * @returns Promise resolving to files and handles.
   * @internal
   */
  private static async _loadDirectory<TCT extends string = string>(
    dirHandle: FileSystemDirectoryHandle,
    basePath: string,
    params?: IFileSystemAccessTreeParams<TCT>
  ): Promise<{ files: FileTree.IInMemoryFile<TCT>[]; handles: Map<string, FileSystemFileHandle> }> {
    const files: FileTree.IInMemoryFile<TCT>[] = [];
    const handles = new Map<string, FileSystemFileHandle>();

    for await (const [name, handle] of dirHandle.entries()) {
      if (handle.kind === 'file') {
        const fileHandle = handle as FileSystemFileHandle;
        const file = await fileHandle.getFile();
        const contents = await file.text();
        const path = this._joinPath(basePath, name);
        /* c8 ignore next 2 - coverage intermittently missed in full suite */
        const contentType = params?.inferContentType
          ? params.inferContentType(path, file.type).orDefault()
          : undefined;

        files.push({ path, contents, contentType });
        handles.set(path, fileHandle);
      } else if (handle.kind === 'directory') {
        const subDirHandle = handle as FileSystemDirectoryHandle;
        const subPath = this._joinPath(basePath, name);
        const subResult = await this._loadDirectory<TCT>(subDirHandle, subPath, params);
        files.push(...subResult.files);
        for (const [path, fileHandle] of subResult.handles) {
          handles.set(path, fileHandle);
        }
      }
    }

    return { files, handles };
  }

  /**
   * Join path segments.
   * @param base - The base path.
   * @param name - The name to append.
   * @returns The joined path.
   * @internal
   */
  private static _joinPath(base: string, name: string): string {
    const normalized = base.endsWith('/') ? base.slice(0, -1) : base;
    return `${normalized}/${name}`;
  }

  /**
   * Implements `FileTree.IPersistentFileTreeAccessors.syncToDisk`
   *
   * @remarks
   * Includes changes made while it runs, and waits for automatic syncs that are still
   * running, so it returns only once nothing is left to sync: a file that keeps changing
   * keeps it running. A file that fails does not stop the others: it stays dirty, and is not
   * tried again until the next sync, even if it changes before this one ends. A failure is
   * not reported if an automatic sync has brought the file up to date by the time this
   * returns.
   */
  public async syncToDisk(): Promise<Result<void>> {
    if (!this._hasWritePermission) {
      return fail('Write permission not granted - cannot sync to disk');
    }

    const failures = new Map<string, string>();
    const nextPath = (): string | undefined =>
      [...this._pendingDeletions.keys(), ...this._dirtyFiles.keys()].find((path) => !failures.has(path));

    for (let path = nextPath(); path !== undefined; path = nextPath()) {
      const result = await this._syncPath(path);
      if (result.isFailure()) {
        const label = result.detail === 'delete' ? `delete ${path}` : path;
        failures.set(path, `${label}: ${result.message}`);
      }
    }

    const remaining = [...failures.entries()]
      .filter(([path]) => this._dirtyFiles.has(path) || this._pendingDeletions.has(path))
      .map(([, message]) => message);
    return remaining.length > 0
      ? fail(`Failed to sync ${remaining.length} file(s):\n${remaining.join('\n')}`)
      : succeed(undefined);
  }

  /**
   * Brings one file on disk up to date, after any disk operation that is already running.
   * Does nothing if that has happened by the time its turn comes.
   * @param path - The path of the file.
   * @returns Promise resolving to success or failure, with the operation chosen at its turn
   * as detail.
   * @internal
   */
  private async _syncPath(path: string): Promise<DetailedResult<void, SyncOperation>> {
    const operation = this._diskQueue.then(() =>
      this._pendingDeletions.has(path)
        ? this._syncChange(path, this._pendingDeletions, 'delete', () => this._deleteFileFromDisk(path))
        : this._syncChange(path, this._dirtyFiles, 'save', () => this._syncFile(path))
    );
    this._diskQueue = operation.catch(() => undefined);
    return operation;
  }

  /**
   * Carries out one pending change, and forgets it only if it succeeded and the file was
   * not changed again in the meantime.
   * @param path - The path of the file.
   * @param pending - The pending changes that this one belongs to.
   * @param operation - The operation that carries out the change.
   * @param action - Carries out the change on disk.
   * @returns Promise resolving to success or failure, with `operation` as detail.
   * @internal
   */
  private async _syncChange(
    path: string,
    pending: Map<string, number>,
    operation: SyncOperation,
    action: () => Promise<Result<void>>
  ): Promise<DetailedResult<void, SyncOperation>> {
    const change = pending.get(path);
    if (change === undefined) {
      return succeedWithDetail(undefined, operation);
    }
    const result = await action();
    if (result.isSuccess() && pending.get(path) === change) {
      pending.delete(path);
    }
    // A failure no longer matters if a save was overtaken by a deletion, or the reverse.
    return (pending.has(path) ? result : succeed(undefined)).withDetail(operation);
  }

  /**
   * Implements `FileTree.IPersistentFileTreeAccessors.isDirty`
   */
  public isDirty(): boolean {
    return this._dirtyFiles.size > 0 || this._pendingDeletions.size > 0;
  }

  /**
   * Implements `FileTree.IPersistentFileTreeAccessors.getDirtyPaths`
   */
  public getDirtyPaths(): string[] {
    return [...this._dirtyFiles.keys(), ...this._pendingDeletions.keys()];
  }

  /**
   * Override deleteFile to track pending deletions for syncToDisk.
   */
  public deleteFile(path: string): Result<boolean> {
    // Every spelling of a path has to record its changes under the same key.
    const absolutePath = this.resolveAbsolutePath(path);
    const result = super.deleteFile(absolutePath);
    if (result.isSuccess()) {
      this._dirtyFiles.delete(absolutePath);
      this._handles.delete(absolutePath);

      if (this._hasWritePermission) {
        this._pendingDeletions.set(absolutePath, ++this._lastChange);

        if (this._autoSync) {
          this._runAutoSyncTask(absolutePath, 'delete').catch(() => undefined);
        }
      }
    }
    return result;
  }

  /**
   * Implements `FileTree.IMutableFileTreeAccessors.saveFileContents`
   */
  public saveFileContents(path: string, contents: string): Result<string> {
    // Every spelling of a path has to record its changes under the same key.
    const absolutePath = this.resolveAbsolutePath(path);
    // Call parent to update in-memory state
    const result = super.saveFileContents(absolutePath, contents);

    if (result.isSuccess() && this._hasWritePermission) {
      // Writing the file replaces whatever is on disk, so there is nothing left to delete first.
      this._pendingDeletions.delete(absolutePath);
      // Move it to the end, so that a file that keeps changing does not hold up the others.
      this._dirtyFiles.delete(absolutePath);
      this._dirtyFiles.set(absolutePath, ++this._lastChange);

      // Auto-sync if enabled
      if (this._autoSync) {
        // Fire and log-on-failure; don't block the save path.
        this._runAutoSyncTask(absolutePath, 'save').catch(() => undefined);
      }
    }

    return result;
  }

  /**
   * Implements `FileTree.IMutableFileTreeAccessors.fileIsMutable`
   */
  public fileIsMutable(path: string): DetailedResult<boolean, FileTree.SaveDetail> {
    const baseResult = super.fileIsMutable(path);

    if (baseResult.isSuccess() && baseResult.detail === 'transient' && this._hasWritePermission) {
      // Upgrade to 'persistent' if we have write permission
      return succeedWithDetail(true, 'persistent');
    }

    return baseResult;
  }

  /**
   * Sync a single file to disk.
   * @param path - The path of the file to sync.
   * @returns Promise resolving to success or failure.
   * @internal
   */
  private async _syncFile(path: string): Promise<Result<void>> {
    const handle = this._handles.get(path);
    if (!handle) {
      return this._createAndWriteFile(path);
    }

    const contents = this.getFileContents(path);
    if (contents.isFailure()) {
      return fail(contents.message);
    }

    try {
      const writable = await handle.createWritable();
      await writable.write(contents.value);
      await writable.close();
      return succeed(undefined);
      /* c8 ignore next 4 - coverage intermittently missed in full suite */
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail(`Failed to write file: ${message}`);
    }
  }

  /**
   * Delete a file from disk using the File System Access API.
   * @param path - The path of the file to delete.
   * @returns Promise resolving to success or failure.
   * @internal
   */
  private async _deleteFileFromDisk(path: string): Promise<Result<void>> {
    try {
      const absolutePath = this.resolveAbsolutePath(path);
      const parts = absolutePath.split('/').filter((p) => p.length > 0);
      const filename = parts.pop();

      /* c8 ignore next 3 - defensive: invalid path */
      if (!filename) {
        return fail(`Invalid file path: ${path}`);
      }

      // Navigate to the parent directory
      let currentDir = this._rootDir;
      for (const part of parts) {
        currentDir = await currentDir.getDirectoryHandle(part);
      }

      await currentDir.removeEntry(filename);
      // A write that was running when the file was deleted may have added its handle again.
      this._handles.delete(path);
      return succeed(undefined);
    } catch (error) {
      if (error instanceof Error && error.name === 'NotFoundError' && (await this._isRootAvailable())) {
        // Already gone, or never written.
        this._handles.delete(path);
        return succeed(undefined);
      }
      const message = error instanceof Error ? error.message : String(error);
      return fail(`Failed to delete file ${path}: ${message}`);
    }
  }

  /**
   * Tests whether the root directory can still be read. If it was moved or its drive was
   * disconnected, every file in it looks missing.
   * @internal
   */
  private async _isRootAvailable(): Promise<boolean> {
    return (await captureAsyncResult(() => this._rootDir.entries().next())).isSuccess();
  }

  /**
   * Create a new file and write its contents.
   * @param path - The path of the file to create.
   * @returns Promise resolving to success or failure.
   * @internal
   */
  private async _createAndWriteFile(path: string): Promise<Result<void>> {
    try {
      // Parse path to get directory and filename
      const absolutePath = this.resolveAbsolutePath(path);
      const parts = absolutePath.split('/').filter((p) => p.length > 0);
      const filename = parts.pop();

      /* c8 ignore next 3 - coverage intermittently missed in full suite */
      if (!filename) {
        return fail(`Invalid file path: ${path}`);
      }

      // Navigate/create directory structure
      let currentDir = this._rootDir;
      for (const part of parts) {
        currentDir = await currentDir.getDirectoryHandle(part, { create: true });
      }

      // Create file and write contents
      const fileHandle = await currentDir.getFileHandle(filename, { create: true });
      this._handles.set(absolutePath, fileHandle);

      return this._syncFile(absolutePath);
      /* c8 ignore next 4 - coverage intermittently missed in full suite */
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail(`Failed to create file ${path}: ${message}`);
    }
  }
}
