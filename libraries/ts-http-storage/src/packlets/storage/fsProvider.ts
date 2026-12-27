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

import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

import {
  captureResult,
  type DetailedResult,
  fail,
  failWithDetail,
  type Result,
  succeed,
  succeedWithDetail
} from '@fgv/ts-utils';

import { KeyedLock } from './keyedLock';

import type {
  IConditionalHttpStorageProvider,
  IHttpStorageProvider,
  IStorageFileResponse,
  IStorageSyncResponse,
  IStorageTreeItem,
  IStorageVersionConflict,
  StorageContentEncoding,
  StorageFileVersion,
  StorageItemType
} from './model';
import type { IHttpStorageProviderFactory } from './provider';

/**
 * Options for creating filesystem-backed storage providers.
 * @public
 */
export interface IFsStorageProviderFactoryOptions {
  readonly rootPath: string;
}

function toItemType(stats: fs.Stats): StorageItemType {
  return stats.isDirectory() ? 'directory' : 'file';
}

/**
 * Serializes access to each file, keyed by absolute path. Shared by every provider
 * in the process because {@link FsStorageProviderFactory} creates one per request.
 */
const fileLock: KeyedLock = new KeyedLock();

/**
 * Ends the name of the temporary file a save writes before it replaces the target.
 * Directory listings leave such files out.
 */
const tempSuffix: string = '.fgv-storage-tmp';

/**
 * Tests whether a name is reserved for a save's temporary files. Anything from the first
 * `:` on is ignored, because Windows reads it as an alternate data stream of the same file,
 * and so are trailing dots and spaces, which Windows strips: `x.fgv-storage-tmp.` and
 * `x.fgv-storage-tmp::$DATA` name the same file as `x.fgv-storage-tmp` there. Such names
 * are reserved on every platform. The comparison ignores case, because the suffix names the
 * same file in any case on a case-insensitive filesystem.
 *
 * The trim is a loop rather than a regular expression so that its cost stays linear in
 * the length of a name taken from a request.
 */
function isReservedName(name: string): boolean {
  const colon = name.indexOf(':');
  const stream = colon < 0 ? name : name.slice(0, colon);
  let end = stream.length;
  while (end > 0 && (stream[end - 1] === '.' || stream[end - 1] === ' ')) {
    end--;
  }
  return stream.slice(0, end).toLowerCase().endsWith(tempSuffix);
}

/** What a replacement keeps from the file it replaces. */
interface IExistingFile {
  readonly mode: number;
  readonly gid: number;
}

function toVersion(contents: string | Buffer): StorageFileVersion {
  return createHash('sha256').update(contents).digest('hex');
}

/**
 * Filesystem-backed implementation of {@link IConditionalHttpStorageProvider}.
 *
 * @remarks
 * A file's version is a hash of its contents. The check and the write are one step
 * with respect to every `FsStorageProvider` in this process. Another process that
 * writes to the same directory can still get between them.
 *
 * A save writes a temporary file next to the target and renames it over the target, so
 * a failed write leaves the previous contents. If the process stops between the two
 * steps, the temporary file (named `.<uuid>.fgv-storage-tmp`) is left behind.
 * Listings leave such files out, and a path with a segment of that ending, ignoring case,
 * trailing dots and spaces and anything from a `:` on, cannot be read, saved, deleted or
 * created. The replacement keeps an existing file's read, write and execute bits and its
 * group, but not its setuid, setgid or sticky bits, extended ACLs or extended attributes,
 * and is owned by the server process's user. If the server may not, or the filesystem
 * cannot, give the new file the existing file's group, that save overwrites the file in
 * place instead, as before, which keeps all of its metadata but is not atomic. A save refuses a target that is a symbolic
 * link or has other hard links, which writing in place would have updated and replacing
 * would not, and any other target that is not a regular file. A conditional save or
 * delete checks this before it reads the target, so it never opens anything else.
 * @public
 */
export class FsStorageProvider implements IConditionalHttpStorageProvider {
  private readonly _rootPath: string;

  public constructor(rootPath: string) {
    this._rootPath = rootPath;
  }

  public async getItem(itemPath: string): Promise<Result<IStorageTreeItem>> {
    const resolved = this._resolveReadablePath(itemPath);
    if (resolved.isFailure()) {
      return fail(resolved.message);
    }
    try {
      const stats = await fsp.stat(resolved.value);
      return succeed(this._toTreeItem(itemPath, toItemType(stats)));
    } catch (err: unknown) {
      return fail(`${itemPath}: ${_toMessage(err)}`);
    }
  }

  public async getChildren(itemPath: string): Promise<Result<ReadonlyArray<IStorageTreeItem>>> {
    const resolved = this._resolveReadablePath(itemPath);
    if (resolved.isFailure()) {
      return fail(resolved.message);
    }
    try {
      const entries = await fsp.readdir(resolved.value, { withFileTypes: true });
      return _mapEntries(entries, itemPath);
    } catch (err: unknown) {
      return fail(`${itemPath}: ${_toMessage(err)}`);
    }
  }

  public async getFile(
    itemPath: string,
    encoding?: StorageContentEncoding
  ): Promise<Result<IStorageFileResponse>> {
    const resolved = this._resolveReadablePath(itemPath);
    if (resolved.isFailure()) {
      return fail(resolved.message);
    }
    return fileLock.run(resolved.value, async () => {
      try {
        const stats = await fsp.stat(resolved.value);
        if (!stats.isFile()) {
          return fail(`${itemPath}: not a file`);
        }
        const bytes = await fsp.readFile(resolved.value);
        const version = toVersion(bytes);
        // Byte-faithful only when asked: base64 carries the raw bytes intact. The
        // default branch below decodes as UTF-8 — lossy, but it is what every
        // existing caller already receives.
        if (encoding === 'base64') {
          return succeed({
            path: normalizeRequestPath(itemPath),
            contents: bytes.toString('base64'),
            encoding: 'base64' as const,
            version
          });
        }
        // Deliberately no `encoding` field on the default path: absent means `'utf8'`.
        // It also leaves a usable signal — a client that asked for base64 and got no
        // field back knows the request was not honoured, rather than having to guess.
        return succeed({
          path: normalizeRequestPath(itemPath),
          contents: bytes.toString('utf8'),
          version
        });
      } catch (err: unknown) {
        return fail(`${itemPath}: ${_toMessage(err)}`);
      }
    });
  }

  public async saveFile(
    itemPath: string,
    contents: string,
    contentType?: string
  ): Promise<Result<IStorageFileResponse>> {
    const resolved = this._resolveWritablePath(itemPath);
    if (resolved.isFailure()) {
      return fail(resolved.message);
    }
    return fileLock.run(resolved.value, () =>
      this._writeFile(itemPath, resolved.value, contents, contentType)
    );
  }

  public async saveFileIfVersion(
    itemPath: string,
    contents: string,
    // eslint-disable-next-line @rushstack/no-new-null -- JSON null on the wire means the file does not exist
    ifVersion: StorageFileVersion | null,
    contentType?: string
  ): Promise<DetailedResult<IStorageFileResponse, IStorageVersionConflict>> {
    const resolved = this._resolveWritablePath(itemPath);
    if (resolved.isFailure()) {
      return failWithDetail(resolved.message);
    }
    // The target is inspected before it is read, so that nothing but a regular file is
    // ever opened: reading a FIFO would wait for a writer while holding the lock.
    return fileLock.run(resolved.value, async () =>
      (await this._inspectTarget(itemPath, resolved.value, 'save')).thenOnSuccess(async (target) =>
        (await this._readVersionOf(itemPath, resolved.value, target))
          .onSuccess((current) =>
            // Contents that are already stored are not a conflict: this is what a client
            // sends when it retries a save whose response it never received.
            current !== ifVersion && current !== toVersion(contents)
              ? _conflict<StorageFileVersion | null>(itemPath, current)
              : succeedWithDetail(current)
          )
          .thenOnSuccess(() => this._replace(itemPath, resolved.value, contents, contentType, target))
      )
    );
  }

  public async deleteFile(itemPath: string): Promise<Result<boolean>> {
    const resolved = this._resolveWritablePath(itemPath);
    if (resolved.isFailure()) {
      return fail(resolved.message);
    }
    return fileLock.run(resolved.value, async () => {
      try {
        const stats = await fsp.stat(resolved.value);
        if (!stats.isFile()) {
          return fail(`${itemPath}: not a file`);
        }
        await fsp.unlink(resolved.value);
        return succeed(true);
      } catch (err: unknown) {
        return fail(`${itemPath}: ${_toMessage(err)}`);
      }
    });
  }

  public async deleteFileIfVersion(
    itemPath: string,
    ifVersion: StorageFileVersion
  ): Promise<DetailedResult<boolean, IStorageVersionConflict>> {
    const resolved = this._resolveWritablePath(itemPath);
    if (resolved.isFailure()) {
      return failWithDetail(resolved.message);
    }
    return fileLock.run(resolved.value, async () =>
      (await this._inspectTarget(itemPath, resolved.value, 'delete')).thenOnSuccess(async (target) =>
        (await this._readVersionOf(itemPath, resolved.value, target)).thenOnSuccess(async (current) => {
          if (current === null) {
            return succeedWithDetail<boolean, IStorageVersionConflict>(false);
          }
          return current === ifVersion
            ? this._unlink(itemPath, resolved.value)
            : _conflict(itemPath, current);
        })
      )
    );
  }

  public async createDirectory(itemPath: string): Promise<Result<IStorageTreeItem>> {
    const resolved = this._resolveWritablePath(itemPath);
    if (resolved.isFailure()) {
      return fail(resolved.message);
    }
    try {
      await fsp.mkdir(resolved.value, { recursive: true });
      return succeed(this._toTreeItem(itemPath, 'directory'));
    } catch (err: unknown) {
      return fail(`${itemPath}: ${_toMessage(err)}`);
    }
  }

  public async sync(): Promise<Result<IStorageSyncResponse>> {
    return succeed({ synced: 0 });
  }

  /**
   * Reads a file's current version, or `null` if there is no such file. The caller
   * must hold the file's lock.
   */
  private async _readVersion(
    itemPath: string,
    absolutePath: string
  ): Promise<DetailedResult<StorageFileVersion | null, IStorageVersionConflict>> {
    try {
      return succeedWithDetail(toVersion(await fsp.readFile(absolutePath)));
    } catch (err: unknown) {
      return _isNotFound(err) ? succeedWithDetail(null) : failWithDetail(`${itemPath}: ${_toMessage(err)}`);
    }
  }

  /**
   * Reads the version of a target that `_inspectTarget` found, without opening anything
   * when it found nothing. The caller must hold the file's lock.
   */
  private async _readVersionOf(
    itemPath: string,
    absolutePath: string,
    target: IExistingFile | undefined
  ): Promise<DetailedResult<StorageFileVersion | null, IStorageVersionConflict>> {
    return target === undefined ? succeedWithDetail(null) : this._readVersion(itemPath, absolutePath);
  }

  /**
   * Deletes a file. The caller must hold the file's lock.
   */
  private async _unlink(
    itemPath: string,
    absolutePath: string
  ): Promise<DetailedResult<boolean, IStorageVersionConflict>> {
    try {
      await fsp.unlink(absolutePath);
      return succeedWithDetail(true);
    } catch (err: unknown) {
      return failWithDetail(`${itemPath}: ${_toMessage(err)}`);
    }
  }

  /**
   * Writes a file unconditionally. The caller must hold the file's lock.
   *
   * @remarks
   * Saves are atomic replacements, unless the server cannot give the new file the
   * existing file's group: then that file is overwritten in place, as before, which is not
   * atomic. See `_replace`.
   */
  private async _writeFile(
    itemPath: string,
    absolutePath: string,
    contents: string,
    contentType?: string
  ): Promise<DetailedResult<IStorageFileResponse, IStorageVersionConflict>> {
    return (await this._inspectTarget(itemPath, absolutePath, 'save')).thenOnSuccess((target) =>
      this._replace(itemPath, absolutePath, contents, contentType, target)
    );
  }

  /**
   * Replaces a file that `_inspectTarget` allowed, or creates it. The caller must hold the
   * file's lock.
   *
   * @remarks
   * The contents go to a temporary file in the same directory, which then replaces the
   * target, so a write that fails part way leaves the previous contents intact rather
   * than a truncated file. The temporary file is created readable only by its owner and,
   * when the target exists, takes the target's read, write and execute bits and, except on
   * Windows, its group before it replaces it. Setuid, setgid and sticky bits, extended ACLs
   * and extended attributes are not carried over, and the replacement is owned by the
   * server process's user.
   *
   * When the server may not, or the filesystem cannot, give the temporary file the target's
   * group, the target's mode bits would apply to a different group, so the temporary file
   * is removed and the target is overwritten in place instead. That keeps its inode, owner,
   * group, mode and ACLs, but is not atomic: a write that fails part way can leave it
   * truncated. It never recreates the file, so a save of a file deleted by something other
   * than this server after it was inspected fails with `ENOENT`.
   */
  private async _replace(
    itemPath: string,
    absolutePath: string,
    contents: string,
    contentType: string | undefined,
    target: IExistingFile | undefined
  ): Promise<DetailedResult<IStorageFileResponse, IStorageVersionConflict>> {
    const directory = path.dirname(absolutePath);
    const tempPath = path.join(directory, `.${randomUUID()}${tempSuffix}`);
    let created = false;
    try {
      await fsp.mkdir(directory, { recursive: true });
      // 'wx' never opens a file or link already at the temporary name.
      const handle = await fsp.open(tempPath, 'wx', target === undefined ? 0o666 : 0o600);
      created = true;
      let keptGroup = true;
      try {
        await handle.writeFile(contents, 'utf8');
        if (target !== undefined) {
          await handle.chmod(target.mode);
          keptGroup = await _keepGroup(handle, target.gid);
        }
      } finally {
        await handle.close();
      }
      if (keptGroup) {
        await fsp.rename(tempPath, absolutePath);
      } else {
        await fsp.rm(tempPath, { force: true });
        created = false;
        await _overwriteInPlace(absolutePath, contents);
      }
      return succeedWithDetail<IStorageFileResponse, IStorageVersionConflict>({
        path: normalizeRequestPath(itemPath),
        contents,
        contentType,
        version: toVersion(contents)
      });
    } catch (err: unknown) {
      if (created) {
        await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      }
      return failWithDetail<IStorageFileResponse, IStorageVersionConflict>(`${itemPath}: ${_toMessage(err)}`);
    }
  }

  /**
   * Finds whether the item at a path may be read and then saved or deleted, without
   * opening it.
   * @returns The existing file's read, write and execute bits and group, which a
   * replacement keeps; `undefined` if there is no such item; or `Failure` if the item is a
   * symbolic link or anything else that is not a regular file, or, for a save, a file with
   * other hard links.
   */
  private async _inspectTarget(
    itemPath: string,
    absolutePath: string,
    purpose: 'save' | 'delete'
  ): Promise<DetailedResult<IExistingFile | undefined, IStorageVersionConflict>> {
    try {
      const stats = await fsp.lstat(absolutePath);
      if (stats.isSymbolicLink()) {
        return failWithDetail(`${itemPath}: is a symbolic link, which a ${purpose} would not follow`);
      }
      if (!stats.isFile()) {
        return failWithDetail(`${itemPath}: is not a regular file`);
      }
      if (purpose === 'save' && stats.nlink > 1) {
        return failWithDetail(`${itemPath}: has other hard links, which a save would not update`);
      }
      return succeedWithDetail({ mode: stats.mode % 0o1000, gid: stats.gid });
    } catch (err: unknown) {
      return _isNotFound(err)
        ? succeedWithDetail(undefined)
        : failWithDetail(`${itemPath}: ${_toMessage(err)}`);
    }
  }

  /**
   * Resolves the path of an item to save, delete or create. A path with any segment that
   * ends like a save's temporary file is refused, because listings leave such items out.
   */
  private _resolveWritablePath(requestPath: string): Result<string> {
    return this._resolveAbsolutePath(requestPath).onSuccess((resolved) =>
      this._isReserved(resolved)
        ? fail(`${requestPath}: names ending in ${tempSuffix} are reserved for temporary files`)
        : succeed(resolved)
    );
  }

  /**
   * Resolves the path of an item to read. An item reserved for temporary files is not
   * found, as it is not listed.
   */
  private _resolveReadablePath(requestPath: string): Result<string> {
    return this._resolveAbsolutePath(requestPath).onSuccess((resolved) =>
      this._isReserved(resolved) ? fail(`${requestPath}: not found`) : succeed(resolved)
    );
  }

  /** Tests whether any segment of a resolved path, below the root, names a temporary file. */
  private _isReserved(resolved: string): boolean {
    return path.relative(this._rootPath, resolved).split(path.sep).some(isReservedName);
  }

  private _resolveAbsolutePath(requestPath: string): Result<string> {
    const normalized = normalizeRequestPath(requestPath);
    const candidate = path.resolve(this._rootPath, `.${normalized}`);
    const relative = path.relative(this._rootPath, candidate);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      return fail(`${requestPath}: path is outside storage root`);
    }
    return succeed(candidate);
  }

  private _toTreeItem(itemPath: string, type: StorageItemType): IStorageTreeItem {
    const normalizedPath = normalizeRequestPath(itemPath);
    const name = normalizedPath === '/' ? '/' : path.posix.basename(normalizedPath);
    return {
      path: normalizedPath,
      name,
      type
    };
  }
}

function _mapEntries(
  entries: ReadonlyArray<fs.Dirent>,
  parentPath: string
): Result<ReadonlyArray<IStorageTreeItem>> {
  const normalizedParent = normalizeRequestPath(parentPath);
  const visible = entries.filter((entry) => !isReservedName(entry.name));
  const items: IStorageTreeItem[] = visible.map((entry) => {
    const isDirectory = entry.isDirectory();
    const childPath = normalizedParent === '/' ? `/${entry.name}` : `${normalizedParent}/${entry.name}`;
    return {
      path: childPath,
      name: entry.name,
      type: isDirectory ? 'directory' : 'file'
    };
  });
  return succeed(items);
}

function _conflict<T>(
  itemPath: string,
  // eslint-disable-next-line @rushstack/no-new-null -- JSON null on the wire means the file does not exist
  currentVersion: StorageFileVersion | null
): DetailedResult<T, IStorageVersionConflict> {
  return failWithDetail(
    `${itemPath}: ${currentVersion === null ? 'file was deleted' : 'file has changed'} since it was read`,
    { code: 'version-conflict', currentVersion }
  );
}

/**
 * Errors from `chown` that mean the server may not give a file a group, or that the
 * filesystem does not support groups, rather than that something went wrong.
 */
const groupNotKept: readonly string[] = ['EPERM', 'EINVAL', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'];

/**
 * Gives a file the group of the file it will replace.
 * @returns `true` if the file has that group, `false` if the server may not, or the
 * filesystem cannot, give it that group. Any other error rejects.
 */
async function _keepGroup(handle: fsp.FileHandle, gid: number): Promise<boolean> {
  if (process.platform === 'win32' || (await handle.stat()).gid === gid) {
    return true;
  }
  return handle.chown(-1, gid).then(
    () => true,
    (err: unknown) => (groupNotKept.some((code) => _hasCode(err, code)) ? false : Promise.reject(err))
  );
}

/**
 * Overwrites an existing regular file in place, keeping its inode and metadata. Never
 * creates the file and never follows a symbolic link to it.
 */
async function _overwriteInPlace(absolutePath: string, contents: string): Promise<void> {
  const { O_WRONLY, O_TRUNC, O_NOFOLLOW } = fs.constants;
  // Distinct flag bits, so their sum is their union.
  const handle = await fsp.open(absolutePath, O_WRONLY + O_TRUNC + O_NOFOLLOW);
  try {
    await handle.writeFile(contents, 'utf8');
  } finally {
    await handle.close();
  }
}

function _hasCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === code;
}

function _isNotFound(err: unknown): boolean {
  return _hasCode(err, 'ENOENT');
}

function _toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Normalizes a request path to a consistent POSIX format.
 * @public
 */
export function normalizeRequestPath(requestPath: string): string {
  if (requestPath.length === 0) {
    return '/';
  }
  const normalized = path.posix.normalize(requestPath.startsWith('/') ? requestPath : `/${requestPath}`);
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

/**
 * Namespace-aware provider factory backed by filesystem directories.
 * @public
 */
export class FsStorageProviderFactory implements IHttpStorageProviderFactory {
  private readonly _rootPath: string;

  public constructor(options: IFsStorageProviderFactoryOptions) {
    this._rootPath = path.resolve(options.rootPath);
  }

  public forNamespace(namespace?: string): Result<IHttpStorageProvider> {
    const safeNamespace = sanitizeNamespace(namespace);
    if (safeNamespace.isFailure()) {
      return fail(safeNamespace.message);
    }

    const namespaceRoot = path.resolve(this._rootPath, safeNamespace.value);
    const relative = path.relative(this._rootPath, namespaceRoot);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      return fail(`namespace '${safeNamespace.value}' is outside root`);
    }

    const ensureResult = captureResult(() => fs.mkdirSync(namespaceRoot, { recursive: true }));
    if (ensureResult.isFailure()) {
      return fail(`namespace '${safeNamespace.value}': ${ensureResult.message}`);
    }

    return succeed(new FsStorageProvider(namespaceRoot));
  }
}

/**
 * Sanitize namespace path segment.
 * @public
 */
export function sanitizeNamespace(namespace?: string): Result<string> {
  if (!namespace || namespace.trim().length === 0) {
    return succeed('default');
  }
  const trimmed = namespace.trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
    return fail(`namespace '${namespace}': only [a-zA-Z0-9._-] allowed`);
  }
  return succeed(trimmed);
}
