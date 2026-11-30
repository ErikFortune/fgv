/*
 * Copyright (c) 2026 Erik Fortune
 * SPDX-License-Identifier: MIT
 */

import { FileTree } from '@fgv/ts-json-base';
import { Result, fail, mapResults, mapSuccess, succeed } from '@fgv/ts-utils';
import { IMemoryRecord, MemoryScopeKey } from '../types';
import { IBodyConverterRegistry, parseMemoryFile } from '../converters';
import { IKeyedMemoryEntry, keyedMemoryEntry } from './entrySnapshot';
import { ISkippedRecord, MemoryRecordErrorMode } from './openReport';
import { IScopeCoding, decodeScopeDir } from './storeFileAccess';

/** The record filename extension; the store's files are markdown + YAML frontmatter. */
const MEMORY_FILE_EXTENSION: string = '.md';

/**
 * What the open-time walk needs from its store.
 * @internal
 */
export interface IOpenWalkContext {
  readonly scopes: IScopeCoding;
  readonly registry: IBodyConverterRegistry;
  readonly onRecordError: MemoryRecordErrorMode;
  /** The store's identity checks on a loaded record, the same every read path applies. */
  verify(
    scope: MemoryScopeKey,
    file: FileTree.IFileTreeFileItem,
    record: IMemoryRecord<unknown>
  ): Result<IMemoryRecord<unknown>>;
  /** Quarantine a record `'skip'` mode leaves out of the index. */
  skip(record: ISkippedRecord): void;
}

/**
 * Recursively collect every `.md` record under `dir`, keyed by the body it was read with. A
 * directory's scope is its path, decoded once — and only when it holds a record file, since an
 * intermediate directory of an encoded layout need not decode to a scope.
 * @internal
 */
export function collectRecordEntries(
  dir: FileTree.IFileTreeDirectoryItem,
  scopeSegments: ReadonlyArray<string>,
  context: IOpenWalkContext
): Result<ReadonlyArray<IKeyedMemoryEntry>> {
  return dir.getChildren().onSuccess((children) => {
    const dirPath: string = scopeSegments.join('/');
    let scope: Result<MemoryScopeKey> | undefined;
    const results: Result<ReadonlyArray<IKeyedMemoryEntry>>[] = children.map((child) => {
      if (child.type === 'directory') {
        return collectRecordEntries(child, [...scopeSegments, child.name], context);
      }
      if (!child.name.endsWith(MEMORY_FILE_EXTENSION) || scopeSegments.length === 0) {
        // Skip non-record files and any record-shaped file sitting at the root
        // (records always live under at least one scope segment).
        return succeed<ReadonlyArray<IKeyedMemoryEntry>>([]);
      }
      scope = scope ?? decodeScopeDir(context.scopes, dirPath);
      return loadRecordFile(dirPath, scope, child, context);
    });
    // `'skip'` mode: keep every record that parsed, drop the ones that failed
    // in a single pass (each failure is quarantined and warn-logged at its site
    // in `loadRecordFile`). `.orDefault([])` covers the all-invalid-subtree edge
    // where `mapSuccess` returns Failure because no element succeeded. `'fail'`
    // mode: `mapResults` fails the whole open on any bad record — byte-identical
    // to the historical load path.
    if (context.onRecordError === 'skip') {
      return succeed<ReadonlyArray<IKeyedMemoryEntry>>(mapSuccess(results).orDefault([]).flat());
    }
    return mapResults(results).onSuccess((perChild) =>
      succeed<ReadonlyArray<IKeyedMemoryEntry>>(perChild.flat())
    );
  });
}

/**
 * Load and verify one record file. On failure in `'skip'` mode, records the
 * structured {@link ISkippedRecord} identity (path + scope + path-tagged
 * error); the failure is still returned so the caller's `mapSuccess` drops it
 * from the loaded set. In `'fail'` mode the failure passes through untouched so
 * the historical error is byte-identical.
 */
function loadRecordFile(
  dirPath: string,
  scope: Result<MemoryScopeKey>,
  child: FileTree.IFileTreeFileItem,
  context: IOpenWalkContext
): Result<ReadonlyArray<IKeyedMemoryEntry>> {
  // Parse → validate → PROJECT → discard, per file. The body is read and fully
  // validated (which is what gives `onRecordError` its meaning), keyed, then
  // dropped here rather than carried into the index. Peak body residency across
  // the whole open is therefore ONE record, not N — which is the resident-memory
  // moment the projected index exists for.
  return scope
    .onSuccess((decoded) =>
      child
        .getRawContents()
        .onSuccess((raw) => parseMemoryFile(raw, context.registry))
        .onSuccess((parsedRecord) => context.verify(decoded, child, parsedRecord))
        .onSuccess((verified) =>
          succeed([keyedMemoryEntry({ scope: decoded, envelope: verified.envelope }, verified.body)])
        )
    )
    .onFailure((message) => {
      if (context.onRecordError === 'skip') {
        const path: string = `${dirPath}/${child.name}`;
        context.skip({ path, scope: scope.orDefault(), error: `memory record '${path}': ${message}` });
      }
      return fail(message);
    });
}
