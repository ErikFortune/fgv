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

    test('is confined like the listing', () => {
      const verified = new FsFileTreeAccessors({ prefix: at, absolutePathPolicy: 'verified' });
      expect(verified.getChildren(path.join(at, '..'))).toFailWith(/outside the tree prefix/);
      expect(verified.getChildItem(path.join(at, '..'), 'x')).toFailWith(/outside the tree prefix/);
    });
  });

  describe('filesystem that resolves names case-insensitively', () => {
    let at: string;
    let hal: FsFileTreeAccessors;
    const realLstat: typeof fs.lstatSync = fs.lstatSync;

    beforeEach(() => {
      at = fs.mkdtempSync(path.join(os.tmpdir(), 'fgv-getchild-ci-'));
      fs.writeFileSync(path.join(at, 'NOTE.md'), 'upper');
      fs.mkdirSync(path.join(at, 'Knowledge'));
      fs.writeFileSync(path.join(at, 'plain.md'), 'plain');
      hal = new FsFileTreeAccessors({ prefix: at, mutable: true });
      // Emulate a case-insensitive directory (as on default macOS or Windows volumes): a name that is
      // absent as spelled resolves to the entry that matches it ignoring case.
      jest.spyOn(fs, 'lstatSync').mockImplementation(((
        p: fs.PathLike,
        options?: { readonly throwIfNoEntry?: boolean }
      ) => {
        const exact = realLstat(p, { throwIfNoEntry: false });
        if (exact !== undefined) {
          return exact;
        }
        const dir = path.dirname(String(p));
        const wanted = path.basename(String(p)).toLowerCase();
        const match = fs.existsSync(dir)
          ? fs.readdirSync(dir).find((n) => n.toLowerCase() === wanted)
          : undefined;
        if (match !== undefined) {
          return realLstat(path.join(dir, match));
        }
        return options?.throwIfNoEntry === false ? undefined : realLstat(p);
      }) as typeof fs.lstatSync);
    });

    afterEach(() => {
      jest.restoreAllMocks();
      fs.rmSync(at, { recursive: true, force: true });
    });

    test('a name that only matches ignoring case is not a child, as the listing would not show it', () => {
      const dir = DirectoryItem.create(at, hal).orThrow();
      expect(dir.getChild('note.md')).toSucceedWith(undefined);
      expect(dir.getChild('knowledge')).toSucceedWith(undefined);
      expect(listed(dir, 'note.md')).toBeUndefined();
    });

    test('the name as listed is still found', () => {
      const dir = DirectoryItem.create(at, hal).orThrow();
      for (const name of ['NOTE.md', 'Knowledge', 'plain.md']) {
        expect(dir.getChild(name)).toSucceedAndSatisfy((item: FileTreeItem | undefined) =>
          expect(shape(item)).toEqual(listed(dir, name))
        );
      }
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
