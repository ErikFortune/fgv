/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { Result } from '@fgv/ts-utils';
import { FileTree } from '@fgv/ts-json-base';

/** What a store asked its backend for, counted at the accessors. */
export interface IAccessCounts {
  listings: number;
  entries: number;
  lookups: number;
  reads: number;
}

/** The backends the store's read path must behave identically on. */
export type CountedBackend = 'memory' | 'fs';

export interface ICountedRoot {
  readonly root: FileTree.IMutableFileTreeDirectoryItem;
  readonly counts: IAccessCounts;
  /** Zero the counters. */
  reset(): void;
  /** Absolute path of the root on disk, for the filesystem backend. */
  readonly diskPath?: string;
  cleanup(): void;
}

function isResult(value: unknown): value is Result<unknown> {
  return typeof value === 'object' && value !== null && 'isSuccess' in value;
}

/**
 * Wrap accessors in a proxy that counts listings (and the entries they return), single-name
 * lookups and file reads. Every item the accessors mint carries the proxy as `this`, so every call
 * made through anything reached from the root is counted.
 */
function counting<T extends object>(hal: T, counts: IAccessCounts): T {
  return new Proxy(hal, {
    get(target: T, prop: string | symbol, receiver: unknown): unknown {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      const call = (self: unknown, args: unknown[]): unknown => Reflect.apply(value, self, args);
      if (prop === 'getChildren') {
        return function (this: unknown, ...args: unknown[]): unknown {
          counts.listings++;
          const result = call(this, args);
          if (isResult(result) && result.isSuccess() && Array.isArray(result.value)) {
            counts.entries += result.value.length;
          }
          return result;
        };
      }
      if (prop === 'getChildItem') {
        return function (this: unknown, ...args: unknown[]): unknown {
          counts.lookups++;
          return call(this, args);
        };
      }
      if (prop === 'getFileContents' || prop === 'getFileTextStrict' || prop === 'getFileBytes') {
        return function (this: unknown, ...args: unknown[]): unknown {
          counts.reads++;
          return call(this, args);
        };
      }
      return value;
    }
  });
}

/** A mutable root on `backend` whose accessors are counted. */
export function countedRoot(backend: CountedBackend): ICountedRoot {
  const counts: IAccessCounts = { listings: 0, entries: 0, lookups: 0, reads: 0 };
  const reset = (): void => {
    counts.listings = 0;
    counts.entries = 0;
    counts.lookups = 0;
    counts.reads = 0;
  };
  if (backend === 'memory') {
    const hal = FileTree.inMemory([], { mutable: true }).orThrow().hal;
    const root = FileTree.DirectoryItem.create('/', counting(hal, counts)).orThrow();
    return { root, counts, reset, cleanup: () => undefined };
  }
  const at: string = fs.mkdtempSync(path.join(os.tmpdir(), 'fgv-memory-counted-'));
  const root = FileTree.DirectoryItem.create(
    at,
    counting(new FileTree.FsFileTreeAccessors({ prefix: at, mutable: true }), counts)
  ).orThrow();
  return {
    root,
    counts,
    reset,
    diskPath: at,
    cleanup: () => fs.rmSync(at, { recursive: true, force: true })
  };
}
