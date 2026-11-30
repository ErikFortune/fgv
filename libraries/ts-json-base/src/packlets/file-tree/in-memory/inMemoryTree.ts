/*
 * Copyright (c) 2025 Erik Fortune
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
  DetailedResult,
  fail,
  failWithDetail,
  Result,
  succeed,
  succeedWithDetail
} from '@fgv/ts-utils';
import { DirectoryItem } from '../directoryItem';
import { FileItem } from '../fileItem';
import {
  FileTreeItem,
  IAtomicFileTreeAccessors,
  IAtomicWriteCapabilities,
  IAtomicWriteFailure,
  IAtomicWriteOptions,
  IAtomicWriteReceipt,
  IBinaryFileTreeAccessors,
  IFileTreeInitParams,
  IFilterSpec,
  IMutableFileTreeAccessors,
  SaveDetail
} from '../fileTreeAccessors';
import { InMemoryDirectory, InMemoryFile, TreeBuilder } from './treeBuilder';
import { isPathMutable } from '../filterSpec';

/**
 * Represents a single file in an in-memory {@link FileTree | file tree}.
 * @public
 */
export interface IInMemoryFile<TCT extends string = string> {
  /**
   * The absolute path of the file in the tree.
   */
  readonly path: string;

  /**
   * The contents of the file.
   *
   * @remarks
   * A `string` is stored verbatim. A `Uint8Array` is stored verbatim as bytes and is
   * decoded as UTF-8 on text reads. Any other value is serialized with `JSON.stringify`
   * on read.
   */
  readonly contents: unknown;

  /**
   * The content type of the file.
   */
  readonly contentType?: TCT;
}

/**
 * A mutable in-memory file that allows updating contents.
 * @internal
 */
class MutableInMemoryFile<TCT extends string = string> {
  public readonly absolutePath: string;
  public readonly contentType?: TCT;
  private _contents: unknown;

  public constructor(absolutePath: string, contents: unknown, contentType?: TCT) {
    this.absolutePath = absolutePath;
    this._contents = contents;
    this.contentType = contentType;
  }

  public get contents(): unknown {
    return this._contents;
  }

  public setContents(contents: unknown): void {
    this._contents = contents;
  }
}

/**
 * A mutable in-memory directory that creates mutable files.
 * @internal
 */
class MutableInMemoryDirectory<TCT extends string = string> {
  public readonly absolutePath: string;
  protected _children: Map<string, MutableInMemoryDirectory<TCT> | MutableInMemoryFile<TCT>>;

  /* c8 ignore next 3 - internal getter used by tree traversal */
  public get children(): ReadonlyMap<string, MutableInMemoryDirectory<TCT> | MutableInMemoryFile<TCT>> {
    return this._children;
  }

  public constructor(absolutePath: string) {
    this.absolutePath = absolutePath;
    this._children = new Map();
  }

  public getChildPath(name: string): string {
    if (this.absolutePath === '/') {
      return `/${name}`;
    }
    return [this.absolutePath, name].join('/');
  }

  public addFile(name: string, contents: unknown, contentType?: TCT): Result<MutableInMemoryFile<TCT>> {
    /* c8 ignore next 3 - defensive: duplicate detection during construction */
    if (this._children.has(name)) {
      return fail(`${name}: already exists`);
    }
    const child = new MutableInMemoryFile<TCT>(this.getChildPath(name), contents, contentType);
    this._children.set(name, child);
    return succeed(child);
  }

  public getOrAddDirectory(name: string): Result<MutableInMemoryDirectory<TCT>> {
    const existing = this._children.get(name);
    if (existing) {
      if (existing instanceof MutableInMemoryDirectory) {
        return succeed(existing);
      }
      return fail(`${name}: not a directory`);
    }
    const child = new MutableInMemoryDirectory<TCT>(this.getChildPath(name));
    this._children.set(name, child);
    return succeed(child);
  }

  public updateOrAddFile(
    name: string,
    contents: unknown,
    contentType?: TCT
  ): Result<MutableInMemoryFile<TCT>> {
    const existing = this._children.get(name);
    if (existing) {
      if (existing instanceof MutableInMemoryFile) {
        existing.setContents(contents);
        return succeed(existing);
      }
      return fail(`${name}: not a file`);
    }
    return this.addFile(name, contents, contentType);
  }

  public removeChild(name: string): boolean {
    return this._children.delete(name);
  }
}

/**
 * Implementation of {@link FileTree.IMutableFileTreeAccessors} that uses an in-memory
 * tree to access and modify files and directories.
 *
 * @remarks
 * Also implements the read half of the optional binary capability
 * ({@link FileTree.IBinaryFileTreeAccessors}). Byte *writes* are deliberately not
 * supported: subclasses that persist this tree (`localStorage`, HTTP JSON transport,
 * File System Access) persist text, so a byte write could not round-trip through them.
 * Seed a tree with `Uint8Array` contents to hold bytes verbatim.
 *
 * Also implements the optional atomic-write capability
 * ({@link FileTree.IAtomicFileTreeAccessors}). A replacement of an in-memory file's
 * contents is a single synchronous property assignment, so a reader can never observe
 * a torn write — this store advertises the `'session'` guarantee and never
 * `'process-crash'`: nothing here survives the process exiting, because nothing here
 * is ever written to anything other than process memory.
 * @public
 */
export class InMemoryTreeAccessors<TCT extends string = string>
  implements IMutableFileTreeAccessors<TCT>, IBinaryFileTreeAccessors<TCT>, IAtomicFileTreeAccessors<TCT>
{
  private readonly _tree: TreeBuilder<TCT>;
  private readonly _inferContentType: (filePath: string) => Result<TCT | undefined>;
  private readonly _mutable: boolean | IFilterSpec;
  private readonly _mutableByPath: Map<string, MutableInMemoryDirectory<TCT> | MutableInMemoryFile<TCT>>;
  private readonly _mutableRoot: MutableInMemoryDirectory<TCT>;

  /**
   * Protected constructor for derived classes.
   * @param files - An array of {@link FileTree.IInMemoryFile | in-memory files} to include in the tree.
   * @param params - Optional params for the tree.
   * @public
   */
  protected constructor(files: IInMemoryFile<TCT>[], params?: IFileTreeInitParams<TCT>) {
    this._tree = TreeBuilder.create<TCT>(params?.prefix).orThrow();
    this._inferContentType = params?.inferContentType ?? FileItem.defaultInferContentType;
    this._mutable = params?.mutable ?? false;
    this._mutableByPath = new Map();
    const prefix = params?.prefix ?? '/';
    this._mutableRoot = new MutableInMemoryDirectory<TCT>(
      prefix.endsWith('/') ? prefix.slice(0, -1) || '/' : prefix
    );
    this._mutableByPath.set(this._mutableRoot.absolutePath, this._mutableRoot);

    for (const file of files) {
      const contentType = file.contentType ?? this._inferContentType(file.path).orDefault();
      this._tree.addFile(file.path, file.contents, contentType).orThrow();
      this._addMutableFile(file.path, file.contents, contentType);
    }
  }

  /**
   * Creates a new {@link FileTree.InMemoryTreeAccessors | InMemoryTreeAccessors} instance with the supplied
   * in-memory files.
   * @param files - An array of {@link FileTree.IInMemoryFile | in-memory files} to include in the tree.
   * @param prefix - Optional prefix for the tree.
   */
  public static create<TCT extends string = string>(
    files: IInMemoryFile<TCT>[],
    prefix?: string
  ): Result<InMemoryTreeAccessors<TCT>>;

  /**
   * Creates a new {@link FileTree.InMemoryTreeAccessors | InMemoryTreeAccessors} instance with the supplied
   * in-memory files.
   * @param files - An array of {@link FileTree.IInMemoryFile | in-memory files} to include in the tree.
   * @param params - Optional params for the tree.
   */
  public static create<TCT extends string = string>(
    files: IInMemoryFile<TCT>[],
    params?: IFileTreeInitParams<TCT>
  ): Result<InMemoryTreeAccessors<TCT>>;

  /**
   * Creates a new {@link FileTree.InMemoryTreeAccessors | InMemoryTreeAccessors} instance with the supplied
   * in-memory files.
   * @param files - An array of {@link FileTree.IInMemoryFile | in-memory files} to include in the tree.
   * @param params - Optional params for the tree.
   */
  public static create<TCT extends string = string>(
    files: IInMemoryFile<TCT>[],
    params?: IFileTreeInitParams<TCT> | string
  ): Result<InMemoryTreeAccessors<TCT>> {
    /* c8 ignore next 2 - tested but code coverage has intermittent issues */
    params = typeof params === 'string' ? { prefix: params } : params;
    return captureResult(() => new InMemoryTreeAccessors(files, params));
  }

  /**
   * Resolves paths to an absolute path.
   * @param paths - Paths to resolve.
   * @returns The resolved absolute path.
   */
  public resolveAbsolutePath(...paths: string[]): string {
    const parts = paths[0].startsWith('/') ? paths : [this._tree.prefix, ...paths];
    const joined = parts.flatMap((p) => p.split('/').filter((s) => s.length > 0)).join('/');
    return `/${joined}`;
  }

  /**
   * Gets the extension of a path.
   * @param path - Path to get the extension of.
   * @returns The extension of the path.
   */
  public getExtension(path: string): string {
    const parts = path.split('.');
    if (parts.length === 1) {
      return '';
    }
    return `.${parts.pop()}`;
  }

  /**
   * Gets the base name of a path.
   * @param path - Path to get the base name of.
   * @param suffix - Optional suffix to remove from the base name.
   * @returns The base name of the path.
   */
  public getBaseName(path: string, suffix?: string): string {
    /* c8 ignore next 1 - ?? is defense in depth should never happen */
    const base = path.split('/').pop() ?? '';
    if (suffix && base.endsWith(suffix)) {
      return base.slice(0, base.length - suffix.length);
    }
    return base;
  }

  /**
   * Joins paths together.
   * @param paths - Paths to join.
   * @returns The joined paths.
   */
  public joinPaths(...paths: string[]): string {
    const joined = paths.flatMap((p) => p.split('/').filter((s) => s.length > 0)).join('/');
    return paths[0]?.startsWith('/') ? `/${joined}` : joined;
  }

  /**
   * Gets an item from the file tree.
   * @param itemPath - Path of the item to get.
   * @returns The item if it exists.
   */
  public getItem(itemPath: string): Result<FileTreeItem<TCT>> {
    const existing = this._tree.byAbsolutePath.get(itemPath);
    if (existing) {
      if (existing instanceof InMemoryFile) {
        return FileItem.create<TCT>(existing.absolutePath, this);
      } else if (existing instanceof InMemoryDirectory) {
        return DirectoryItem.create<TCT>(existing.absolutePath, this);
      }
    }
    return fail(`${itemPath}: not found`);
  }

  /**
   * Gets the contents of a file in the file tree.
   * @param path - Absolute path of the file.
   * @returns The contents of the file.
   */
  public getFileContents(path: string): Result<string> {
    return this._getFile(path).onSuccess((file) => {
      if (typeof file.contents === 'string') {
        return succeed(file.contents);
      }
      if (file.contents instanceof Uint8Array) {
        return succeed(new TextDecoder().decode(file.contents));
      }
      return captureResult(() => JSON.stringify(file.contents));
    });
  }

  /**
   * Gets the contents of a file in the file tree as bytes, with no text decoding applied.
   *
   * @remarks
   * The returned array must be treated as read-only — implementations are free to
   * return their internal buffer rather than a copy.
   *
   * @param path - Absolute path of the file.
   * @returns `Success` with the raw bytes of the file, or `Failure` with an error message.
   */
  public getFileBytes(path: string): Result<Uint8Array> {
    // Mirrors `getFileContents`' three-way shape over the file already in hand,
    // rather than delegating to it — delegating would re-resolve the path a second
    // time. Byte-seeded contents are returned verbatim (no decode/encode round
    // trip, which is the whole point of the capability); the string and JSON cases
    // encode the same text `getFileContents` would have produced.
    return this._getFile(path).onSuccess((file) => {
      if (file.contents instanceof Uint8Array) {
        return succeed(file.contents);
      }
      if (typeof file.contents === 'string') {
        return succeed(new TextEncoder().encode(file.contents));
      }
      return captureResult(() => new TextEncoder().encode(JSON.stringify(file.contents)));
    });
  }

  /**
   * Reads a file's contents, decoding UTF-8 strictly.
   *
   * @remarks
   * Decidable **per file**, not per store: only a byte-seeded file still has the
   * original bytes to judge. A `string`- or JSON-seeded file was decoded before
   * this tree received it, so the substitution — if any — already happened
   * upstream and re-encoding would produce well-formed UTF-8. Those fail rather
   * than reporting a success this store cannot stand behind.
   *
   * This is also what makes the derived string-backed stores correct for free:
   * an HTTP tree seeded from a JSON `contents` field, or a `localStorage` tree,
   * holds only strings and so refuses every file — structurally, not by a
   * hand-written special case.
   * @param path - Absolute path of the file.
   * @returns `Success` with the decoded text; `Failure` if the bytes are not
   * valid UTF-8, or if this store no longer holds the original bytes to judge.
   */
  public getFileTextStrict(path: string): Result<string> {
    return this._getFile(path).onSuccess((file) => {
      const { contents } = file;
      if (!(contents instanceof Uint8Array)) {
        return fail(
          `${this.resolveAbsolutePath(
            path
          )}: cannot decode strictly - this store holds already-decoded text, not the original bytes`
        );
      }
      return captureResult(() => new TextDecoder('utf-8', { fatal: true }).decode(contents));
    });
  }

  /**
   * Looks up the mutable-layer file at a path.
   * @param path - Path of the file to look up.
   * @returns `Success` with the file, or `Failure` if it is missing or is a directory.
   */
  private _getFile(path: string): Result<MutableInMemoryFile<TCT>> {
    const absolutePath = this.resolveAbsolutePath(path);
    const item = this._mutableByPath.get(absolutePath);
    if (item === undefined) {
      return fail(`${absolutePath}: not found`);
    }
    if (!(item instanceof MutableInMemoryFile)) {
      return fail(`${absolutePath}: not a file`);
    }
    return succeed(item);
  }

  /**
   * Gets the content type of a file in the file tree.
   * @param path - Absolute path of the file.
   * @param provided - Optional supplied content type.
   * @returns The content type of the file.
   */
  public getFileContentType(path: string, provided?: string): Result<TCT | undefined> {
    // If provided contentType is given, use it directly (highest priority)
    if (provided !== undefined) {
      return succeed(provided as TCT);
    }

    const item = this._tree.byAbsolutePath.get(path);
    if (item === undefined) {
      // If file doesn't exist, still try to infer content type from path
      return this._inferContentType(path);
    }
    if (!(item instanceof InMemoryFile)) {
      // For directories, return undefined
      return succeed(undefined);
    }
    // Return stored contentType if it exists, otherwise infer
    if (item.contentType !== undefined) {
      return succeed(item.contentType);
    }
    return this._inferContentType(path);
  }

  /**
   * Gets the children of a directory in the file tree.
   * @param path - Path of the directory.
   * @returns The children of the directory.
   */
  public getChildren(path: string): Result<ReadonlyArray<FileTreeItem<TCT>>> {
    const item = this._tree.byAbsolutePath.get(path);
    if (item === undefined) {
      return fail(`${path}: not found`);
    }
    /* c8 ignore next 3 - local coverage is 100% but build coverage has intermittent issues */
    if (!(item instanceof InMemoryDirectory)) {
      return fail(`${path}: not a directory`);
    }
    return captureResult(() => {
      const children: FileTreeItem<TCT>[] = [];
      for (const child of item.children.values()) {
        if (child instanceof InMemoryFile) {
          children.push(FileItem.create<TCT>(child.absolutePath, this).orThrow());
        } else if (child instanceof InMemoryDirectory) {
          children.push(DirectoryItem.create<TCT>(child.absolutePath, this).orThrow());
        }
      }
      return children;
    });
  }

  /**
   * {@inheritDoc FileTree.IFileTreeAccessors.getChildItem}
   */
  public getChildItem(dirPath: string, name: string): Result<FileTreeItem<TCT> | undefined> {
    const item = this._tree.byAbsolutePath.get(dirPath);
    if (item === undefined) {
      return fail(`${dirPath}: not found`);
    }
    if (!(item instanceof InMemoryDirectory)) {
      return fail(`${dirPath}: not a directory`);
    }
    const child = item.children.get(name);
    if (child instanceof InMemoryFile) {
      return FileItem.create<TCT>(child.absolutePath, this);
    }
    if (child instanceof InMemoryDirectory) {
      return DirectoryItem.create<TCT>(child.absolutePath, this);
    }
    return succeed(undefined);
  }

  private _addMutableFile(
    path: string,
    contents: unknown,
    contentType?: TCT
  ): Result<MutableInMemoryFile<TCT>> {
    const absolutePath = this.resolveAbsolutePath(path);
    const parts = absolutePath.split('/').filter((p) => p.length > 0);
    /* c8 ignore next 3 - defensive: invalid path detection */
    if (parts.length === 0) {
      return fail(`${absolutePath}: invalid file path`);
    }

    let dir: MutableInMemoryDirectory<TCT> = this._mutableRoot;
    while (parts.length > 1) {
      const part = parts.shift()!;
      const result = dir.getOrAddDirectory(part);
      /* c8 ignore next 3 - defensive: directory conflict during construction */
      if (result.isFailure()) {
        return fail(result.message);
      }
      dir = result.value as MutableInMemoryDirectory<TCT>;
      if (!this._mutableByPath.has(dir.absolutePath)) {
        this._mutableByPath.set(dir.absolutePath, dir);
      }
    }

    return dir.addFile(parts[0], contents, contentType).onSuccess((file) => {
      this._mutableByPath.set(file.absolutePath, file as MutableInMemoryFile<TCT>);
      return succeed(file as MutableInMemoryFile<TCT>);
    });
  }

  /**
   * Creates a directory at the given path, including any missing parent directories.
   * @param dirPath - The path of the directory to create.
   * @returns `Success` with the absolute path if created, or `Failure` with an error message.
   */
  public createDirectory(dirPath: string): Result<string> {
    const absolutePath = this.resolveAbsolutePath(dirPath);

    // Check if mutability is disabled
    if (this._mutable === false) {
      return fail(`${absolutePath}: mutability is disabled`);
    }

    // Add to the TreeBuilder (read layer)
    const treeResult = this._tree.addDirectory(absolutePath);
    /* c8 ignore next 3 - defensive: read layer failure would indicate internal inconsistency */
    if (treeResult.isFailure()) {
      return fail(treeResult.message);
    }

    // Add to the mutable layer
    const parts = absolutePath.split('/').filter((p) => p.length > 0);
    let dir: MutableInMemoryDirectory<TCT> = this._mutableRoot;
    for (const part of parts) {
      const result = dir.getOrAddDirectory(part);
      /* c8 ignore next 3 - defensive: mutable layer should match read layer state */
      if (result.isFailure()) {
        return fail(result.message);
      }
      dir = result.value as MutableInMemoryDirectory<TCT>;
      if (!this._mutableByPath.has(dir.absolutePath)) {
        this._mutableByPath.set(dir.absolutePath, dir);
      }
    }

    return succeed(absolutePath);
  }

  /**
   * Checks if a file at the given path can be saved.
   * @param path - The path to check.
   * @returns `DetailedSuccess` with {@link FileTree.SaveCapability} if the file can be saved,
   * or `DetailedFailure` with {@link FileTree.SaveFailureReason} if it cannot.
   */
  public fileIsMutable(path: string): DetailedResult<boolean, SaveDetail> {
    const absolutePath = this.resolveAbsolutePath(path);

    // Check if mutability is disabled
    if (this._mutable === false) {
      return failWithDetail(`${absolutePath}: mutability is disabled`, 'not-mutable');
    }

    // Check if path is excluded by filter
    if (!isPathMutable(absolutePath, this._mutable)) {
      return failWithDetail(`${absolutePath}: path is excluded by filter`, 'path-excluded');
    }

    return succeedWithDetail(true, 'transient');
  }

  /**
   * Deletes a file at the given path.
   * @param path - The path of the file to delete.
   * @returns `Success` with `true` if the file was deleted, or `Failure` with an error message.
   */
  public deleteFile(path: string): Result<boolean> {
    const absolutePath = this.resolveAbsolutePath(path);
    const parts = absolutePath.split('/').filter((p) => p.length > 0);
    if (parts.length === 0) {
      return fail(`${absolutePath}: invalid file path`);
    }

    const fileName = parts.pop()!;

    // Navigate to parent directory
    let dir: MutableInMemoryDirectory<TCT> = this._mutableRoot;
    for (const part of parts) {
      const child = dir.children.get(part);
      if (!child || !(child instanceof MutableInMemoryDirectory)) {
        return fail(`${absolutePath}: parent directory not found`);
      }
      dir = child;
    }

    if (!dir.removeChild(fileName)) {
      return fail(`${absolutePath}: file not found`);
    }

    // Also remove from the read layer's directory children and path index
    const parentPath = parts.length === 0 ? '/' : '/' + parts.join('/');
    const readParent = this._tree.byAbsolutePath.get(parentPath);
    if (readParent instanceof InMemoryDirectory) {
      readParent.removeChild(fileName);
    }
    this._tree.byAbsolutePath.delete(absolutePath);
    this._mutableByPath.delete(absolutePath);

    return succeed(true);
  }

  /**
   * Deletes a directory at the given path.
   * The directory must be empty or the operation will fail.
   * @param path - The path of the directory to delete.
   * @returns `Success` with `true` if the directory was deleted, or `Failure` with an error message.
   */
  public deleteDirectory(path: string): Result<boolean> {
    const absolutePath = this.resolveAbsolutePath(path);
    const parts = absolutePath.split('/').filter((p) => p.length > 0);
    if (parts.length === 0) {
      return fail(`${absolutePath}: invalid directory path`);
    }

    const dirName = parts.pop()!;

    // Navigate to parent directory
    let parentDir: MutableInMemoryDirectory<TCT> = this._mutableRoot;
    for (const part of parts) {
      const child = parentDir.children.get(part);
      if (!child || !(child instanceof MutableInMemoryDirectory)) {
        return fail(`${absolutePath}: parent directory not found`);
      }
      parentDir = child;
    }

    // Verify target is a directory
    const target = parentDir.children.get(dirName);
    if (!target || !(target instanceof MutableInMemoryDirectory)) {
      return fail(`${absolutePath}: not a directory`);
    }

    // Check non-empty
    if (target.children.size > 0) {
      return fail(`${absolutePath}: directory is not empty`);
    }

    parentDir.removeChild(dirName);

    // Also remove from the read layer
    /* c8 ignore next 1 - defensive: branch for top-level directory deletion */
    const readParentPath = parts.length === 0 ? '/' : '/' + parts.join('/');
    const readParent = this._tree.byAbsolutePath.get(readParentPath);
    if (readParent instanceof InMemoryDirectory) {
      readParent.removeChild(dirName);
    }
    this._tree.byAbsolutePath.delete(absolutePath);
    this._mutableByPath.delete(absolutePath);

    return succeed(true);
  }

  /**
   * Saves the contents to a file at the given path.
   * @param path - The path of the file to save.
   * @param contents - The string contents to save.
   * @returns `Success` if the file was saved, or `Failure` with an error message.
   */
  public saveFileContents(path: string, contents: string): Result<string> {
    const isMutable = this.fileIsMutable(path);
    if (isMutable.isFailure()) {
      return fail(isMutable.message);
    }

    const absolutePath = this.resolveAbsolutePath(path);
    const parts = absolutePath.split('/').filter((p) => p.length > 0);
    if (parts.length === 0) {
      return fail(`${absolutePath}: invalid file path`);
    }

    // Navigate to parent directory, creating directories as needed
    let dir: MutableInMemoryDirectory<TCT> = this._mutableRoot;
    while (parts.length > 1) {
      const part = parts.shift()!;
      const result = dir.getOrAddDirectory(part);
      if (result.isFailure()) {
        return fail(result.message);
      }
      dir = result.value as MutableInMemoryDirectory<TCT>;
      if (!this._mutableByPath.has(dir.absolutePath)) {
        this._mutableByPath.set(dir.absolutePath, dir);
      }
    }

    // Update or add the file in the mutable layer
    return dir.updateOrAddFile(parts[0], contents).onSuccess((file) => {
      this._mutableByPath.set(file.absolutePath, file as MutableInMemoryFile<TCT>);

      // Also register in the read layer so getItem/getChildren can find it
      if (!this._tree.byAbsolutePath.has(file.absolutePath)) {
        this._tree.addFile(file.absolutePath, contents);
      }

      return succeed(contents);
    });
  }

  /**
   * Reports what atomic replacement this store can offer for writes into the
   * given directory.
   * @param directory - Absolute path of the containing directory.
   * @returns `Success` with the store's {@link FileTree.IAtomicWriteCapabilities
   * | capabilities}, or `Failure` if the directory does not exist or the path
   * names a file rather than a directory.
   */
  public getAtomicWriteCapabilities(directory: string): Result<IAtomicWriteCapabilities> {
    const absolutePath = this.resolveAbsolutePath(directory);
    const item = this._tree.byAbsolutePath.get(absolutePath);
    if (item === undefined) {
      return fail(`${absolutePath}: not found`);
    }
    if (!(item instanceof InMemoryDirectory)) {
      return fail(`${absolutePath}: not a directory`);
    }
    if (this._mutable === false) {
      return succeed({
        atomicReplace: false,
        guarantees: [],
        reason: `${absolutePath}: mutability is disabled`
      });
    }
    return succeed({
      atomicReplace: true,
      guarantees: ['session'],
      reason: 'in-memory tree: replacement is a single assignment, and nothing survives the process'
    });
  }

  /**
   * Replaces (or creates) a file's contents such that a reader never observes
   * a torn write.
   *
   * @remarks
   * A replacement of an in-memory file's contents is a single synchronous
   * assignment (see `MutableInMemoryFile.setContents`), so there is no
   * intermediate state a reader could observe as torn — this store can honor
   * `'session'` unconditionally whenever ordinary mutation would succeed, and
   * fails any stronger request before touching anything.
   * @param path - Absolute path of the file to write.
   * @param contents - The string contents to write.
   * @param options - The requested {@link FileTree.IAtomicWriteOptions | options}.
   * @returns `DetailedSuccess` with the receipt if the write committed, or
   * `DetailedFailure` with a classified failure.
   */
  public writeFileAtomically(
    path: string,
    contents: string,
    options: IAtomicWriteOptions
  ): DetailedResult<IAtomicWriteReceipt, IAtomicWriteFailure> {
    const absolutePath = this.resolveAbsolutePath(path);

    if (options.guarantee !== 'session') {
      return failWithDetail(
        `${absolutePath}: requested guarantee '${options.guarantee}' exceeds this store's 'session' capability`,
        { code: 'unsupported', stage: 'validate', visibility: 'unchanged' }
      );
    }

    // fileIsMutable is checked again inside saveFileContents below; repeated here because
    // this call site needs it attached to an IAtomicWriteFailure, not a plain Result.
    const isMutable = this.fileIsMutable(path);
    if (isMutable.isFailure()) {
      return failWithDetail(isMutable.message, {
        code: 'not-writable',
        stage: 'validate',
        visibility: 'unchanged'
      });
    }

    const existingEntry = this._mutableByPath.get(absolutePath);
    if (existingEntry !== undefined && !(existingEntry instanceof MutableInMemoryFile)) {
      // The destination names an existing directory. Caught here, before any mutation,
      // so this is a validation failure (an invalid destination path), not an I/O failure.
      return failWithDetail(`${absolutePath}: not a file`, {
        code: 'not-writable',
        stage: 'validate',
        visibility: 'unchanged'
      });
    }
    const replaced = existingEntry !== undefined;

    const saveResult = this.saveFileContents(path, contents);
    if (saveResult.isFailure()) {
      // Reachable only when an ancestor path segment names an existing file, so the
      // parent-directory walk inside saveFileContents fails before updateOrAddFile runs.
      //
      // `visibility` is defined as what a reader can now see FOR THE DESTINATION PATH, and
      // the destination was never written — so it is `unchanged`, not `unknown`. The walk
      // may have created intermediate directories on the way, but those are other paths;
      // reporting `unknown` because the tree changed somewhere would force a caller to
      // treat a safe retry as an ambiguous mutation of its own file.
      //
      // An ancestor that is a file also means this path can never hold one, which is a
      // not-writable destination rather than an I/O fault.
      return failWithDetail(saveResult.message, {
        code: 'not-writable',
        stage: 'validate',
        visibility: 'unchanged'
      });
    }

    return succeedWithDetail({ guarantee: options.guarantee, replaced });
  }

  /**
   * Removes any working files this store reserves for interrupted atomic
   * writes from the given directory.
   *
   * @remarks
   * Always an empty list: an in-memory replacement is a single synchronous
   * assignment, so there is no intermediate working file for an interrupted
   * write to leave behind. The method exists so a consumer's reopen path is the
   * same shape whichever store is behind it.
   * @param directory - Absolute path of the directory to reclaim.
   * @returns `Success` with an empty list, or `Failure` if the path is not an
   * existing directory.
   */
  public cleanupAtomicTemporaries(directory: string): Result<ReadonlyArray<string>> {
    return this.getAtomicWriteCapabilities(directory).onSuccess(() => succeed([]));
  }
}
