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

import type { DetailedResult, Result } from '@fgv/ts-utils';

/**
 * Namespace identifier for scoped storage.
 * @public
 */
export type StorageNamespace = string;

/**
 * Storage item type.
 * @public
 */
export type StorageItemType = 'file' | 'directory';

/**
 * How a file's bytes are represented in the `contents` field on the wire.
 *
 * @remarks
 * - `'utf8'` — `contents` is the file decoded as UTF-8 text. This is the
 *   historical (and default) representation, and it is **lossy**: the decode is
 *   the lenient WHATWG one, so any byte sequence that is not valid UTF-8 has
 *   already been replaced by U+FFFD by the time it reaches the wire, and the
 *   substitution is not recoverable downstream.
 * - `'base64'` — `contents` is the file's bytes, base64-encoded. Byte-faithful
 *   and therefore the only representation over which a consumer can decide
 *   whether the stored bytes were valid UTF-8, or read genuinely binary content.
 *   Costs roughly 33% more payload.
 * @public
 */
export type StorageContentEncoding = 'utf8' | 'base64';

/**
 * Opaque token that identifies one stored state of a file.
 *
 * @remarks
 * Compare tokens only for equality. Each provider chooses its own form, and a
 * token means nothing to any other provider.
 * @public
 */
export type StorageFileVersion = string;

/**
 * Storage tree item metadata.
 * @public
 */
export interface IStorageTreeItem {
  readonly path: string;
  readonly name: string;
  readonly type: StorageItemType;
}

/**
 * Response for listing children.
 * @public
 */
export interface IStorageTreeChildrenResponse {
  readonly path: string;
  readonly children: ReadonlyArray<IStorageTreeItem>;

  /**
   * `true` when the provider supports conditional writes (see
   * {@link IConditionalHttpStorageProvider}). Absent otherwise.
   *
   * @remarks
   * A client must not send `ifVersion` to a server that has not said this: a
   * server that predates versions rejects the field as an invalid request.
   */
  readonly versioned?: boolean;
}

/**
 * Response for reading a file.
 * @public
 */
export interface IStorageFileResponse {
  readonly path: string;
  readonly contents: string;
  readonly contentType?: string;

  /**
   * How `contents` is encoded. Absent means `'utf8'`.
   *
   * @remarks
   * **This field describes what the server actually produced, not what the
   * client asked for**, and a client must branch on it rather than on its own
   * request. A provider that does not implement `'base64'` ignores the request
   * and answers with UTF-8 text; a client that base64-decoded on the strength of
   * having *asked* would corrupt every such response. Trusting the field instead
   * makes an older or simpler provider degrade to today's behavior rather than
   * to garbage.
   */
  readonly encoding?: StorageContentEncoding;

  /**
   * Version of the file that this response describes. Always present from a
   * {@link IConditionalHttpStorageProvider}, absent from any other provider.
   */
  readonly version?: StorageFileVersion;
}

/**
 * Request for path-based operations.
 * @public
 */
export interface IStoragePathRequest {
  readonly path: string;
  readonly namespace?: StorageNamespace;
}

/**
 * Request for reading a file, with an optional preferred content encoding.
 *
 * @remarks
 * `encoding` is a *preference*, not a demand: a provider that cannot honour it
 * answers in `'utf8'` and says so on {@link IStorageFileResponse.encoding}. The
 * response is the authority.
 * @public
 */
export interface IStorageReadFileRequest extends IStoragePathRequest {
  /**
   * Preferred wire encoding for the response's `contents`. Absent means `'utf8'`.
   *
   * @remarks
   * A preference, not a demand — see {@link IStorageFileResponse.encoding}, which
   * reports what the server actually produced and is the field a client must
   * branch on.
   */
  readonly encoding?: StorageContentEncoding;
}

/**
 * Request for writing file contents.
 * @public
 */
export interface IStorageWriteFileRequest extends IStoragePathRequest {
  readonly contents: string;
  readonly contentType?: string;

  /**
   * Makes the write conditional. A token means "only if the file is still at this
   * version"; `null` means "only if the file does not exist". Absent means
   * unconditional.
   */
  // eslint-disable-next-line @rushstack/no-new-null -- JSON null on the wire means the file does not exist
  readonly ifVersion?: StorageFileVersion | null;
}

/**
 * Request for deleting a file.
 * @public
 */
export interface IStorageDeleteFileRequest extends IStoragePathRequest {
  /**
   * Makes the delete conditional on the file still being at this version. Absent
   * means unconditional.
   */
  readonly ifVersion?: StorageFileVersion;
}

/**
 * Describes a conditional write that was refused because the file has changed.
 * @public
 */
export interface IStorageVersionConflict {
  readonly code: 'version-conflict';

  /**
   * The file's current version, or `null` if it does not exist.
   */
  // eslint-disable-next-line @rushstack/no-new-null -- JSON null on the wire means the file does not exist
  readonly currentVersion: StorageFileVersion | null;
}

/**
 * Body of the 409 response to a refused conditional write.
 * @public
 */
export interface IStorageVersionConflictResponse extends IStorageVersionConflict {
  readonly error: string;
}

/**
 * Request for sync operation.
 * @public
 */
export interface IStorageSyncRequest {
  readonly namespace?: StorageNamespace;
}

/**
 * Sync response metadata.
 * @public
 */
export interface IStorageSyncResponse {
  readonly synced: number;
}

/**
 * Provider contract for storage backends.
 * All methods are async to support both filesystem and database backends.
 * @public
 */
export interface IHttpStorageProvider {
  getItem(path: string): Promise<Result<IStorageTreeItem>>;
  getChildren(path: string): Promise<Result<ReadonlyArray<IStorageTreeItem>>>;
  /**
   * Reads a file.
   * @param path - Path of the file to read.
   * @param encoding - Preferred wire encoding for the returned `contents`. A
   * provider that does not implement the requested encoding MUST answer in
   * `'utf8'` and report that on the response, rather than failing — the field is
   * a preference and the response is the authority.
   */
  getFile(path: string, encoding?: StorageContentEncoding): Promise<Result<IStorageFileResponse>>;
  saveFile(path: string, contents: string, contentType?: string): Promise<Result<IStorageFileResponse>>;
  deleteFile(path: string): Promise<Result<boolean>>;
  createDirectory(path: string): Promise<Result<IStorageTreeItem>>;
  sync(): Promise<Result<IStorageSyncResponse>>;
}

/**
 * Provider contract for storage backends that can refuse a stale write.
 *
 * @remarks
 * An *optional capability*: narrow with {@link isConditionalStorageProvider}.
 *
 * An implementation must:
 * - return {@link IStorageFileResponse.version | version} from every `getFile` and
 *   from every successful save, conditional or not;
 * - change a file's version whenever its contents change;
 * - compare the version and write as one step, so that of two simultaneous writes
 *   from the same version only one succeeds.
 * @public
 */
export interface IConditionalHttpStorageProvider extends IHttpStorageProvider {
  /**
   * Saves a file only if it is still in the expected state.
   *
   * @remarks
   * A provider should succeed when the stored file already matches `contents`, so
   * that a client which retries after losing a response does not see a conflict
   * with its own write.
   * @param path - Path of the file to save.
   * @param contents - New contents.
   * @param ifVersion - Version the file must be at, or `null` if it must not exist.
   * @param contentType - Optional content type.
   * @returns The saved file, or `Failure`. The failure carries an
   * {@link IStorageVersionConflict} detail if, and only if, the file had changed.
   */
  saveFileIfVersion(
    path: string,
    contents: string,
    // eslint-disable-next-line @rushstack/no-new-null -- JSON null on the wire means the file does not exist
    ifVersion: StorageFileVersion | null,
    contentType?: string
  ): Promise<DetailedResult<IStorageFileResponse, IStorageVersionConflict>>;

  /**
   * Deletes a file only if it is still at the expected version.
   * @param path - Path of the file to delete.
   * @param ifVersion - Version the file must be at.
   * @returns `true` if the file was deleted, `false` if it was already gone, or
   * `Failure`. The failure carries an {@link IStorageVersionConflict} detail if, and
   * only if, the file had changed.
   */
  deleteFileIfVersion(
    path: string,
    ifVersion: StorageFileVersion
  ): Promise<DetailedResult<boolean, IStorageVersionConflict>>;
}

/**
 * Type guard for {@link IConditionalHttpStorageProvider}.
 * @param provider - The provider to test.
 * @returns `true` if the provider supports conditional writes.
 * @public
 */
export function isConditionalStorageProvider(
  provider: IHttpStorageProvider
): provider is IConditionalHttpStorageProvider {
  return 'saveFileIfVersion' in provider && 'deleteFileIfVersion' in provider;
}
