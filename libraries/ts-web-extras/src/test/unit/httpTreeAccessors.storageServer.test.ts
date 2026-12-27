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
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';

import { FileTree } from '@fgv/ts-json-base';
import { createStorageRoutes, FsStorageProviderFactory } from '@fgv/ts-http-storage';
import { HttpTreeAccessors } from '../../packlets/file-tree';

// The jsdom environment has no fetch API, which the routes need to answer a request.
// Each test file has its own global object, so this does not reach other files.
Object.assign(globalThis, vm.runInThisContext('({ Request, Response, Headers })'));

/** What a stand-in network does with one request: pass it, fail it, or pass it and lose the answer. */
type Interference = 'fail-before-server' | 'lose-response' | undefined;

/**
 * `HttpTreeAccessors` against the real `@fgv/ts-http-storage` routes and
 * `FsStorageProvider`, over a temporary directory.
 */
describe('HttpTreeAccessors with the ts-http-storage routes', () => {
  let rootPath: string;
  let interfere: ((method: string, body: string | undefined) => Interference) | undefined;
  let fetchImpl: typeof fetch;

  beforeEach(() => {
    rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-web-extras-http-storage-'));
    const app = createStorageRoutes({ providers: new FsStorageProviderFactory({ rootPath }) });
    interfere = undefined;
    fetchImpl = async (input, init) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      const interference = interfere?.(method, body);
      if (interference === 'fail-before-server') {
        return new Response('session expired', { status: 401 });
      }
      const response = await app.fetch(new Request(input, init));
      return interference === 'lose-response' ? new Response('gateway gave up', { status: 504 }) : response;
    };
  });

  afterEach(() => {
    fs.rmSync(rootPath, { recursive: true, force: true });
  });

  function stored(file: string): string | undefined {
    const filePath = path.join(rootPath, 'default', file);
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined;
  }

  /** Interferes once with the next save of the given contents. */
  function onceOnSave(contents: string, interference: Interference): void {
    interfere = (method, body) => {
      if (method !== 'PUT' || body === undefined || !body.includes(JSON.stringify(contents))) {
        return undefined;
      }
      interfere = undefined;
      return interference;
    };
  }

  /** Records the body of every save that reaches the server from now on. */
  function recordSaves(): string[] {
    const saves: string[] = [];
    interfere = (method, body) => {
      if (method === 'PUT') {
        saves.push(body ?? '');
      }
      return undefined;
    };
    return saves;
  }

  async function open(prefix?: string): Promise<HttpTreeAccessors> {
    return (
      await HttpTreeAccessors.fromHttp({ baseUrl: 'http://storage.test', fetchImpl, mutable: true, prefix })
    ).orThrow();
  }

  async function seed(file: string, contents: string): Promise<void> {
    const tree = await open();
    tree.saveFileContents(`/${file}`, contents).orThrow();
    (await tree.syncToDisk()).orThrow();
  }

  test('with a prefix, saves and deletes the server files and reloads them in place', async () => {
    await seed('a.json', 'start');
    await seed('b.json', 'start');
    const tree = await open('/app');
    const saves = recordSaves();
    tree.saveFileContents('a.json', 'relative').orThrow();
    tree.saveFileContents('/app/c.json', 'absolute').orThrow();
    tree.deleteFile('/app/b.json').orThrow();
    expect(await tree.syncToDisk()).toSucceed();

    expect(saves.map((body) => JSON.parse(body))).toEqual([
      { path: '/a.json', contents: 'relative', ifVersion: expect.any(String) },
      { path: '/c.json', contents: 'absolute', ifVersion: null }
    ]);
    expect(stored('a.json')).toBe('relative');
    expect(stored('c.json')).toBe('absolute');
    expect(stored('b.json')).toBeUndefined();
    expect(fs.existsSync(path.join(rootPath, 'default', 'app'))).toBe(false);

    const reloaded = await open('/app');
    expect(reloaded.getFileContents('/app/a.json')).toSucceedWith('relative');
    expect(reloaded.getFileContents('c.json')).toSucceedWith('absolute');
    expect(reloaded.getItem('/app/b.json')).toFail();
    expect(reloaded.getItem('/app/app/a.json')).toFail();
  });

  test('with a prefix and no files yet, a file created in the prefix directory is stored', async () => {
    const tree = await open('/app');
    expect(tree.getChildren('/app')).toSucceedWith([]);
    const root = FileTree.FileTree.create(tree).orThrow().getDirectory('').orThrow();
      if (!FileTree.isMutableDirectoryItem(root)) {
        throw new Error('expected a mutable directory');
      }
    expect(root.createChildFile('first.json', 'hello')).toSucceed();
    expect(await tree.syncToDisk()).toSucceed();
    expect(stored('first.json')).toBe('hello');
    expect((await open('/app')).getFileContents('/app/first.json')).toSucceedWith('hello');
  });

  test('a stale save is refused as a conflict and the newer file is kept', async () => {
    await seed('a.json', 'start');
    const [first, second] = [await open(), await open()];
    first.saveFileContents('/a.json', 'first').orThrow();
    expect(await first.syncToDisk()).toSucceed();

    second.saveFileContents('/a.json', 'second').orThrow();
    expect(await second.syncToDisk()).toFailWith(/changed on the server.*\/a\.json/);
    expect(stored('a.json')).toBe('first');
    expect(second.getConflicts()).toEqual([{ path: '/a.json', currentVersion: expect.any(String) }]);

    expect(await second.overwriteConflict('/a.json')).toSucceedWith('/a.json');
    expect(stored('a.json')).toBe('second');
  });

  test('reverting after a save that never reached the server does not store the abandoned contents', async () => {
    await seed('a.json', 'start');
    const tree = await open();
    tree.saveFileContents('/a.json', 'abandoned').orThrow();
    onceOnSave('abandoned', 'fail-before-server');
    expect(await tree.syncToDisk()).toFailWith(/401/);

    const saves = recordSaves();
    tree.saveFileContents('/a.json', 'start').orThrow();
    expect(await tree.syncToDisk()).toSucceed();
    expect(stored('a.json')).toBe('start');
    expect(saves.join()).not.toContain('abandoned');
    expect(tree.isDirty()).toBe(false);
  });

  test('deleting after a save that never reached the server deletes the file', async () => {
    await seed('a.json', 'start');
    const tree = await open();
    tree.saveFileContents('/a.json', 'abandoned').orThrow();
    onceOnSave('abandoned', 'fail-before-server');
    expect(await tree.syncToDisk()).toFailWith(/401/);
    const saves = recordSaves();
    tree.deleteFile('/a.json').orThrow();
    expect(await tree.syncToDisk()).toSucceed();
    expect(stored('a.json')).toBeUndefined();
    expect(saves).toEqual([]);
    expect(tree.isDirty()).toBe(false);
  });

  test.each<[string, (tree: HttpTreeAccessors) => void, string | undefined]>([
    ['saved again', (tree) => tree.saveFileContents('/a.json', 'next').orThrow(), 'next'],
    ['deleted', (tree) => tree.deleteFile('/a.json').orThrow(), undefined]
  ])(
    'a file whose save landed but whose response was lost can be %s without a conflict',
    async (__name, change, expected) => {
      await seed('a.json', 'start');
      const tree = await open();
      tree.saveFileContents('/a.json', 'landed').orThrow();
      onceOnSave('landed', 'lose-response');
      expect(await tree.syncToDisk()).toFailWith(/504/);
      expect(stored('a.json')).toBe('landed');

      change(tree);
      expect(await tree.syncToDisk()).toSucceed();
      expect(tree.getConflicts()).toEqual([]);
      expect(stored('a.json')).toBe(expected);
    }
  );

  test('a change made elsewhere after a lost response is a conflict', async () => {
    await seed('a.json', 'start');
    const tree = await open();
    tree.saveFileContents('/a.json', 'landed').orThrow();
    onceOnSave('landed', 'lose-response');
    expect(await tree.syncToDisk()).toFailWith(/504/);
    await seed('a.json', 'theirs');

    tree.saveFileContents('/a.json', 'next').orThrow();
    expect(await tree.syncToDisk()).toFailWith(/changed on the server.*\/a\.json/);
    expect(stored('a.json')).toBe('theirs');
  });
});
