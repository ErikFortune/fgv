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
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DirectoryItem,
  FileTreeItem,
  FsFileTreeAccessors,
  IFileTreeAccessors,
  InMemoryTreeAccessors,
  inMemory
} from '../../../packlets/file-tree';

/** What the listing says about `name`: the contract `getChild` is defined by. */
function listed(dir: DirectoryItem, name: string): { type: string; absolutePath: string } | undefined {
  const child: FileTreeItem | undefined = dir
    .getChildren()
    .orThrow()
    .find((c) => c.name === name);
  return child === undefined ? undefined : { type: child.type, absolutePath: child.absolutePath };
}

function shape(item: FileTreeItem | undefined): { type: string; absolutePath: string } | undefined {
  return item === undefined ? undefined : { type: item.type, absolutePath: item.absolutePath };
}

describe('getChild / getChildItem', () => {
  describe('filesystem', () => {
    let at: string;
    let hal: FsFileTreeAccessors;

    beforeEach(() => {
      at = fs.mkdtempSync(path.join(os.tmpdir(), 'fgv-getchild-'));
      fs.mkdirSync(path.join(at, 'sub'));
      fs.writeFileSync(path.join(at, 'file.md'), 'hello');
      fs.mkdirSync(path.join(at, 'target'));
      fs.writeFileSync(path.join(at, 'target', 'inner.md'), 'linked');
      fs.symlinkSync(path.join(at, 'target'), path.join(at, 'dir-link'));
      fs.symlinkSync(path.join(at, 'file.md'), path.join(at, 'file-link.md'));
      fs.symlinkSync(path.join(at, 'nowhere'), path.join(at, 'dangling'));
      hal = new FsFileTreeAccessors({ prefix: at, mutable: true });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      fs.rmSync(at, { recursive: true, force: true });
    });

    test('agrees with the listing on files, directories, links and absent names', () => {
      const dir = DirectoryItem.create(at, hal).orThrow();
      for (const name of ['sub', 'file.md', 'target', 'dir-link', 'file-link.md', 'dangling', 'absent']) {
        expect(dir.getChild(name)).toSucceedAndSatisfy((item: FileTreeItem | undefined) => {
          expect(shape(item)).toEqual(listed(dir, name));
        });
      }
    });

    test('does not resolve a symbolic link that getItem would follow', () => {
      const dir = DirectoryItem.create(at, hal).orThrow();
      expect(hal.getItem(path.join(at, 'dir-link'))).toSucceedAndSatisfy((item: FileTreeItem) =>
        expect(item.type).toBe('directory')
      );
      expect(dir.getChild('dir-link')).toSucceedWith(undefined);
      expect(dir.getChild('file-link.md')).toSucceedWith(undefined);
    });

    test('a name that is not one segment is never a child', () => {
      const dir = DirectoryItem.create(at, hal).orThrow();
      for (const name of ['', '.', '..', 'target/inner.md']) {
        expect(dir.getChild(name)).toSucceedWith(undefined);
      }
    });

    test('fails where the listing fails: a missing directory or a file', () => {
      expect(hal.getChildren(path.join(at, 'missing'))).toFail();
      expect(hal.getChildItem(path.join(at, 'missing'), 'x')).toFail();
      expect(hal.getChildren(path.join(at, 'file.md'))).toFail();
      expect(hal.getChildItem(path.join(at, 'file.md'), 'x')).toFailWith(/ENOTDIR/);
    });

    test.each<NodeJS.Platform>(['linux', 'darwin', 'win32'])(
      'finds a child without listing the directory (%s path)',
      (platform) => {
        jest.spyOn(os, 'platform').mockReturnValue(platform);
        const dir = DirectoryItem.create(at, hal).orThrow();
        const readdir = jest.spyOn(fs, 'readdirSync');
        expect(dir.getChild('file.md')).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
          expect(item?.type).toBe('file')
        );
        expect(dir.getChild('sub')).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
          expect(item?.type).toBe('directory')
        );
        expect(readdir).not.toHaveBeenCalled();
      }
    );

    test('a name too long to look up is decided by the listing, as absent', () => {
      const dir = DirectoryItem.create(at, hal).orThrow();
      expect(dir.getChild('x'.repeat(300))).toSucceedWith(undefined);
      expect(hal.getChildItem(path.join(at, 'missing'), 'x'.repeat(300))).toFail();
    });

    test.each(['EACCES', 'EPERM'])('a child lstat refused with %s is decided by the listing', (code) => {
      const realLstat: typeof fs.lstatSync = fs.lstatSync;
      jest.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (path.dirname(String(p)) === at) {
          throw Object.assign(new Error(`${code}: refused, lstat '${String(p)}'`), { code });
        }
        return realLstat(p, options);
      }) as typeof fs.lstatSync);
      const dir = DirectoryItem.create(at, hal).orThrow();
      expect(dir.getChild('file.md')).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
        expect(shape(item)).toEqual(listed(dir, 'file.md'))
      );
      expect(dir.getChild('sub')).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
        expect(item?.type).toBe('directory')
      );
      expect(dir.getChild('absent')).toSucceedWith(undefined);
      expect(dir.getChild('dir-link')).toSucceedWith(undefined);
    });

    test('a parent that is not a directory fails as the listing does, even when the child reads absent', () => {
      const realLstat: typeof fs.lstatSync = fs.lstatSync;
      const parent = path.join(at, 'file.md');
      jest
        .spyOn(fs, 'lstatSync')
        .mockImplementation(((p: fs.PathLike, options?: fs.StatSyncOptions) =>
          path.dirname(String(p)) === parent ? undefined : realLstat(p, options)) as typeof fs.lstatSync);
      const listing = hal.getChildren(parent);
      expect(listing).toFail();
      expect(hal.getChildItem(parent, 'x')).toFailWith(listing.message);
    });

    test('a drive-relative name on Windows is never a child, and is not looked up', () => {
      jest.spyOn(os, 'platform').mockReturnValue('win32');
      const dir = DirectoryItem.create(at, hal).orThrow();
      const lstat = jest.spyOn(fs, 'lstatSync');
      expect(dir.getChild('C:file.md')).toSucceedWith(undefined);
      expect(lstat).not.toHaveBeenCalled();
    });

    test('is confined like the listing', () => {
      const verified = new FsFileTreeAccessors({ prefix: at, absolutePathPolicy: 'verified' });
      expect(verified.getChildren(path.join(at, '..'))).toFailWith(/outside the tree prefix/);
      expect(verified.getChildItem(path.join(at, '..'), 'x')).toFailWith(/outside the tree prefix/);
    });
  });

  describe('filesystem that resolves names case-insensitively', () => {
    let at: string;
    let hal: FsFileTreeAccessors;
    let onDisk: string[];
    const realLstat: typeof fs.lstatSync = fs.lstatSync;
    const realRealpath: typeof fs.realpathSync.native = fs.realpathSync.native;

    /** The on-disk spelling a case-insensitive directory resolves `p`'s last component to. */
    function folded(p: string): string | undefined {
      const wanted = foldKey(path.basename(p));
      const match = path.dirname(p) === at ? onDisk.find((n) => foldKey(n) === wanted) : undefined;
      return match === undefined ? undefined : path.join(at, match);
    }

    /** A casefold key: compatibility-decomposed, the soft hyphen ignored, lower-cased. */
    function foldKey(name: string): string {
      return name
        .normalize('NFKD')
        .replace(/\u00ad/g, '')
        .toLowerCase();
    }

    beforeEach(() => {
      at = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fgv-getchild-ci-')));
      onDisk = ['NOTE.md', 'Knowledge', 'plain.md', '\u0131NOTE.md', '2024'];
      fs.writeFileSync(path.join(at, 'NOTE.md'), 'upper');
      fs.mkdirSync(path.join(at, 'Knowledge'));
      fs.writeFileSync(path.join(at, 'plain.md'), 'plain');
      // A dotless i (U+0131): its uppercase is ASCII 'I', so no ASCII case swap reaches it.
      fs.writeFileSync(path.join(at, '\u0131NOTE.md'), 'dotless');
      fs.writeFileSync(path.join(at, '2024'), 'digits');
      hal = new FsFileTreeAccessors({ prefix: at, mutable: true });
      // Emulate a case-insensitive directory: a name resolves to the entry that matches it ignoring
      // case. (No listing inside the mock, so `readdirSync` calls are the code's own.)
      jest.spyOn(fs, 'lstatSync').mockImplementation(((
        p: fs.PathLike,
        options?: { readonly throwIfNoEntry?: boolean }
      ) => {
        const onDiskPath = folded(String(p));
        return realLstat(onDiskPath ?? p, options?.throwIfNoEntry === false ? { throwIfNoEntry: false } : {});
      }) as typeof fs.lstatSync);
    });

    afterEach(() => {
      jest.restoreAllMocks();
      fs.rmSync(at, { recursive: true, force: true });
    });

    describe.each<NodeJS.Platform>(['darwin', 'win32'])(
      'on %s, where the real path is spelled as on disk',
      (platform) => {
        beforeEach(() => {
          jest.spyOn(os, 'platform').mockReturnValue(platform);
          jest
            .spyOn(fs.realpathSync, 'native')
            .mockImplementation(
              ((p: fs.PathLike) => folded(String(p)) ?? realRealpath(p)) as typeof realRealpath
            );
        });

        test('a name that only matches ignoring case is not a child, and finding that out lists nothing', () => {
          const dir = DirectoryItem.create(at, hal).orThrow();
          const readdir = jest.spyOn(fs, 'readdirSync');
          expect(dir.getChild('note.md')).toSucceedWith(undefined);
          expect(dir.getChild('knowledge')).toSucceedWith(undefined);
          expect(readdir).not.toHaveBeenCalled();
          expect(listed(dir, 'note.md')).toBeUndefined();
        });

        test('the name as listed is still found, without listing', () => {
          const dir = DirectoryItem.create(at, hal).orThrow();
          const readdir = jest.spyOn(fs, 'readdirSync');
          const found = onDisk.map((name) => dir.getChild(name).orThrow());
          expect(readdir).not.toHaveBeenCalled();
          onDisk.forEach((name, i) => expect(shape(found[i])).toEqual(listed(dir, name)));
        });

        test('falls back to the listing when the real path cannot be read', () => {
          jest.spyOn(fs.realpathSync, 'native').mockImplementation(() => {
            throw new Error('EACCES: permission denied');
          });
          const dir = DirectoryItem.create(at, hal).orThrow();
          const expected = listed(dir, 'NOTE.md');
          const readdir = jest.spyOn(fs, 'readdirSync');
          expect(dir.getChild('note.md')).toSucceedWith(undefined);
          expect(readdir).toHaveBeenCalled();
          readdir.mockClear();
          expect(dir.getChild('NOTE.md')).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
            expect(shape(item)).toEqual(expected)
          );
          expect(readdir).toHaveBeenCalled();
        });
      }
    );

    describe('on Linux, in a casefold directory, where the real path keeps the requested spelling', () => {
      beforeEach(() => {
        jest.spyOn(os, 'platform').mockReturnValue('linux');
        // glibc's realpath(3) does not recover a casefold directory's stored spelling.
        jest
          .spyOn(fs.realpathSync, 'native')
          .mockImplementation(((p: fs.PathLike) => String(p)) as typeof realRealpath);
      });

      test('a name that only matches ignoring case is not a child; the folding directory is listed', () => {
        const dir = DirectoryItem.create(at, hal).orThrow();
        const readdir = jest.spyOn(fs, 'readdirSync');
        expect(dir.getChild('note.md')).toSucceedWith(undefined);
        expect(dir.getChild('knowledge')).toSucceedWith(undefined);
        expect(readdir).toHaveBeenCalled();
        expect(listed(dir, 'note.md')).toBeUndefined();
      });

      test('the name as listed is still found', () => {
        const dir = DirectoryItem.create(at, hal).orThrow();
        for (const name of onDisk) {
          expect(dir.getChild(name)).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
            expect(shape(item)).toEqual(listed(dir, name))
          );
        }
      });

      test('a non-ASCII name that folds onto a differently spelled entry is not a child', () => {
        const dir = DirectoryItem.create(at, hal).orThrow();
        expect(dir.getChild('\u0131note.md')).toSucceedWith(undefined);
        expect(listed(dir, '\u0131note.md')).toBeUndefined();
      });

      test('a non-ASCII name listed exactly is found, by the listing', () => {
        const dir = DirectoryItem.create(at, hal).orThrow();
        const readdir = jest.spyOn(fs, 'readdirSync');
        expect(dir.getChild('\u0131NOTE.md')).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
          expect(item?.name).toBe('\u0131NOTE.md')
        );
        expect(readdir).toHaveBeenCalled();
      });

      test('a name with no ASCII letter is decided by the listing, without a probe', () => {
        const dir = DirectoryItem.create(at, hal).orThrow();
        const lstat = jest.mocked(fs.lstatSync);
        lstat.mockClear();
        const readdir = jest.spyOn(fs, 'readdirSync');
        expect(dir.getChild('2024')).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
          expect(item?.type).toBe('file')
        );
        expect(lstat.mock.calls.map((call) => path.basename(String(call[0])))).toEqual(['2024']);
        expect(readdir).toHaveBeenCalled();
      });

      test('a name with no ASCII letter that folds onto a differently spelled entry is not a child', () => {
        // A soft hyphen (U+00AD) is ignored by case folding, so a stored `20\u00ad24` answers `2024`.
        fs.renameSync(path.join(at, '2024'), path.join(at, '20\u00ad24'));
        onDisk = onDisk.map((n) => (n === '2024' ? '20\u00ad24' : n));
        const dir = DirectoryItem.create(at, hal).orThrow();
        expect(dir.getChild('2024')).toSucceedWith(undefined);
        expect(listed(dir, '2024')).toBeUndefined();
      });
    });
  });

  describe('in-memory', () => {
    function tree(): { hal: InMemoryTreeAccessors; root: DirectoryItem } {
      const t = inMemory(
        [
          { path: '/a/b.md', contents: 'x' },
          { path: '/a/c/d.md', contents: 'y' }
        ],
        {
          mutable: true
        }
      ).orThrow();
      const hal = t.hal as InMemoryTreeAccessors;
      return { hal, root: DirectoryItem.create('/a', hal).orThrow() };
    }

    test('agrees with the listing on files, directories and absent names', () => {
      const { root } = tree();
      for (const name of ['b.md', 'c', 'absent']) {
        expect(root.getChild(name)).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
          expect(shape(item)).toEqual(listed(root, name))
        );
      }
    });

    test('sees a child created after the directory item was obtained', () => {
      const { root } = tree();
      expect(root.getChild('new.md')).toSucceedWith(undefined);
      root.createChildFile('new.md', 'z').orThrow();
      expect(root.getChild('new.md')).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
        expect(item?.type).toBe('file')
      );
    });

    test('fails where the listing fails: a missing directory or a file', () => {
      const { hal } = tree();
      expect(hal.getChildItem('/missing', 'x')).toFailWith(/not found/);
      expect(hal.getChildItem('/a/b.md', 'x')).toFailWith(/not a directory/);
    });
  });

  test('a directory item over accessors without getChildItem falls back to the listing', () => {
    const t = inMemory([{ path: '/a/b.md', contents: 'x' }]).orThrow();
    const base: IFileTreeAccessors = t.hal;
    // A minimal accessors object that lacks the optional method.
    const plain: IFileTreeAccessors = {
      resolveAbsolutePath: (...p) => base.resolveAbsolutePath(...p),
      getExtension: (p) => base.getExtension(p),
      getBaseName: (p, s) => base.getBaseName(p, s),
      joinPaths: (...p) => base.joinPaths(...p),
      getItem: (p) => base.getItem(p),
      getFileContents: (p) => base.getFileContents(p),
      getFileContentType: (p, c) => base.getFileContentType(p, c),
      getChildren: (p) => base.getChildren(p)
    };
    const dir = DirectoryItem.create('/a', plain).orThrow();
    expect(dir.getChild('b.md')).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
      expect(item?.absolutePath).toBe('/a/b.md')
    );
    expect(dir.getChild('absent')).toSucceedWith(undefined);
  });
});
