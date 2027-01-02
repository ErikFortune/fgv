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

import '@fgv/ts-utils-jest';
import { fail, type Result, Logging, Failure } from '@fgv/ts-utils';
import { FileSystemAccessTreeAccessors } from '../../packlets/file-tree';
import { FileApiTreeAccessors } from '../../packlets/file-tree';
import { FileTree } from '@fgv/ts-json-base';
import {
  createMockDirectoryHandle,
  createMockFileHandle,
  type IMockFileData
} from '../utils/fileSystemAccessMocks';
import type { FileSystemDirectoryHandle as IDirectoryHandle } from '../../packlets/file-api-types';

describe('FileSystemAccessTreeAccessors', () => {
  describe('fromDirectoryHandle', () => {
    test('creates accessors from directory handle with write permission', async () => {
      const dirHandle = createMockDirectoryHandle('/', {
        'test.txt': { content: 'test content', type: 'text/plain' },
        'config.json': { content: '{"name":"test"}', type: 'application/json' }
      });

      const result = await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle);
      expect(result).toSucceedAndSatisfy((accessors) => {
        expect(accessors).toBeInstanceOf(FileSystemAccessTreeAccessors);
        expect(accessors.getFileContents('/test.txt')).toSucceedWith('test content');
        expect(accessors.getFileContents('/config.json')).toSucceedWith('{"name":"test"}');
      });
    });

    test('creates accessors with nested directory structure', async () => {
      const dirHandle = createMockDirectoryHandle('/', {
        'src/index.js': { content: 'console.log("hello");', type: 'text/javascript' },
        'src/utils/helper.js': { content: 'export const help = () => {};', type: 'text/javascript' },
        'config/app.json': { content: '{"version":"1.0"}', type: 'application/json' }
      });

      const result = await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle);
      expect(result).toSucceed();

      const accessors = result.orThrow();
      expect(accessors.getFileContents('/src/index.js')).toSucceed();
      expect(accessors.getFileContents('/src/utils/helper.js')).toSucceed();
      expect(accessors.getFileContents('/config/app.json')).toSucceed();
    });

    test('fails when write permission required but not granted', async () => {
      const dirHandle = createMockDirectoryHandle(
        '/',
        { 'test.txt': { content: 'test', type: 'text/plain' } },
        { hasWritePermission: false }
      );

      const result = await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
        requireWritePermission: true
      });
      expect(result).toFailWith(/write permission required/i);
    });

    test('succeeds with read-only when write permission not required', async () => {
      const dirHandle = createMockDirectoryHandle(
        '/',
        { 'test.txt': { content: 'test', type: 'text/plain' } },
        { hasWritePermission: false }
      );

      const result = await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
        requireWritePermission: false
      });
      expect(result).toSucceedAndSatisfy((accessors) => {
        expect(accessors.getFileContents('/test.txt')).toSucceedWith('test');
      });
    });

    test('applies custom prefix to file paths', async () => {
      const dirHandle = createMockDirectoryHandle('/', {
        'test.txt': { content: 'test', type: 'text/plain' }
      });

      const result = await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
        prefix: '/myapp'
      });
      expect(result).toSucceed();

      const accessors = result.orThrow();
      // With prefix, files are accessed with the prefix prepended
      expect(accessors.getFileContents('/myapp/test.txt')).toSucceed();
    });
  });

  describe('fromFileHandle', () => {
    test('creates single-file accessors from a file handle', async () => {
      const fileHandle = createMockFileHandle('collection.yaml', {
        content: 'metadata:\n  name: Test\nitems: {}',
        type: 'text/plain'
      });

      const result = await FileSystemAccessTreeAccessors.fromFileHandle(fileHandle);
      expect(result).toSucceedAndSatisfy((accessors) => {
        expect(accessors).toBeInstanceOf(FileSystemAccessTreeAccessors);
        expect(accessors.getFileContents('/collection.yaml')).toSucceedWith(
          'metadata:\n  name: Test\nitems: {}'
        );
      });
    });

    test('fails when write permission required but not granted', async () => {
      const fileHandle = createMockFileHandle(
        'collection.yaml',
        { content: 'content', type: 'text/plain' },
        undefined,
        { hasWritePermission: false }
      );

      const result = await FileSystemAccessTreeAccessors.fromFileHandle(fileHandle, {
        requireWritePermission: true
      });
      expect(result).toFailWith(/write permission required/i);
    });

    test('succeeds read-only when write permission not required', async () => {
      const fileHandle = createMockFileHandle(
        'collection.yaml',
        { content: 'content', type: 'text/plain' },
        undefined,
        { hasWritePermission: false }
      );

      const result = await FileSystemAccessTreeAccessors.fromFileHandle(fileHandle, {
        requireWritePermission: false
      });
      expect(result).toSucceedAndSatisfy((accessors) => {
        expect(accessors.getFileContents('/collection.yaml')).toSucceedWith('content');
      });
    });

    test('grants permission via prompt', async () => {
      const fileHandle = createMockFileHandle(
        'collection.yaml',
        { content: 'content', type: 'text/plain' },
        undefined,
        { permissionStatus: 'prompt', requestGranted: true }
      );

      const result = await FileSystemAccessTreeAccessors.fromFileHandle(fileHandle);
      expect(result).toSucceed();
    });

    test('fails gracefully when queryPermission throws', async () => {
      const fileHandle = {
        kind: 'file',
        name: 'collection.yaml',
        async getFile(): Promise<File> {
          return createMockFileHandle('collection.yaml', {
            content: 'content',
            type: 'text/plain'
          }).getFile();
        },
        async createWritable(): Promise<FileSystemWritableFileStream> {
          throw new Error('not writable');
        },
        async queryPermission(): Promise<PermissionState> {
          throw new Error('Permission API unavailable');
        },
        async requestPermission(): Promise<PermissionState> {
          throw new Error('Permission API unavailable');
        },
        isSameEntry: async (): Promise<boolean> => false
      } as unknown as import('../../packlets/file-api-types').FileSystemFileHandle;

      const result = await FileSystemAccessTreeAccessors.fromFileHandle(fileHandle, {
        requireWritePermission: true
      });
      expect(result).toFailWith(/write permission required/i);
    });

    test('places file at specified filePath when filePath is provided', async () => {
      const fileHandle = createMockFileHandle('collection.yaml', {
        content: 'items: {}',
        type: 'text/plain'
      });

      const result = await FileSystemAccessTreeAccessors.fromFileHandle(fileHandle, {
        filePath: '/data/confections/collection.yaml'
      });
      expect(result).toSucceedAndSatisfy((accessors) => {
        expect(accessors.getFileContents('/data/confections/collection.yaml')).toSucceedWith('items: {}');
      });
    });

    test('write-back syncs to original file handle', async () => {
      let writtenContent = '';
      const fileHandle = createMockFileHandle(
        'collection.yaml',
        { content: 'original', type: 'text/plain' },
        (content) => {
          writtenContent = content;
        }
      );

      const accessors = (await FileSystemAccessTreeAccessors.fromFileHandle(fileHandle)).orThrow();
      accessors.saveFileContents('/collection.yaml', 'modified').orThrow();
      expect(accessors.isDirty()).toBe(true);

      const syncResult = await accessors.syncToDisk();
      expect(syncResult).toSucceed();
      expect(accessors.isDirty()).toBe(false);
      expect(writtenContent).toBe('modified');
    });

    test('write-back reaches the original handle when filePath is not in canonical form', async () => {
      let writtenContent = '';
      const fileHandle = createMockFileHandle(
        'x.yaml',
        { content: 'original', type: 'text/plain' },
        (content) => {
          writtenContent = content;
        }
      );

      const accessors = (
        await FileSystemAccessTreeAccessors.fromFileHandle(fileHandle, { filePath: '/data//x.yaml' })
      ).orThrow();
      accessors.saveFileContents('/data/x.yaml', 'modified').orThrow();

      expect(await accessors.syncToDisk()).toSucceed();
      expect(accessors.isDirty()).toBe(false);
      expect(writtenContent).toBe('modified');
    });
  });

  describe('FileApiTreeAccessors.createPersistentFromFile', () => {
    test('creates a FileTree from a single file handle', async () => {
      const fileHandle = createMockFileHandle('collection.yaml', {
        content: 'metadata:\n  name: Test\nitems: {}',
        type: 'text/plain'
      });

      const result = await FileApiTreeAccessors.createPersistentFromFile(fileHandle);
      expect(result).toSucceedAndSatisfy((tree) => {
        expect(tree).toBeInstanceOf(FileTree.FileTree);
        expect(tree.getFile('/collection.yaml')).toSucceed();
      });
    });

    test('fails when file handle cannot be opened', async () => {
      const fileHandle = createMockFileHandle('collection.yaml', {
        content: 'content',
        type: 'text/plain',
        failOnRead: true
      });

      const result = await FileApiTreeAccessors.createPersistentFromFile(fileHandle);
      expect(result).toFail();
    });
  });

  describe('persistence operations', () => {
    describe('isDirty and getDirtyPaths', () => {
      test('returns false when no changes made', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const accessors = (await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle)).orThrow();
        expect(accessors.isDirty()).toBe(false);
        expect(accessors.getDirtyPaths()).toEqual([]);
      });

      test('returns true after saving file contents', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        accessors.saveFileContents('/test.txt', 'modified').orThrow();

        expect(accessors.isDirty()).toBe(true);
        expect(accessors.getDirtyPaths()).toEqual(['/test.txt']);
      });

      test('tracks multiple dirty files', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'file1.txt': { content: 'content1', type: 'text/plain' },
          'file2.txt': { content: 'content2', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        accessors.saveFileContents('/file1.txt', 'modified1').orThrow();
        accessors.saveFileContents('/file2.txt', 'modified2').orThrow();

        expect(accessors.isDirty()).toBe(true);
        expect(accessors.getDirtyPaths()).toContain('/file1.txt');
        expect(accessors.getDirtyPaths()).toContain('/file2.txt');
      });
    });

    describe('syncToDisk', () => {
      test('syncs modified files to disk', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        accessors.saveFileContents('/test.txt', 'modified').orThrow();
        expect(accessors.isDirty()).toBe(true);

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toSucceed();
        expect(accessors.isDirty()).toBe(false);

        // Verify the file was actually written
        const fileHandle = await dirHandle.getFileHandle('test.txt');
        const file = await fileHandle.getFile();
        const content = await file.text();
        expect(content).toBe('modified');
      });

      test('syncs multiple files in one operation', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'file1.txt': { content: 'content1', type: 'text/plain' },
          'file2.txt': { content: 'content2', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        accessors.saveFileContents('/file1.txt', 'modified1').orThrow();
        accessors.saveFileContents('/file2.txt', 'modified2').orThrow();

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toSucceed();
        expect(accessors.isDirty()).toBe(false);
      });

      test('creates new files when syncing', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'existing.txt': { content: 'existing', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        // Add a new file to the in-memory tree
        accessors.saveFileContents('/newfile.txt', 'new content').orThrow();

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toSucceed();

        // Verify the new file was created
        const fileHandle = await dirHandle.getFileHandle('newfile.txt');
        expect(fileHandle).toBeDefined();
        const file = await fileHandle.getFile();
        const content = await file.text();
        expect(content).toBe('new content');
      });

      test('creates nested directories when syncing new files', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'existing.txt': { content: 'existing', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        accessors.saveFileContents('/src/utils/helper.js', 'export const help = () => {};').orThrow();

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toSucceed();

        // Verify nested directories were created
        const srcDir = await dirHandle.getDirectoryHandle('src');
        const utilsDir = await srcDir.getDirectoryHandle('utils');
        const fileHandle = await utilsDir.getFileHandle('helper.js');
        expect(fileHandle).toBeDefined();
      });

      test('fails when write permission not granted', async () => {
        const dirHandle = createMockDirectoryHandle(
          '/',
          { 'test.txt': { content: 'original', type: 'text/plain' } },
          { hasWritePermission: false }
        );

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
            mutable: true,
            requireWritePermission: false
          })
        ).orThrow();

        accessors.saveFileContents('/test.txt', 'modified').orThrow();

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toFailWith(/write permission not granted/i);
      });

      test('clears dirty state after successful sync', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'file1.txt': { content: 'content1', type: 'text/plain' },
          'file2.txt': { content: 'content2', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        accessors.saveFileContents('/file1.txt', 'modified1').orThrow();
        accessors.saveFileContents('/file2.txt', 'modified2').orThrow();
        expect(accessors.isDirty()).toBe(true);

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toSucceed();
        expect(accessors.isDirty()).toBe(false);
        expect(accessors.getDirtyPaths()).toEqual([]);
      });
    });

    describe('autoSync mode', () => {
      test('automatically syncs changes when autoSync is enabled', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
            mutable: true,
            autoSync: true
          })
        ).orThrow();

        accessors.saveFileContents('/test.txt', 'modified').orThrow();

        // Give auto-sync a moment to complete (it's fire-and-forget)
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Verify the file was written
        const fileHandle = await dirHandle.getFileHandle('test.txt');
        const file = await fileHandle.getFile();
        const content = await file.text();
        expect(content).toBe('modified');
      });

      test('does not auto-sync when autoSync is disabled', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
            mutable: true,
            autoSync: false
          })
        ).orThrow();

        accessors.saveFileContents('/test.txt', 'modified').orThrow();

        // Verify file is marked dirty but not synced
        expect(accessors.getDirtyPaths()).toContain('/test.txt');

        // In-memory content should be modified
        expect(accessors.getFileContents('/test.txt')).toSucceedWith('modified');
      });

      test('logs when save auto-sync returns a failure Result', async () => {
        const logger = {
          detail: jest.fn(),
          info: jest.fn(),
          warn: jest.fn(),
          error: jest.fn()
        } as unknown as Logging.LogReporter<unknown>;
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
            mutable: true,
            autoSync: true,
            logger
          })
        ).orThrow();

        (
          accessors as unknown as {
            _syncFile: (_path: string) => Promise<Result<void>>;
          }
        )._syncFile = async () => fail<void>('simulated save sync failure');

        accessors.saveFileContents('/test.txt', 'modified').orThrow();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('simulated save sync failure'));
      });

      test('logs when delete auto-sync throws unexpectedly', async () => {
        const logger = {
          detail: jest.fn(),
          info: jest.fn(),
          warn: jest.fn(),
          error: jest.fn()
        } as unknown as Logging.LogReporter<unknown>;
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
            mutable: true,
            autoSync: true,
            logger
          })
        ).orThrow();

        (
          accessors as unknown as {
            _deleteFileFromDisk: (_path: string) => Promise<Result<void>>;
          }
        )._deleteFileFromDisk = async () => {
          throw new Error('simulated delete throw');
        };

        accessors.deleteFile('/test.txt').orThrow();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('simulated delete throw'));
      });
    });

    describe('changes made while others are being written', () => {
      let files: Record<string, IMockFileData>;
      let dirHandle: IDirectoryHandle;
      let logger: Logging.LogReporter<unknown>;
      let logged: Logging.InMemoryLogger;

      /** A promise the test settles. */
      function deferred(): { promise: Promise<void>; resolve: () => void } {
        let settle: () => void = () => undefined;
        const promise = new Promise<void>((resolve) => {
          settle = resolve;
        });
        return { promise, resolve: () => settle() };
      }

      async function open(autoSync: boolean): Promise<FileSystemAccessTreeAccessors> {
        return (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
            mutable: true,
            autoSync,
            logger
          })
        ).orThrow();
      }

      /** Runs `action` while the next write to a file is in progress, and then fails that write if asked to. */
      async function duringWrite(name: string, action: () => void, error?: string): Promise<void> {
        const handle = await dirHandle.getFileHandle(name);
        const createWritable = handle.createWritable.bind(handle);
        handle.createWritable = async () => {
          handle.createWritable = createWritable;
          const writable = await createWritable();
          action();
          if (error !== undefined) {
            throw new Error(error);
          }
          return writable;
        };
      }

      beforeEach(() => {
        files = {
          'a.txt': { content: 'original', type: 'text/plain' },
          'b.txt': { content: 'original', type: 'text/plain' }
        };
        dirHandle = createMockDirectoryHandle('/', files);
        logged = new Logging.InMemoryLogger();
        logger = new Logging.LogReporter<unknown>({ logger: logged });
      });

      test.each([true, false])(
        'syncs a file changed again during the sync (autoSync %s)',
        async (autoSync) => {
          const accessors = await open(autoSync);
          await duringWrite('b.txt', () => accessors.saveFileContents('/a.txt', 'second').orThrow());
          accessors.saveFileContents('/a.txt', 'first').orThrow();
          accessors.saveFileContents('/b.txt', 'first').orThrow();
          expect(await accessors.syncToDisk()).toSucceed();
          expect(files['a.txt'].content).toBe('second');
          expect(files['b.txt'].content).toBe('first');
          expect(accessors.isDirty()).toBe(false);
        }
      );

      test.each([true, false])('syncs a file changed while it is written (autoSync %s)', async (autoSync) => {
        const accessors = await open(autoSync);
        await duringWrite('a.txt', () => accessors.saveFileContents('/a.txt', 'second').orThrow());
        accessors.saveFileContents('/a.txt', 'first').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(files['a.txt'].content).toBe('second');
        expect(accessors.isDirty()).toBe(false);
      });

      test('keeps only a file that failed for the next sync', async () => {
        const accessors = await open(false);
        await duringWrite('a.txt', () => undefined, 'disk full');
        accessors.saveFileContents('/a.txt', 'changed').orThrow();
        accessors.saveFileContents('/b.txt', 'changed').orThrow();
        expect(await accessors.syncToDisk()).toFailWith(/1 file[^]*a\.txt.*disk full/i);
        expect(accessors.getDirtyPaths()).toEqual(['/a.txt']);
        expect(files['b.txt'].content).toBe('changed');
        expect(await accessors.syncToDisk()).toSucceed();
        expect(files['a.txt'].content).toBe('changed');
        expect(accessors.isDirty()).toBe(false);
      });

      test('a file stays dirty until its automatic sync ends, and then is clean', async () => {
        const accessors = await open(true);
        const handle = await dirHandle.getFileHandle('a.txt');
        const createWritable = handle.createWritable.bind(handle);
        const writing = deferred();
        const release = deferred();
        const spy = jest.spyOn(handle, 'createWritable').mockImplementationOnce(async () => {
          writing.resolve();
          await release.promise;
          return createWritable();
        });
        accessors.saveFileContents('/a.txt', 'changed').orThrow();
        await writing.promise;
        expect(accessors.getDirtyPaths()).toEqual(['/a.txt']);
        release.resolve();
        // Waits for the automatic sync, and writes nothing more if it left the file clean.
        expect(await accessors.syncToDisk()).toSucceed();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(files['a.txt'].content).toBe('changed');
        expect(accessors.isDirty()).toBe(false);
      });

      test('tries a file again if its automatic sync failed', async () => {
        const accessors = await open(true);
        await duringWrite('a.txt', () => undefined, 'disk full');
        accessors.saveFileContents('/a.txt', 'changed').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(files['a.txt'].content).toBe('changed');
      });

      test.each([true, false])('deletes a file once (autoSync %s)', async (autoSync) => {
        const accessors = await open(autoSync);
        const removeEntry = jest.spyOn(dirHandle, 'removeEntry');
        accessors.deleteFile('/a.txt').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(removeEntry).toHaveBeenCalledTimes(1);
        expect(Object.keys(files)).toEqual(['b.txt']);
        expect(accessors.isDirty()).toBe(false);
      });

      test('deletes a file that was never written, or is already gone', async () => {
        const accessors = await open(false);
        accessors.saveFileContents('/new/c.txt', 'new').orThrow();
        accessors.deleteFile('/new/c.txt').orThrow();
        await dirHandle.removeEntry('a.txt');
        accessors.deleteFile('/a.txt').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(accessors.isDirty()).toBe(false);
      });

      test('does not take a file for deleted when its folder is not available', async () => {
        const accessors = await open(false);
        const unavailable = new DOMException('no such folder', 'NotFoundError');
        jest.spyOn(dirHandle, 'removeEntry').mockRejectedValueOnce(unavailable);
        jest.spyOn(dirHandle, 'entries').mockImplementationOnce(() => {
          throw unavailable;
        });
        accessors.deleteFile('/a.txt').orThrow();
        expect(await accessors.syncToDisk()).toFailWith(/no such folder/i);
        expect(accessors.getDirtyPaths()).toEqual(['/a.txt']);
        expect(await accessors.syncToDisk()).toSucceed();
        expect(Object.keys(files)).toEqual(['b.txt']);
      });

      test('a slow write does not replace a newer one', async () => {
        const accessors = await open(true);
        const handle = await dirHandle.getFileHandle('a.txt');
        const createWritable = handle.createWritable.bind(handle);
        const closing = deferred();
        const release = deferred();
        jest.spyOn(handle, 'createWritable').mockImplementationOnce(async () => {
          const writable = await createWritable();
          const close = writable.close.bind(writable);
          writable.close = async () => {
            closing.resolve();
            await release.promise;
            return close();
          };
          return writable;
        });
        accessors.saveFileContents('/a.txt', 'first').orThrow();
        await closing.promise;
        accessors.saveFileContents('/a.txt', 'second').orThrow();
        const sync = accessors.syncToDisk();
        release.resolve();
        expect(await sync).toSucceed();
        expect(files['a.txt'].content).toBe('second');
        expect(accessors.isDirty()).toBe(false);
      });

      test.each([
        ['/a.txt', 'a.txt'],
        ['a.txt', '/a.txt']
      ])('deletes a file saved as %s and deleted as %s', async (saved, deleted) => {
        const accessors = await open(false);
        accessors.saveFileContents(saved, 'changed').orThrow();
        accessors.deleteFile(deleted).orThrow();
        expect(accessors.getDirtyPaths()).toEqual(['/a.txt']);
        expect(await accessors.syncToDisk()).toSucceed();
        expect(Object.keys(files)).toEqual(['b.txt']);
        expect(accessors.isDirty()).toBe(false);
        expect(await accessors.syncToDisk()).toSucceed();
      });

      test.each([
        ['/a.txt', 'a.txt'],
        ['a.txt', '/a.txt']
      ])('writes a file deleted as %s and saved again as %s', async (deleted, saved) => {
        const accessors = await open(false);
        accessors.deleteFile(deleted).orThrow();
        accessors.saveFileContents(saved, 'again').orThrow();
        expect(accessors.getDirtyPaths()).toEqual(['/a.txt']);
        expect(await accessors.syncToDisk()).toSucceed();
        expect(files['a.txt'].content).toBe('again');
        expect(accessors.isDirty()).toBe(false);
      });

      test('writes a new file saved under a relative path', async () => {
        const accessors = await open(true);
        accessors.saveFileContents('new/c.txt', 'new').orThrow();
        expect(accessors.getDirtyPaths()).toEqual(['/new/c.txt']);
        expect(await accessors.syncToDisk()).toSucceed();
        expect(files['new/c.txt'].content).toBe('new');
        accessors.saveFileContents('/new/c.txt', 'again').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(files['new/c.txt'].content).toBe('again');
        expect(accessors.isDirty()).toBe(false);
      });

      test('does not report a failure for a file an automatic sync has since written', async () => {
        const accessors = await open(true);
        const handle = await dirHandle.getFileHandle('a.txt');
        jest
          .spyOn(handle, 'createWritable')
          .mockRejectedValueOnce(new Error('disk full'))
          .mockImplementationOnce(async () => {
            accessors.saveFileContents('/a.txt', 'second').orThrow();
            accessors.saveFileContents('/b.txt', 'changed').orThrow();
            throw new Error('disk full');
          });
        accessors.saveFileContents('/a.txt', 'first').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(files['a.txt'].content).toBe('second');
        expect(files['b.txt'].content).toBe('changed');
        expect(accessors.isDirty()).toBe(false);
      });

      test('names the operation a sync actually performed when it fails', async () => {
        const accessors = await open(true);
        await duringWrite('a.txt', () => accessors.deleteFile('/a.txt').orThrow());
        const removeEntry = jest.spyOn(dirHandle, 'removeEntry').mockRejectedValue(new Error('locked'));
        accessors.saveFileContents('/a.txt', 'changed').orThrow();
        expect(await accessors.syncToDisk()).toFailWith(/delete \/a\.txt: .*locked/i);
        removeEntry.mockRestore();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(Object.keys(files)).toEqual(['b.txt']);
      });

      test('an automatic save names the deletion it performed instead when that fails', async () => {
        const accessors = await open(true);
        jest.spyOn(dirHandle, 'removeEntry').mockRejectedValueOnce(new Error('locked'));
        accessors.saveFileContents('/a.txt', 'changed').orThrow();
        accessors.deleteFile('/a.txt').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(logged.logged.join('\n')).toMatch(/Auto-delete failed for \/a\.txt: .*locked/i);
        expect(logged.logged.join('\n')).not.toMatch(/Auto-save/);
        expect(Object.keys(files)).toEqual(['b.txt']);
      });

      test('a file that keeps changing does not hold up the others', async () => {
        const accessors = await open(false);
        const order: string[] = [];
        for (const name of ['a.txt', 'b.txt']) {
          const handle = await dirHandle.getFileHandle(name);
          const createWritable = handle.createWritable.bind(handle);
          handle.createWritable = async () => {
            order.push(name);
            if (name === 'a.txt' && order.length < 4) {
              accessors.saveFileContents('/a.txt', `change ${order.length}`).orThrow();
            }
            return createWritable();
          };
        }
        accessors.saveFileContents('/a.txt', 'changed').orThrow();
        accessors.saveFileContents('/b.txt', 'changed').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(order.slice(0, 2)).toEqual(['a.txt', 'b.txt']);
      });

      test('replaces a file that was deleted and then saved again', async () => {
        const accessors = await open(false);
        accessors.deleteFile('/a.txt').orThrow();
        accessors.saveFileContents('/a.txt', 'again').orThrow();
        expect(accessors.getDirtyPaths()).toEqual(['/a.txt']);
        expect(await accessors.syncToDisk()).toSucceed();
        expect(files['a.txt'].content).toBe('again');
      });

      test.each([undefined, 'disk full'])(
        'deletes a file that was deleted while it was written, and can save it again (error %s)',
        async (error) => {
          const accessors = await open(false);
          await duringWrite('a.txt', () => accessors.deleteFile('/a.txt').orThrow(), error);
          accessors.saveFileContents('/a.txt', 'changed').orThrow();
          expect(await accessors.syncToDisk()).toSucceed();
          expect(Object.keys(files)).toEqual(['b.txt']);

          accessors.saveFileContents('/a.txt', 'again').orThrow();
          expect(await accessors.syncToDisk()).toSucceed();
          expect(files['a.txt'].content).toBe('again');
        }
      );

      test('deletes a new file that was deleted while it was being created', async () => {
        const accessors = await open(false);
        const getFileHandle = dirHandle.getFileHandle.bind(dirHandle);
        jest.spyOn(dirHandle, 'getFileHandle').mockImplementationOnce(async (name, options) => {
          const handle = await getFileHandle(name, options);
          accessors.deleteFile('/c.txt').orThrow();
          return handle;
        });
        accessors.saveFileContents('/c.txt', 'new').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(Object.keys(files)).toEqual(['a.txt', 'b.txt']);

        accessors.saveFileContents('/c.txt', 'again').orThrow();
        expect(await accessors.syncToDisk()).toSucceed();
        expect(files['c.txt'].content).toBe('again');
      });
    });

    describe('fileIsMutable', () => {
      test('returns persistent detail when write permission granted', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'test', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        const result = accessors.fileIsMutable('/test.txt');
        expect(result).toSucceedWithDetail(true, 'persistent');
      });

      test('returns transient detail when write permission not granted', async () => {
        const dirHandle = createMockDirectoryHandle(
          '/',
          { 'test.txt': { content: 'test', type: 'text/plain' } },
          { hasWritePermission: false }
        );

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
            mutable: true,
            requireWritePermission: false
          })
        ).orThrow();

        const result = accessors.fileIsMutable('/test.txt');
        expect(result).toSucceedWithDetail(true, 'transient');
      });

      test('returns not-mutable when mutability disabled', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'test', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: false })
        ).orThrow();

        const result = accessors.fileIsMutable('/test.txt');
        expect(result).toFailWithDetail(/mutability is disabled/i, 'not-mutable');
      });
    });

    describe('integration with FileApiTreeAccessors', () => {
      test('createPersistent creates FileTree with persistent accessors', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'test content', type: 'text/plain' }
        });

        const result = await FileApiTreeAccessors.createPersistent(dirHandle, { mutable: true });
        expect(result).toSucceed();

        const tree = result.orThrow();
        expect(tree).toBeInstanceOf(FileTree.FileTree);
        expect(FileTree.isPersistentAccessors(tree.hal)).toBe(true);

        const file = tree.getFile('/test.txt').orThrow();
        expect(FileTree.isMutableFileItem(file)).toBe(true);
        if (FileTree.isMutableFileItem(file)) {
          expect(file.getIsMutable()).toSucceedWithDetail(true, 'persistent');
        }
      });

      test('createPersistent with autoSync option', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const result = await FileApiTreeAccessors.createPersistent(dirHandle, {
          mutable: true,
          autoSync: true
        });

        expect(result).toSucceedAndSatisfy((tree) => {
          expect(tree).toBeInstanceOf(FileTree.FileTree);
        });

        const tree = result.orThrow();
        const file = tree.getFile('/test.txt').orThrow();
        expect(FileTree.isMutableFileItem(file)).toBe(true);
        if (FileTree.isMutableFileItem(file)) {
          file.setRawContents('modified').orThrow();
        }

        // Give auto-sync time to complete
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Verify file was written
        const fileHandle = await dirHandle.getFileHandle('test.txt');
        const diskFile = await fileHandle.getFile();
        const content = await diskFile.text();
        expect(content).toBe('modified');
      });

      test('createPersistent fails with appropriate error', async () => {
        const dirHandle = createMockDirectoryHandle(
          '/',
          { 'test.txt': { content: 'test', type: 'text/plain' } },
          { hasWritePermission: false }
        );

        const result = await FileApiTreeAccessors.createPersistent(dirHandle, {
          requireWritePermission: true
        });
        expect(result).toFailWith(/write permission required/i);
      });
    });

    describe('error handling', () => {
      test('handles permission query errors gracefully', async () => {
        const dirHandle = createMockDirectoryHandle(
          '/',
          { 'test.txt': { content: 'test', type: 'text/plain' } },
          { permissionError: true }
        );

        const result = await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
          requireWritePermission: false
        });
        // Should succeed but without write permission due to error
        expect(result).toSucceed();
      });

      test('handles permission status "prompt" by requesting permission', async () => {
        const dirHandle = createMockDirectoryHandle(
          '/',
          { 'test.txt': { content: 'test', type: 'text/plain' } },
          { permissionStatus: 'prompt', requestGranted: true }
        );

        const result = await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, {
          requireWritePermission: true
        });
        expect(result).toSucceedAndSatisfy((accessors) => {
          expect(accessors).toBeInstanceOf(FileSystemAccessTreeAccessors);
        });
      });

      test('handles sync failures with aggregated errors', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'file1.txt': { content: 'content1', type: 'text/plain' },
          'file2.txt': { content: 'content2', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        // Modify files
        accessors.saveFileContents('/file1.txt', 'modified1').orThrow();
        accessors.saveFileContents('/file2.txt', 'modified2').orThrow();

        // Replace the file handles with ones that fail to write
        const handles = (accessors as unknown as Record<string, unknown>)._handles as Map<
          string,
          FileSystemFileHandle
        >;
        for (const [, handle] of handles) {
          handle.createWritable = jest.fn().mockRejectedValue(new Error('Write permission denied'));
        }

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toFailWith(/Failed to sync 2 file\(s\)/i);
      });

      test('handles getFileContents failure during sync', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        // Add a new file
        accessors.saveFileContents('/newfile.txt', 'new content').orThrow();

        // Override getFileContents to fail
        const originalGetFileContents = accessors.getFileContents.bind(accessors);
        accessors.getFileContents = jest.fn((path: string) => {
          if (path === '/newfile.txt') {
            return Failure.with('File read error');
          }
          return originalGetFileContents(path);
        });

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toFailWith(/File read error/i);
      });

      test('handles file write failure during sync', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'test.txt': { content: 'original', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        accessors.saveFileContents('/test.txt', 'modified').orThrow();

        // Replace the handle with one that fails to write
        const handles = (accessors as unknown as Record<string, unknown>)._handles as Map<
          string,
          FileSystemFileHandle
        >;
        const handle = handles.get('/test.txt');
        expect(handle).toBeDefined();
        handle!.createWritable = jest.fn().mockRejectedValue(new Error('Disk full'));

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toFailWith(/Failed to write file.*Disk full/i);
      });

      test('handles invalid file path with no filename', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'existing.txt': { content: 'existing', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        // Override resolveAbsolutePath to return an empty path to trigger the error
        const originalResolveAbsolutePath = accessors.resolveAbsolutePath.bind(accessors);
        accessors.resolveAbsolutePath = jest.fn((path: string) => {
          if (path === '/badpath') {
            return ''; // This will result in no parts after split
          }
          return originalResolveAbsolutePath(path);
        });

        // Create a new file with the bad path - don't throw if it fails
        const saveResult = accessors.saveFileContents('/badpath', 'content');
        if (saveResult.isFailure()) {
          // saveFileContents itself might reject the path
          expect(saveResult).toFailWith(/invalid file path/i);
        } else {
          // If save succeeded, sync should fail
          const syncResult = await accessors.syncToDisk();
          expect(syncResult).toFailWith(/Invalid file path/i);
        }
      });

      test('handles file creation failure in _createAndWriteFile', async () => {
        const dirHandle = createMockDirectoryHandle('/', {
          'existing.txt': { content: 'existing', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        // Add a new file that will need to be created
        accessors.saveFileContents('/newdir/newfile.txt', 'new content').orThrow();

        // Mock getDirectoryHandle to fail
        const rootDir = (accessors as unknown as Record<string, unknown>)
          ._rootDir as FileSystemDirectoryHandle;
        rootDir.getDirectoryHandle = jest.fn().mockRejectedValue(new Error('Permission denied'));

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toFailWith(/Failed to create file.*Permission denied/i);
      });

      test('successfully deletes a root-level file from disk via syncToDisk pending deletions', async () => {
        // Covers lines 329-333: the pending deletions loop in syncToDisk
        const dirHandle = createMockDirectoryHandle('/', {
          'toDelete.txt': { content: 'will be deleted', type: 'text/plain' },
          'keep.txt': { content: 'stays', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        // Delete the file from in-memory tree
        accessors.deleteFile('/toDelete.txt').orThrow();
        expect(accessors.isDirty()).toBe(true);
        expect(accessors.getDirtyPaths()).toContain('/toDelete.txt');

        // syncToDisk should process the pending deletion
        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toSucceed();
        expect(accessors.isDirty()).toBe(false);
      });

      test('successfully deletes a nested file from disk via syncToDisk (navigates parent dirs)', async () => {
        // Covers lines 468-469: getDirectoryHandle navigation loop in _deleteFileFromDisk
        const dirHandle = createMockDirectoryHandle('/', {
          'src/utils/helper.txt': { content: 'to be deleted', type: 'text/plain' },
          'src/index.txt': { content: 'stays', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        // Delete the nested file
        accessors.deleteFile('/src/utils/helper.txt').orThrow();
        expect(accessors.isDirty()).toBe(true);

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toSucceed();
        expect(accessors.isDirty()).toBe(false);
      });

      test('aggregates deletion errors when _deleteFileFromDisk fails during syncToDisk', async () => {
        // Covers lines 330-332: the error aggregation when _deleteFileFromDisk returns failure
        const dirHandle = createMockDirectoryHandle('/', {
          'toDelete.txt': { content: 'content', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        accessors.deleteFile('/toDelete.txt').orThrow();

        // Make removeEntry fail to trigger the error path in _deleteFileFromDisk
        const rootDir = (accessors as unknown as Record<string, unknown>)
          ._rootDir as FileSystemDirectoryHandle;
        rootDir.removeEntry = jest.fn().mockRejectedValue(new Error('Cannot delete: file locked'));

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toFailWith(/Failed to sync 1 file/i);
        expect(syncResult).toFailWith(/delete.*toDelete\.txt/i);
      });

      test('catch block in _deleteFileFromDisk when removeEntry throws', async () => {
        // Covers lines 473-476: the catch block in _deleteFileFromDisk
        const dirHandle = createMockDirectoryHandle('/', {
          'target.txt': { content: 'content', type: 'text/plain' }
        });

        const accessors = (
          await FileSystemAccessTreeAccessors.fromDirectoryHandle(dirHandle, { mutable: true })
        ).orThrow();

        accessors.deleteFile('/target.txt').orThrow();

        // Directly make _rootDir.removeEntry throw a non-Error value to test the catch branch
        const rootDir = (accessors as unknown as Record<string, unknown>)
          ._rootDir as FileSystemDirectoryHandle;
        rootDir.removeEntry = jest.fn().mockRejectedValue('non-error string');

        const syncResult = await accessors.syncToDisk();
        expect(syncResult).toFailWith(/Failed to delete file.*non-error string/i);
      });
    });
  });
});
