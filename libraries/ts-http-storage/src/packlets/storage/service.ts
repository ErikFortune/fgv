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
  type DetailedResult,
  fail,
  failWithDetail,
  type Result,
  succeed,
  succeedWithDetail
} from '@fgv/ts-utils';

import { isConditionalStorageProvider } from './model';
import type {
  IHttpStorageProvider,
  IStorageDeleteFileRequest,
  IStorageFileResponse,
  IStoragePathRequest,
  IStorageReadFileRequest,
  IStorageSyncRequest,
  IStorageSyncResponse,
  IStorageTreeChildrenResponse,
  IStorageTreeItem,
  IStorageVersionConflict,
  IStorageWriteFileRequest
} from './model';
import type { IHttpStorageProviderFactory } from './provider';

/**
 * Service layer for storage API operations.
 * @public
 */
export class HttpStorageService {
  private readonly _providers: IHttpStorageProviderFactory;

  public constructor(providers: IHttpStorageProviderFactory) {
    this._providers = providers;
  }

  public async getItem(request: IStoragePathRequest): Promise<Result<IStorageTreeItem>> {
    const providerResult = this._getProvider(request.namespace);
    if (providerResult.isFailure()) {
      return fail(providerResult.message);
    }
    return providerResult.value.getItem(request.path);
  }

  public async getChildren(request: IStoragePathRequest): Promise<Result<IStorageTreeChildrenResponse>> {
    const providerResult = this._getProvider(request.namespace);
    if (providerResult.isFailure()) {
      return fail(providerResult.message);
    }
    const childrenResult = await providerResult.value.getChildren(request.path);
    if (childrenResult.isFailure()) {
      return fail(childrenResult.message);
    }
    return succeed({
      path: request.path,
      children: childrenResult.value,
      ...(isConditionalStorageProvider(providerResult.value) ? { versioned: true } : {})
    });
  }

  public async getFile(request: IStorageReadFileRequest): Promise<Result<IStorageFileResponse>> {
    const providerResult = this._getProvider(request.namespace);
    if (providerResult.isFailure()) {
      return fail(providerResult.message);
    }
    return providerResult.value.getFile(request.path, request.encoding);
  }

  /**
   * Saves a file, conditionally if the request carries `ifVersion`.
   * @returns The saved file, or `Failure`. The failure carries an
   * {@link IStorageVersionConflict} detail if the file had changed.
   */
  public async saveFile(
    request: IStorageWriteFileRequest
  ): Promise<DetailedResult<IStorageFileResponse, IStorageVersionConflict>> {
    const { path, contents, contentType, ifVersion } = request;
    const providerResult = this._getProvider(request.namespace);
    if (providerResult.isFailure()) {
      return failWithDetail(providerResult.message);
    }
    const provider = providerResult.value;
    if (ifVersion === undefined) {
      return _withoutConflict(await provider.saveFile(path, contents, contentType));
    }
    if (!isConditionalStorageProvider(provider)) {
      return failWithDetail(`${path}: storage provider does not support conditional writes`);
    }
    return provider.saveFileIfVersion(path, contents, ifVersion, contentType);
  }

  /**
   * Deletes a file, conditionally if the request carries `ifVersion`.
   * @returns Whether a file was deleted, or `Failure`. The failure carries an
   * {@link IStorageVersionConflict} detail if the file had changed.
   */
  public async deleteFile(
    request: IStorageDeleteFileRequest
  ): Promise<DetailedResult<boolean, IStorageVersionConflict>> {
    const { path, ifVersion } = request;
    const providerResult = this._getProvider(request.namespace);
    if (providerResult.isFailure()) {
      return failWithDetail(providerResult.message);
    }
    const provider = providerResult.value;
    if (ifVersion === undefined) {
      return _withoutConflict(await provider.deleteFile(path));
    }
    if (!isConditionalStorageProvider(provider)) {
      return failWithDetail(`${path}: storage provider does not support conditional writes`);
    }
    return provider.deleteFileIfVersion(path, ifVersion);
  }

  public async createDirectory(request: IStoragePathRequest): Promise<Result<IStorageTreeItem>> {
    const providerResult = this._getProvider(request.namespace);
    if (providerResult.isFailure()) {
      return fail(providerResult.message);
    }
    return providerResult.value.createDirectory(request.path);
  }

  public async sync(request: IStorageSyncRequest): Promise<Result<IStorageSyncResponse>> {
    const providerResult = this._getProvider(request.namespace);
    if (providerResult.isFailure()) {
      return fail(providerResult.message);
    }
    return providerResult.value.sync();
  }

  private _getProvider(namespace?: string): Result<IHttpStorageProvider> {
    return this._providers.forNamespace(namespace).withErrorFormat((msg) => `provider: ${msg}`);
  }
}

/**
 * Adapts the result of an unconditional write, which cannot conflict.
 */
function _withoutConflict<T>(result: Result<T>): DetailedResult<T, IStorageVersionConflict> {
  return result.isSuccess() ? succeedWithDetail(result.value) : failWithDetail(result.message);
}
